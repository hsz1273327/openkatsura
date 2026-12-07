/**
 * WorkTracker REST Routes (`server/routes/work-trackers.ts`)
 *
 *   GET    /api/work-trackers/adapters
 *   GET    /api/work-trackers/bindings
 *   POST   /api/work-trackers/bindings
 *   PATCH  /api/work-trackers/bindings/:bindingId
 *   DELETE /api/work-trackers/bindings/:bindingId
 *   GET    /api/work-trackers/bindings/:bindingId/issues
 *   POST   /api/work-trackers/bindings/:bindingId/issues
 *   GET    /api/work-trackers/bindings/:bindingId/milestones
 */
import { Hono } from "hono";
import { safeJson } from "../hono-helpers.ts";
import { denyWithoutScope } from "../http/capability-guard.ts";
import { recordSecurityAuditEvent } from "../http/security-audit.ts";
import type {
  CreateBindingInput,
  UpdateBindingPatch,
  WorkTrackerIssueState,
  WorkTrackerMilestoneState,
  WorkTrackerRegistry,
} from "../../core/tracker/index.ts";

interface WorkTrackerRouteEngine {
  workTrackerRegistry?: WorkTrackerRegistry | null;
}

export function createWorkTrackersRoute(engine: WorkTrackerRouteEngine) {
  const route = new Hono();

  const requireRegistry = (): WorkTrackerRegistry => {
    if (!engine?.workTrackerRegistry) {
      throw new Error("work tracker registry unavailable");
    }
    return engine.workTrackerRegistry;
  };

  route.get("/work-trackers/adapters", (c) => {
    try {
      const adapters = requireRegistry().listAdapters();
      return c.json({ adapters, count: adapters.length });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return c.json({ error: msg }, 500);
    }
  });

  route.get("/work-trackers/bindings", (c) => {
    try {
      const projectKey = c.req.query("projectKey") || undefined;
      const adapterId = c.req.query("adapterId") || undefined;
      const bindings = requireRegistry().listBindings({ projectKey, adapterId });
      return c.json({ bindings, count: bindings.length });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return c.json({ error: msg }, 500);
    }
  });

  route.post("/work-trackers/bindings", async (c) => {
    const denied = denyWithoutScope(c, "settings.write");
    if (denied) return denied;
    try {
      const body = (await safeJson(c)) as CreateBindingInput | null;
      const binding = requireRegistry().createBinding(body || ({} as CreateBindingInput));
      recordSecurityAuditEvent(c, engine, {
        action: "settings.workTracker.binding.create",
        target: binding.id,
        metadata: { adapterId: binding.adapterId, hasCredentials: binding.hasCredentials },
      });
      return c.json({ ok: true, binding }, 201);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return c.json({ error: msg }, 400);
    }
  });

  route.patch("/work-trackers/bindings/:bindingId", async (c) => {
    const denied = denyWithoutScope(c, "settings.write");
    if (denied) return denied;
    try {
      const bindingId = c.req.param("bindingId");
      const body = (await safeJson(c)) as UpdateBindingPatch | null;
      const binding = requireRegistry().updateBinding(bindingId, body || {});
      recordSecurityAuditEvent(c, engine, {
        action: "settings.workTracker.binding.update",
        target: binding.id,
        metadata: { adapterId: binding.adapterId, hasCredentials: binding.hasCredentials },
      });
      return c.json({ ok: true, binding });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return c.json({ error: msg }, 400);
    }
  });

  route.delete("/work-trackers/bindings/:bindingId", (c) => {
    const denied = denyWithoutScope(c, "settings.write");
    if (denied) return denied;
    try {
      const bindingId = c.req.param("bindingId");
      const deleted = requireRegistry().deleteBinding(bindingId);
      if (!deleted) return c.json({ error: "binding not found" }, 404);
      recordSecurityAuditEvent(c, engine, {
        action: "settings.workTracker.binding.delete",
        target: bindingId,
      });
      return c.json({ ok: true, bindingId });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return c.json({ error: msg }, 400);
    }
  });

  route.get("/work-trackers/bindings/:bindingId/issues", async (c) => {
    try {
      const bindingId = c.req.param("bindingId");
      const { binding, adapter, context } = requireRegistry().resolveExecution(bindingId);
      const stateParam = c.req.query("state");
      const state = (stateParam === "open" || stateParam === "closed" || stateParam === "all")
        ? (stateParam as WorkTrackerIssueState | "all")
        : "open";
      const labelsRaw = c.req.query("labels");
      const labels = labelsRaw ? labelsRaw.split(",").map((s) => s.trim()).filter(Boolean) : undefined;
      const milestone = c.req.query("milestone") || undefined;
      const search = c.req.query("search") || undefined;
      const limitRaw = c.req.query("limit");
      const limit = limitRaw ? Number(limitRaw) : undefined;
      const issues = await adapter.listIssues(binding, { state, labels, milestone, search, limit }, context);
      return c.json({ issues, count: issues.length });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return c.json({ error: msg }, 400);
    }
  });

  route.post("/work-trackers/bindings/:bindingId/issues", async (c) => {
    const denied = denyWithoutScope(c, "settings.write");
    if (denied) return denied;
    try {
      const bindingId = c.req.param("bindingId");
      const { binding, adapter, context } = requireRegistry().resolveExecution(bindingId);
      const body = (await safeJson(c)) || {};
      const issue = await adapter.createIssue(binding, body, context);
      return c.json({ ok: true, issue }, 201);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return c.json({ error: msg }, 400);
    }
  });

  route.get("/work-trackers/bindings/:bindingId/milestones", async (c) => {
    try {
      const bindingId = c.req.param("bindingId");
      const { binding, adapter, context } = requireRegistry().resolveExecution(bindingId);
      const stateParam = c.req.query("state");
      const state = (stateParam === "open" || stateParam === "closed" || stateParam === "all")
        ? (stateParam as WorkTrackerMilestoneState | "all")
        : "open";
      const milestones = await adapter.listMilestones(binding, { state }, context);
      return c.json({ milestones, count: milestones.length });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return c.json({ error: msg }, 400);
    }
  });

  return route;
}
