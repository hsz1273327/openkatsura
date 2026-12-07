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
  WorkTrackerChangeEvent,
  WorkTrackerDispatcher,
  WorkTrackerIssueState,
  WorkTrackerMilestoneState,
  WorkTrackerRegistry,
} from "../../core/tracker/index.ts";

interface WorkTrackerRouteEngine {
  workTrackerRegistry?: WorkTrackerRegistry | null;
  workTrackerDispatcher?: WorkTrackerDispatcher | null;
}

export function createWorkTrackersRoute(engine: WorkTrackerRouteEngine) {
  const route = new Hono();

  const requireRegistry = (): WorkTrackerRegistry => {
    if (!engine?.workTrackerRegistry) {
      throw new Error("work tracker registry unavailable");
    }
    return engine.workTrackerRegistry;
  };

  const requireDispatcher = (): WorkTrackerDispatcher => {
    if (!engine?.workTrackerDispatcher) {
      throw new Error("work tracker dispatcher unavailable");
    }
    return engine.workTrackerDispatcher;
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

  route.get("/work-trackers/dispatcher/status", (c) => {
    try {
      return c.json(requireDispatcher().getStatus());
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return c.json({ error: msg }, 500);
    }
  });

  route.get("/work-trackers/dispatcher/runs", (c) => {
    try {
      const limit = Number(c.req.query("limit")) || 50;
      const runs = requireDispatcher().listRuns(limit);
      return c.json({ runs, count: runs.length });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return c.json({ error: msg }, 500);
    }
  });

  route.post("/work-trackers/dispatcher/poll", async (c) => {
    const denied = denyWithoutScope(c, "settings.write");
    if (denied) return denied;
    try {
      const body = (await safeJson(c)) as { bindingId?: string } | null;
      const dispatcher = requireDispatcher();
      const runs = body?.bindingId
        ? await dispatcher.pollBinding(body.bindingId)
        : await dispatcher.pollAll();
      return c.json({ ok: true, runs, count: runs.length });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return c.json({ error: msg }, 400);
    }
  });

  route.post("/work-trackers/dispatcher/dispatch", async (c) => {
    const denied = denyWithoutScope(c, "settings.write");
    if (denied) return denied;
    try {
      const body = (await safeJson(c)) as {
        bindingId?: string;
        issueId?: string;
        roleId?: string;
      } | null;
      if (!body?.bindingId || !body?.issueId) {
        return c.json({ error: "bindingId and issueId are required" }, 400);
      }
      const run = await requireDispatcher().dispatchIssue({
        bindingId: body.bindingId,
        issueId: body.issueId,
        roleId: body.roleId,
        trigger: "manual",
      });
      return c.json({ ok: true, run });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return c.json({ error: msg }, 400);
    }
  });

  route.post("/work-trackers/dispatcher/pause", async (c) => {
    const denied = denyWithoutScope(c, "settings.write");
    if (denied) return denied;
    try {
      const body = (await safeJson(c)) as { bindingId?: string } | null;
      requireDispatcher().pause(body?.bindingId || undefined);
      return c.json({ ok: true, status: requireDispatcher().getStatus() });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return c.json({ error: msg }, 400);
    }
  });

  route.post("/work-trackers/dispatcher/resume", async (c) => {
    const denied = denyWithoutScope(c, "settings.write");
    if (denied) return denied;
    try {
      const body = (await safeJson(c)) as { bindingId?: string } | null;
      requireDispatcher().resume(body?.bindingId || undefined);
      return c.json({ ok: true, status: requireDispatcher().getStatus() });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return c.json({ error: msg }, 400);
    }
  });

  route.post("/work-trackers/dispatcher/webhook", async (c) => {
    const denied = denyWithoutScope(c, "settings.write");
    if (denied) return denied;
    try {
      const event = (await safeJson(c)) as WorkTrackerChangeEvent | null;
      if (!event?.bindingId || !event?.issueId) {
        return c.json({ error: "webhook event requires bindingId and issueId" }, 400);
      }
      const run = await requireDispatcher().handleEvent(event);
      return c.json({ ok: true, dispatched: Boolean(run), run });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return c.json({ error: msg }, 400);
    }
  });

  return route;
}
