import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Hono } from "hono";
import {
  AnchorQueueScheduler,
  SubagentBackendRegistry,
  SubagentRoleRegistry,
  type SubagentExecutionBackend,
  type SubagentExecutionInput,
  type SubagentExecutionResult,
} from "../core/subagent/index.ts";
import {
  WorkTrackerDispatcher,
  WorkTrackerRegistry,
} from "../core/tracker/index.ts";
import { createWorkTrackersRoute } from "../server/routes/work-trackers.ts";
import { classifyHttpRoute } from "../server/http/route-security.ts";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createFakeBackend(
  handler: (input: SubagentExecutionInput) => Promise<SubagentExecutionResult>,
): SubagentExecutionBackend {
  return {
    id: "builtin",
    type: "builtin",
    name: "Test Backend",
    supports: () => true,
    execute: (input) => handler(input),
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("WorkTrackerDispatcher (#48)", () => {
  it("dispatches agent:ready issue by role:* label, attaches artifacts, posts summary, and transitions labels", async () => {
    const home = createTempDir("katsura-dispatch-ok-");
    const registry = new WorkTrackerRegistry({ hanakoHome: home });
    const roleRegistry = new SubagentRoleRegistry();
    const backendRegistry = new SubagentBackendRegistry();
    const scheduler = new AnchorQueueScheduler();

    const seenRoles: string[] = [];
    backendRegistry.register(
      createFakeBackend(async (input) => {
        seenRoles.push(input.role.id);
        return {
          status: "completed",
          summary: "Rendered PCB top layer and verified DRC with 0 errors.",
          artifacts: [
            {
              kind: "text",
              label: "drc-report.txt",
              content: "DRC PASS: 0 errors",
              mimeType: "text/plain",
            },
          ],
          metadata: { prUrl: "https://github.com/hsz1273327/openkatsura/pull/999" },
        };
      }),
    );

    const binding = registry.createBinding({
      projectKey: home,
      adapterId: "local",
      displayName: "Hardware Board",
    });
    const { adapter, context } = registry.resolveExecution(binding.id);
    const issue = await adapter.createIssue(
      binding,
      {
        title: "Verify power rail routing",
        body: "Run DRC and export preview",
        labels: ["agent:ready", "role:research"],
      },
      context,
    );

    const dispatcher = new WorkTrackerDispatcher({
      registry,
      roleRegistry,
      backendRegistry,
      anchorQueueScheduler: scheduler,
      baseBackoffMs: 0,
    });

    const runs = await dispatcher.pollBinding(binding.id);
    expect(runs).toHaveLength(1);
    expect(runs[0].status).toBe("completed");
    expect(runs[0].roleId).toBe("research");
    expect(runs[0].artifactsCount).toBe(1);
    expect(seenRoles).toEqual(["research"]);

    const updated = await adapter.getIssue(binding, issue.id, context);
    expect(updated?.labels).toContain("agent:needs-review");
    expect(updated?.labels).not.toContain("agent:ready");
    expect(updated?.labels).not.toContain("agent:in-progress");

    const comments = await adapter.listComments(binding, issue.id, context);
    expect(comments).toHaveLength(1);
    expect(comments[0].body).toContain("Rendered PCB top layer");
    expect(comments[0].body).toContain("https://github.com/hsz1273327/openkatsura/pull/999");

    // Deduplication: polling again does not re-dispatch
    const runsAgain = await dispatcher.pollBinding(binding.id);
    expect(runsAgain).toHaveLength(0);
  });

  it("retries transient failures with exponential backoff and writes agent:failed diagnostics when exhausted", async () => {
    const home = createTempDir("katsura-dispatch-retry-");
    const registry = new WorkTrackerRegistry({ hanakoHome: home });
    const roleRegistry = new SubagentRoleRegistry();
    const backendRegistry = new SubagentBackendRegistry();
    const scheduler = new AnchorQueueScheduler();

    let attempts = 0;
    const sleeps: number[] = [];
    backendRegistry.register(
      createFakeBackend(async () => {
        attempts++;
        if (attempts === 1) throw new Error("transient network timeout");
        return { status: "completed", summary: "Recovered on attempt 2", artifacts: [] };
      }),
    );

    const binding = registry.createBinding({
      projectKey: home,
      adapterId: "local",
      displayName: "Retry Board",
    });
    const { adapter, context } = registry.resolveExecution(binding.id);
    const issue1 = await adapter.createIssue(binding, { title: "Transient job", labels: ["agent:ready"] }, context);

    const dispatcher = new WorkTrackerDispatcher({
      registry,
      roleRegistry,
      backendRegistry,
      anchorQueueScheduler: scheduler,
      maxRetries: 2,
      baseBackoffMs: 10,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });

    const okRun = await dispatcher.dispatchIssue({ bindingId: binding.id, issueId: issue1.id });
    expect(okRun?.status).toBe("completed");
    expect(okRun?.attempts).toBe(2);
    expect(sleeps).toEqual([10]);

    // Now test persistent failure
    const failBackendReg = new SubagentBackendRegistry();
    failBackendReg.register(
      createFakeBackend(async () => ({
        status: "failed",
        summary: "",
        artifacts: [],
        error: "fatal compiler crash",
      })),
    );
    const failSleeps: number[] = [];
    const failDispatcher = new WorkTrackerDispatcher({
      registry,
      roleRegistry,
      backendRegistry: failBackendReg,
      anchorQueueScheduler: scheduler,
      maxRetries: 2,
      baseBackoffMs: 10,
      sleep: async (ms) => {
        failSleeps.push(ms);
      },
    });

    const issue2 = await adapter.createIssue(binding, { title: "Failing job", labels: ["agent:ready"] }, context);
    const failedRun = await failDispatcher.dispatchIssue({ bindingId: binding.id, issueId: issue2.id });
    expect(failedRun?.status).toBe("failed");
    expect(failedRun?.attempts).toBe(3);
    expect(failSleeps).toEqual([10, 20]);

    const updated2 = await adapter.getIssue(binding, issue2.id, context);
    expect(updated2?.labels).toContain("agent:failed");
    expect(updated2?.labels).not.toContain("agent:in-progress");

    const comments2 = await adapter.listComments(binding, issue2.id, context);
    expect(comments2[0].body).toContain("fatal compiler crash");
  });

  it("triggers continuation on human reply webhook and honors pause/resume + REST scopes", async () => {
    const home = createTempDir("katsura-dispatch-webhook-");
    const registry = new WorkTrackerRegistry({ hanakoHome: home });
    const roleRegistry = new SubagentRoleRegistry();
    const backendRegistry = new SubagentBackendRegistry();
    const scheduler = new AnchorQueueScheduler();

    const prompts: string[] = [];
    backendRegistry.register(
      createFakeBackend(async (input) => {
        prompts.push(input.prompt);
        return { status: "completed", summary: "Addressed human feedback", artifacts: [] };
      }),
    );

    const binding = registry.createBinding({
      projectKey: home,
      adapterId: "local",
      displayName: "Webhook Board",
    });
    const { adapter, context } = registry.resolveExecution(binding.id);
    const issue = await adapter.createIssue(
      binding,
      { title: "Reviewable task", labels: ["agent:needs-review"] },
      context,
    );

    const dispatcher = new WorkTrackerDispatcher({
      registry,
      roleRegistry,
      backendRegistry,
      anchorQueueScheduler: scheduler,
      baseBackoffMs: 0,
    });

    // Pause blocks dispatch
    dispatcher.pause(binding.id);
    const blocked = await dispatcher.handleEvent({
      id: "evt-human-1",
      kind: "issue_commented",
      bindingId: binding.id,
      issueId: issue.id,
      issueNumber: issue.number,
      timestamp: new Date().toISOString(),
      comment: { id: "c1", author: "hsz1273327", body: "Please adjust margin to 2mm", createdAt: new Date().toISOString() },
    });
    expect(blocked).toBeNull();

    // Resume allows human reply dispatch
    dispatcher.resume(binding.id);
    const resumed = await dispatcher.handleEvent({
      id: "evt-human-1",
      kind: "issue_commented",
      bindingId: binding.id,
      issueId: issue.id,
      issueNumber: issue.number,
      timestamp: new Date().toISOString(),
      comment: { id: "c1", author: "hsz1273327", body: "Please adjust margin to 2mm", createdAt: new Date().toISOString() },
    });
    expect(resumed?.status).toBe("completed");
    expect(resumed?.trigger).toBe("human_reply");
    expect(prompts[0]).toContain("Please adjust margin to 2mm");

    // REST routes & scopes
    const app = new Hono();
    app.use("*", async (c, next) => {
      const scopesHeader = c.req.header("x-test-scopes");
      if (scopesHeader !== undefined) {
        c.set("authPrincipal" as never, {
          kind: "token",
          scopes: scopesHeader ? scopesHeader.split(",") : [],
        } as never);
      }
      await next();
    });
    app.route("/api", createWorkTrackersRoute({ workTrackerRegistry: registry, workTrackerDispatcher: dispatcher }));

    const statusRes = await app.request("/api/work-trackers/dispatcher/status");
    expect(statusRes.status).toBe(200);
    const runsRes = await app.request("/api/work-trackers/dispatcher/runs");
    expect((await runsRes.json()).count).toBe(1);

    const forbidden = await app.request("/api/work-trackers/dispatcher/poll", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-test-scopes": "settings.read" },
      body: JSON.stringify({}),
    });
    expect(forbidden.status).toBe(403);

    expect(classifyHttpRoute({ method: "GET", path: "/api/work-trackers/dispatcher/status" })).toEqual({
      kind: "scope",
      scope: "settings.read",
    });
    expect(classifyHttpRoute({ method: "POST", path: "/api/work-trackers/dispatcher/poll" })).toEqual({
      kind: "scope",
      scope: "settings.write",
    });
  });
});
