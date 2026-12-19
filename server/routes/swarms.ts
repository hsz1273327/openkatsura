/**
 * Swarm REST API Routes (`server/routes/swarms.ts`)
 *
 * Exposes Swarm roster/board inspection, worker lifecycle control, and
 * human-in-the-loop intervention endpoints:
 * - GET    /api/swarms
 * - POST   /api/swarms
 * - GET    /api/swarms/:swarmId
 * - PATCH  /api/swarms/:swarmId/title
 * - POST   /api/swarms/:swarmId/workers
 * - POST   /api/swarms/:swarmId/messages
 * - PATCH  /api/swarms/:swarmId/workers/:name/model
 * - POST   /api/swarms/:swarmId/workers/:name/stop
 * - POST   /api/swarms/:swarmId/workers/:name/kill
 * - DELETE /api/swarms/:swarmId
 */
import { Hono } from "hono";
import type { SwarmManager, SwarmMessageKind, SwarmWorkspaceMode } from "../../core/swarm/index.ts";
import { denyWithoutScope } from "../http/capability-guard.ts";

export interface SwarmRouteEngine {
  getSwarmManager?: () => SwarmManager | null | undefined;
  swarmManager?: SwarmManager | null;
}

const VALID_WORKSPACE_MODES = new Set<SwarmWorkspaceMode>(["inherit", "share", "branch"]);
const VALID_MESSAGE_KINDS = new Set<SwarmMessageKind>(["post", "brief", "status", "system", "intervention"]);

