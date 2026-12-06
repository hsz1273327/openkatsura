import { Hono } from "hono";
import type { AnchorQueueScheduler } from "../../core/subagent/anchor-queue-scheduler.ts";
import { probeHeadlessCliDriver } from "../../core/subagent/cli-backend.ts";
import type { SubagentBackendRegistry } from "../../core/subagent/execution-backend.ts";
import {
  HEADLESS_CLI_DRIVER_ERRORS,
  type HeadlessCliDriverRegistry,
  type HeadlessCliDriverSpec,
  type HeadlessCliProbeResult,
} from "../../core/subagent/headless-cli-driver.ts";
import {
  SUBAGENT_ROLE_ERRORS,
  SubagentRoleError,
  type SubagentRoleProfile,
  type SubagentRoleRegistry,
} from "../../core/subagent/role-profiles.ts";
import { denyWithoutScope } from "../http/capability-guard.ts";

export interface SubagentRolesRouteEngine {
  getSubagentRoleRegistry?: () => SubagentRoleRegistry | null | undefined;
  getAnchorQueueScheduler?: () => AnchorQueueScheduler | null | undefined;
  getSubagentBackendRegistry?: () => SubagentBackendRegistry | null | undefined;
  getHeadlessCliDriverRegistry?: () => HeadlessCliDriverRegistry | null | undefined;
  probeHeadlessCliDriver?: (driver: HeadlessCliDriverSpec) => Promise<HeadlessCliProbeResult>;
  saveSubagentRoleCustomizations?: (
    customizations: Record<string, SubagentRoleProfile>,
  ) => void | Promise<void>;
}

function mapRoleErrorStatus(err: SubagentRoleError): 400 | 404 | 409 {
  switch (err.code) {
    case SUBAGENT_ROLE_ERRORS.ROLE_NOT_FOUND:
      return 404;
    case SUBAGENT_ROLE_ERRORS.ROLE_ALREADY_EXISTS:
      return 409;
    default:
      return 400;
  }
}

async function parseJsonObject(req: Request): Promise<Record<string, unknown> | null> {
  try {
    const parsed = await req.json();
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

async function parseOptionalJsonObject(
  req: Request,
): Promise<{ ok: true; value: Record<string, unknown> } | { ok: false }> {
  let rawText = "";
  try {
    rawText = await req.text();
  } catch {
    return { ok: false };
  }
  if (!rawText.trim()) {
    return { ok: true, value: {} };
  }
  try {
    const parsed = JSON.parse(rawText);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false };
    }
    return { ok: true, value: parsed as Record<string, unknown> };
  } catch {
    return { ok: false };
  }
}

/**
 * REST CRUD routes for customizable SubagentRoleProfile preferences:
 * - GET    /api/preferences/subagent-roles
 * - GET    /api/preferences/subagent-roles/:id
 * - POST   /api/preferences/subagent-roles
 * - PUT    /api/preferences/subagent-roles/:id
 * - DELETE /api/preferences/subagent-roles/:id
 * - POST   /api/preferences/subagent-roles/reset
 */