async function parseJsonObject(req: Request): Promise<Record<string, unknown> | null> {
  try {
    const parsed = await req.json();
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

async function parseOptionalJsonObject(req: Request): Promise<Record<string, unknown>> {
  try {
    const text = await req.text();
    if (!text.trim()) return {};
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return parsed as Record<string, unknown>;
  } catch {
    return {};
  }
}

function nonEmpty(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function classifyErrorStatus(err: unknown): 400 | 404 | 409 | 500 {
  const msg = err instanceof Error ? err.message : String(err);
  if (/not found/i.test(msg)) return 404;
  if (/already exists/i.test(msg)) return 409;
  if (/invalid|required|empty|cannot|killed|working|disabled|unknown/i.test(msg)) return 400;
  return 500;
}

export function createSwarmsRoute(engine: SwarmRouteEngine) {
  const route = new Hono();

  const getManager = (): SwarmManager | null => {
    return engine?.getSwarmManager?.() ?? engine?.swarmManager ?? null;
  };

  route.get("/swarms", (c) => {
    const manager = getManager();
    if (!manager) {
      return c.json({ error: "SwarmManager is unavailable." }, 503);
    }
    const swarms = manager.listSwarms();
    return c.json({ swarms, count: swarms.length });
  });

  route.post("/swarms", async (c) => {
    const denied = denyWithoutScope(c, "chat.write");
    if (denied) return denied;
    const manager = getManager();
    if (!manager) {
      return c.json({ error: "SwarmManager is unavailable." }, 503);
    }
    const body = await parseOptionalJsonObject(c.req.raw);
    try {
      const runtime = manager.createOrGetSwarm({
        swarmId: nonEmpty(body.swarmId),
        title: nonEmpty(body.title) || undefined,
        cwd: nonEmpty(body.cwd),
        sessionId: nonEmpty(body.sessionId),
        sessionPath: nonEmpty(body.sessionPath),
        agentId: nonEmpty(body.agentId),
        coordinatorModel: nonEmpty(body.coordinatorModel),
      });
      const snapshot = manager.getSwarmSnapshot(runtime.swarmId);
      return c.json({ ok: true, swarm: snapshot }, 201);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return c.json({ error: message }, classifyErrorStatus(err));
    }
  });

  route.get("/swarms/:swarmId", (c) => {
    const manager = getManager();
    if (!manager) {
      return c.json({ error: "SwarmManager is unavailable." }, 503);
    }
    const swarmId = c.req.param("swarmId");
    const afterSeqParam = c.req.query("afterSeq");
    const limitParam = c.req.query("limit");
    const afterSeq = afterSeqParam !== undefined ? Number(afterSeqParam) : undefined;
    const limit = limitParam !== undefined ? Number(limitParam) : undefined;

    try {
      const snapshot = manager.getSwarmSnapshot(swarmId, {
        ...(Number.isFinite(afterSeq) ? { afterSeq } : {}),
        ...(Number.isFinite(limit) && (limit as number) > 0 ? { limit } : {}),
      });
      if (!snapshot) {
        return c.json({ error: `Swarm "${swarmId}" not found.` }, 404);
      }
      return c.json({ swarm: snapshot });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return c.json({ error: message }, classifyErrorStatus(err));
    }
  });

  route.patch("/swarms/:swarmId/title", async (c) => {
    const denied = denyWithoutScope(c, "chat.write");
    if (denied) return denied;
    const manager = getManager();
    if (!manager) {
      return c.json({ error: "SwarmManager is unavailable." }, 503);
    }
    const body = await parseJsonObject(c.req.raw);
    const title = nonEmpty(body?.title);
    if (!title) {
      return c.json({ error: "title is required" }, 400);
    }
    try {
      const updated = manager.setTitle(c.req.param("swarmId"), title);
      return c.json({ ok: true, title: updated });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return c.json({ error: message }, classifyErrorStatus(err));
    }
  });

  route.post("/swarms/:swarmId/workers", async (c) => {
    const denied = denyWithoutScope(c, "chat.write");
    if (denied) return denied;
    const manager = getManager();
    if (!manager) {
      return c.json({ error: "SwarmManager is unavailable." }, 503);
    }
    const body = await parseJsonObject(c.req.raw);
    if (!body) {
      return c.json({ error: "JSON object body is required" }, 400);
    }
    const name = nonEmpty(body.name);
    const brief = nonEmpty(body.brief);
    if (!name || !brief) {
      return c.json({ error: "name and brief are required" }, 400);
    }
    const rawWorkspaceMode = nonEmpty(body.workspaceMode) as SwarmWorkspaceMode | null;
    if (rawWorkspaceMode && !VALID_WORKSPACE_MODES.has(rawWorkspaceMode)) {
      return c.json({ error: `Invalid workspaceMode "${rawWorkspaceMode}"` }, 400);
    }

    try {
      const result = await manager.addWorker(c.req.param("swarmId"), {
        name,
        brief,
        roleProfileId: nonEmpty(body.roleProfileId),
        model: nonEmpty(body.model),
        workspaceMode: rawWorkspaceMode || "inherit",
        workspacePath: nonEmpty(body.workspacePath),
        repoPath: nonEmpty(body.repoPath),
        branchName: nonEmpty(body.branchName) || undefined,
        baseRef: nonEmpty(body.baseRef) || undefined,
        ownerName: nonEmpty(body.ownerName) || undefined,
        maxTurns: typeof body.maxTurns === "number" ? body.maxTurns : undefined,
        autoWake: typeof body.autoWake === "boolean" ? body.autoWake : true,
      });
      return c.json({ ok: true, worker: result.member, worktree: result.worktree, briefMessage: result.briefMessage }, 201);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return c.json({ error: message }, classifyErrorStatus(err));
    }
  });

  route.post("/swarms/:swarmId/messages", async (c) => {
    const denied = denyWithoutScope(c, "chat.write");
    if (denied) return denied;
    const manager = getManager();
    if (!manager) {
      return c.json({ error: "SwarmManager is unavailable." }, 503);
    }
    const body = await parseJsonObject(c.req.raw);
    if (!body) {
      return c.json({ error: "JSON object body is required" }, 400);
    }
    const content = nonEmpty(body.content);
    if (!content) {
      return c.json({ error: "content is required" }, 400);
    }
    const author = nonEmpty(body.author) || "user";
    const rawKind = nonEmpty(body.kind) as SwarmMessageKind | null;
    const kind: SwarmMessageKind = rawKind && VALID_MESSAGE_KINDS.has(rawKind)
      ? rawKind
      : author === "user"
        ? "intervention"
        : "post";

    try {
      const outcome = manager.postMessage(c.req.param("swarmId"), {
        author,
        kind,
        content,
        replyToSeq: typeof body.replyToSeq === "number" ? body.replyToSeq : null,
      });
      return c.json({ ok: true, message: outcome.message, outcome }, 201);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return c.json({ error: message }, classifyErrorStatus(err));
    }
  });

  route.patch("/swarms/:swarmId/workers/:name/model", async (c) => {
    const denied = denyWithoutScope(c, "chat.write");
    if (denied) return denied;
    const manager = getManager();
    if (!manager) {
      return c.json({ error: "SwarmManager is unavailable." }, 503);
    }
    const body = await parseJsonObject(c.req.raw);
    const model = nonEmpty(body?.model);
    if (!model) {
      return c.json({ error: "model is required" }, 400);
    }
    try {
      const member = manager.switchWorkerModel(c.req.param("swarmId"), c.req.param("name"), {
        model,
        roleProfileId: nonEmpty(body?.roleProfileId),
        reason: nonEmpty(body?.reason) || undefined,
      });
      return c.json({ ok: true, worker: member });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return c.json({ error: message }, classifyErrorStatus(err));
    }
  });

  route.post("/swarms/:swarmId/workers/:name/stop", async (c) => {
    const denied = denyWithoutScope(c, "chat.write");
    if (denied) return denied;
    const manager = getManager();
    if (!manager) {
      return c.json({ error: "SwarmManager is unavailable." }, 503);
    }
    const body = await parseOptionalJsonObject(c.req.raw);
    try {
      const member = await manager.stopWorker(
        c.req.param("swarmId"),
        c.req.param("name"),
        nonEmpty(body.reason) || undefined,
      );
      return c.json({ ok: true, worker: member });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return c.json({ error: message }, classifyErrorStatus(err));
    }
  });

  route.post("/swarms/:swarmId/workers/:name/kill", async (c) => {
    const denied = denyWithoutScope(c, "chat.write");
    if (denied) return denied;
    const manager = getManager();
    if (!manager) {
      return c.json({ error: "SwarmManager is unavailable." }, 503);
    }
    const body = await parseOptionalJsonObject(c.req.raw);
    try {
      const result = await manager.killWorker(c.req.param("swarmId"), c.req.param("name"), {
        forceWorktree: typeof body.forceWorktree === "boolean" ? body.forceWorktree : true,
        deleteBranch: body.deleteBranch === true,
        reason: nonEmpty(body.reason) || undefined,
      });
      return c.json({ ok: true, ...result });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return c.json({ error: message }, classifyErrorStatus(err));
    }
  });

  route.delete("/swarms/:swarmId", async (c) => {
    const denied = denyWithoutScope(c, "chat.write");
    if (denied) return denied;
    const manager = getManager();
    if (!manager) {
      return c.json({ error: "SwarmManager is unavailable." }, 503);
    }
    const cleanupWorktrees = c.req.query("cleanupWorktrees") === "true";
    const deleteBranches = c.req.query("deleteBranches") === "true";
    try {
      const disposed = await manager.disposeSwarm(c.req.param("swarmId"), {
        cleanupWorktrees,
        deleteBranches,
      });
      if (!disposed) {
        return c.json({ error: `Swarm "${c.req.param("swarmId")}" not found.` }, 404);
      }
      return c.json({ ok: true, disposed: true });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return c.json({ error: message }, classifyErrorStatus(err));
    }
  });

  return route;
}