export function createSubagentRolesRoute(engine: SubagentRolesRouteEngine) {
  const route = new Hono();

  const requireRegistry = () => {
    const registry = engine?.getSubagentRoleRegistry?.();
    if (!registry) {
      throw new Error("SubagentRoleRegistry is unavailable.");
    }
    return registry;
  };

  route.get("/preferences/subagent-roles", (c) => {
    const registry = requireRegistry();
    return c.json({ roles: registry.list() });
  });

  route.get("/preferences/subagent-roles/queues", (c) => {
    const scheduler = engine?.getAnchorQueueScheduler?.() ?? null;
    const queues = scheduler
      ? scheduler.getSnapshot()
      : { disposed: false, totalActive: 0, totalQueued: 0, anchors: {} };
    return c.json({ queues });
  });

  route.get("/subagent-backends", (c) => {
    const backendRegistry = engine?.getSubagentBackendRegistry?.() ?? null;
    const driverRegistry = engine?.getHeadlessCliDriverRegistry?.() ?? null;
    const backends = backendRegistry ? backendRegistry.describeAll() : [];
    const drivers = driverRegistry ? driverRegistry.list() : [];
    return c.json({ backends, drivers });
  });

  route.post("/subagent-backends/:driverId/probe", async (c) => {
    const settingsDenied = denyWithoutScope(c, "settings.write");
    if (settingsDenied) return settingsDenied;

    const driverId = c.req.param("driverId");
    const driverRegistry = engine?.getHeadlessCliDriverRegistry?.() ?? null;
    const backendRegistry = engine?.getSubagentBackendRegistry?.() ?? null;
    const driver = driverRegistry?.get(driverId)
      ?? backendRegistry?.get(`cli:${driverId}`)?.driver
      ?? null;

    if (!driver) {
      return c.json(
        {
          error: `Headless CLI driver "${driverId}" is not registered.`,
          code: HEADLESS_CLI_DRIVER_ERRORS.DRIVER_NOT_FOUND,
        },
        404,
      );
    }

    const probeFn = typeof engine?.probeHeadlessCliDriver === "function"
      ? engine.probeHeadlessCliDriver
      : probeHeadlessCliDriver;
    const probe = await probeFn(driver);
    return c.json({ probe });
  });

  route.get("/preferences/subagent-roles/:id", (c) => {
    const registry = requireRegistry();
    const id = c.req.param("id");
    const role = registry.get(id);
    if (!role) {
      return c.json(
        { error: `Subagent role "${id}" not found.`, code: SUBAGENT_ROLE_ERRORS.ROLE_NOT_FOUND },
        404,
      );
    }
    return c.json({ role });
  });

  route.post("/preferences/subagent-roles", async (c) => {
    const settingsDenied = denyWithoutScope(c, "settings.write");
    if (settingsDenied) return settingsDenied;

    const registry = requireRegistry();
    const body = await parseJsonObject(c.req.raw);
    if (!body) {
      return c.json(
        { error: "Request body must be a JSON object.", code: SUBAGENT_ROLE_ERRORS.INVALID_PROFILE },
        400,
      );
    }
    const candidateId = typeof body.id === "string" ? body.id.trim() : "";
    if (candidateId && registry.has(candidateId)) {
      return c.json(
        {
          error: `Subagent role "${candidateId}" already exists. Use PUT to update it.`,
          code: SUBAGENT_ROLE_ERRORS.ROLE_ALREADY_EXISTS,
        },
        409,
      );
    }
    try {
      const role = registry.upsert(body);
      await engine.saveSubagentRoleCustomizations?.(registry.exportCustomizations());
      return c.json({ role, roles: registry.list() }, 201);
    } catch (err) {
      if (err instanceof SubagentRoleError) {
        return c.json({ error: err.message, code: err.code, details: err.details }, mapRoleErrorStatus(err));
      }
      throw err;
    }
  });

  route.post("/preferences/subagent-roles/reset", async (c) => {
    const settingsDenied = denyWithoutScope(c, "settings.write");
    if (settingsDenied) return settingsDenied;

    const registry = requireRegistry();
    const parsed = await parseOptionalJsonObject(c.req.raw);
    if (!parsed.ok) {
      return c.json(
        { error: "Request body must be empty or a valid JSON object.", code: SUBAGENT_ROLE_ERRORS.INVALID_PROFILE },
        400,
      );
    }
    const targetId =
      typeof parsed.value.id === "string" && parsed.value.id.trim() ? parsed.value.id.trim() : null;
    try {
      const roles = registry.reset(targetId);
      await engine.saveSubagentRoleCustomizations?.(registry.exportCustomizations());
      return c.json({ roles });
    } catch (err) {
      if (err instanceof SubagentRoleError) {
        return c.json({ error: err.message, code: err.code, details: err.details }, mapRoleErrorStatus(err));
      }
      throw err;
    }
  });

  route.put("/preferences/subagent-roles/:id", async (c) => {
    const settingsDenied = denyWithoutScope(c, "settings.write");
    if (settingsDenied) return settingsDenied;

    const registry = requireRegistry();
    const id = c.req.param("id");
    const body = await parseJsonObject(c.req.raw);
    if (!body) {
      return c.json(
        { error: "Request body must be a JSON object.", code: SUBAGENT_ROLE_ERRORS.INVALID_PROFILE },
        400,
      );
    }
    try {
      const role = registry.upsert({ ...body, id });
      await engine.saveSubagentRoleCustomizations?.(registry.exportCustomizations());
      return c.json({ role, roles: registry.list() });
    } catch (err) {
      if (err instanceof SubagentRoleError) {
        return c.json({ error: err.message, code: err.code, details: err.details }, mapRoleErrorStatus(err));
      }
      throw err;
    }
  });

  route.delete("/preferences/subagent-roles/:id", async (c) => {
    const settingsDenied = denyWithoutScope(c, "settings.write");
    if (settingsDenied) return settingsDenied;

    const registry = requireRegistry();
    const id = c.req.param("id");
    try {
      const outcome = registry.delete(id);
      if (!outcome.deleted) {
        return c.json(
          { error: `Subagent role "${id}" not found.`, code: SUBAGENT_ROLE_ERRORS.ROLE_NOT_FOUND },
          404,
        );
      }
      await engine.saveSubagentRoleCustomizations?.(registry.exportCustomizations());
      return c.json({ ...outcome, roles: registry.list() });
    } catch (err) {
      if (err instanceof SubagentRoleError) {
        return c.json({ error: err.message, code: err.code, details: err.details }, mapRoleErrorStatus(err));
      }
      throw err;
    }
  });

  return route;
}
