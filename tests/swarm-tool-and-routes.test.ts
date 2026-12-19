import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Hono } from "hono";
import { afterEach, describe, expect, it } from "vitest";
import {
  AnchorQueueScheduler,
  SubagentBackendRegistry,
  SubagentRoleRegistry,
  type SubagentExecutionBackend,
  type SubagentExecutionInput,
  type SubagentExecutionResult,
  type SubagentProgressListener,
  type SubagentRoleProfile,
} from "../core/subagent/index.ts";
import { SwarmManager, type SwarmStreamEvent } from "../core/swarm/index.ts";
import { createSwarmTool } from "../lib/tools/swarm-tool.ts";
import { toAppEventWsMessage } from "../server/app-events.ts";
import { createSwarmsRoute } from "../server/routes/swarms.ts";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createFakeBackend(
  execute: (
    input: SubagentExecutionInput,
    onProgress?: SubagentProgressListener,
  ) => Promise<SubagentExecutionResult>,
): SubagentExecutionBackend {
  return {
    id: "builtin:pi",
    type: "builtin",
    supports(role: SubagentRoleProfile): boolean {
      return role.backend.type === "builtin";
    },
    execute,
  };
}

describe("Coordinator swarm tool, REST routes, and WS stream (Milestone #6 · #54)", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir && fs.existsSync(dir)) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it("supports full Coordinator swarm tool contract (title, add, status, post, model, stop, kill)", async () => {
    const tmp = makeTempDir("katsura-swarm-tool-");
    tempDirs.push(tmp);

    const roleRegistry = new SubagentRoleRegistry();
    const backendRegistry = new SubagentBackendRegistry();
    const scheduler = new AnchorQueueScheduler();
    const modelsSeen: Array<string | null> = [];

    backendRegistry.register(
      createFakeBackend(async (input) => {
        modelsSeen.push(input.role.backend.type === "builtin" ? input.role.backend.model ?? null : null);
        return {
          status: "completed",
          summary: `Worker ${String(input.metadata?.workerName)} completed turn.`,
          artifacts: [{ kind: "text", label: "summary.txt", content: "ok" }],
        };
      }),
    );

    const manager = new SwarmManager({
      baseDir: tmp,
      roleRegistry,
      backendRegistry,
      scheduler,
      defaultGuardrails: { minWakeupCooldownMs: 0 },
    });

    const tool = createSwarmTool({
      getSwarmManager: () => manager,
      getSessionIdForPath: () => "eng-sess-42",
      getCwd: () => tmp,
      getAgentId: () => "katsura",
      getCoordinatorModel: () => "claude-sonnet-4",
    });

    const ctx = {
      sessionManager: {
        getSessionFile: () => "/tmp/sessions/eng-sess-42.jsonl",
      },
    };

    // 1. Set title (derives swarmId from sessionId)
    const titleRes = await tool.execute("tc-1", { action: "title", title: "Auth Refactor Swarm" }, undefined, undefined, ctx);
    expect(titleRes.isError).toBeUndefined();
    expect(titleRes.details).toMatchObject({ action: "title", swarmId: "session-eng-sess-42", title: "Auth Refactor Swarm" });

    // 2. Add worker (auto_wake: false first, then switch model, then post to wake)
    const addRes = await tool.execute(
      "tc-2",
      {
        action: "add",
        name: "coder",
        role_profile: "coding",
        brief: "Refactor token verification.",
        auto_wake: false,
      },
      undefined,
      undefined,
      ctx,
    );
    expect(addRes.isError).toBeUndefined();

    // 3. Switch model while waiting
    const modelRes = await tool.execute(
      "tc-3",
      {
        action: "model",
        name: "coder",
        model: "qwen4-35b-a3b",
        reason: "switch to local fast model",
      },
      undefined,
      undefined,
      ctx,
    );
    expect(modelRes.isError).toBeUndefined();

    // 4. Post message with @coder to wake worker
    const postRes = await tool.execute(
      "tc-4",
      {
        action: "post",
        content: "@coder please start refactoring now.",
      },
      undefined,
      undefined,
      ctx,
    );
    expect(postRes.isError).toBeUndefined();

    const runtime = manager.getSwarm("session-eng-sess-42")!;
    await runtime.waitForIdle(5000);
    expect(modelsSeen).toEqual(["qwen4-35b-a3b"]);

    // 5. Status snapshot includes roster, messages, and artifacts
    const statusRes = await tool.execute("tc-5", { action: "status" }, undefined, undefined, ctx);
    expect(statusRes.isError).toBeUndefined();
    const snap = (statusRes.details as { snapshot: { title: string; artifacts: unknown[]; roster: { members: unknown[] } } }).snapshot;
    expect(snap.title).toBe("Auth Refactor Swarm");
    expect(snap.artifacts).toHaveLength(1);
    expect(snap.roster.members.length).toBe(2); // coordinator + coder

    // 6. Stop worker
    const stopRes = await tool.execute("tc-6", { action: "stop", name: "coder", reason: "pause for review" }, undefined, undefined, ctx);
    expect(stopRes.isError).toBeUndefined();
    expect(runtime.roster.get("coder")?.state).toBe("stopped");

    // 7. Kill worker
    const killRes = await tool.execute("tc-7", { action: "kill", name: "coder", reason: "work done" }, undefined, undefined, ctx);
    expect(killRes.isError).toBeUndefined();
    expect(runtime.roster.get("coder")?.state).toBe("killed");

    // 8. Validation errors return structured tool error
    const badRes = await tool.execute("tc-8", { action: "add", name: "missing-brief" }, undefined, undefined, ctx);
    expect(badRes.isError).toBe(true);

    await manager.disposeAll();
    await scheduler.dispose();
  });

  it("exposes REST endpoints for human-in-the-loop intervention and streams real-time WS app_events", async () => {
    const tmp = makeTempDir("katsura-swarm-rest-");
    tempDirs.push(tmp);

    const roleRegistry = new SubagentRoleRegistry();
    const backendRegistry = new SubagentBackendRegistry();
    const scheduler = new AnchorQueueScheduler();
    const wsMessages: Array<Record<string, unknown>> = [];

    backendRegistry.register(
      createFakeBackend(async (input, onProgress) => {
        const ts = new Date().toISOString();
        onProgress?.({
          type: "artifact",
          taskId: input.taskId || "t1",
          artifact: { kind: "url", label: "preview-screenshot", path: "/tmp/shot.png", mimeType: "image/png" },
          timestamp: ts,
        });
        return {
          status: "completed",
          summary: `Handled instruction from board: ${String(input.metadata?.workerName)}`,
          artifacts: [
            { kind: "file", label: "screenshot.png", path: "/tmp/shot.png", mimeType: "image/png" },
          ],
        };
      }),
    );

    const streamedEvents: SwarmStreamEvent[] = [];
    const manager = new SwarmManager({
      baseDir: tmp,
      roleRegistry,
      backendRegistry,
      scheduler,
      defaultGuardrails: { minWakeupCooldownMs: 0 },
      onEvent: (ev) => {
        streamedEvents.push(ev);
        const wsMsg = toAppEventWsMessage({
          type: "app_event",
          event: { type: "swarm:event", payload: ev, source: "server" },
        });
        if (wsMsg) wsMessages.push(wsMsg);
      },
    });

    const app = new Hono();
    app.route("/api", createSwarmsRoute({ getSwarmManager: () => manager }));

    // 1. Create swarm via REST
    const createRes = await app.request("/api/swarms", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ swarmId: "ui-collab", title: "UI Collab Swarm", cwd: tmp }),
    });
    expect(createRes.status).toBe(201);

    // 2. List swarms
    const listRes = await app.request("/api/swarms");
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as { swarms: Array<{ swarmId: string; title: string }>; count: number };
    expect(listBody.count).toBe(1);
    expect(listBody.swarms[0].swarmId).toBe("ui-collab");

    // 3. Spawn worker via REST
    const addRes = await app.request("/api/swarms/ui-collab/workers", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "designer",
        roleProfileId: "research",
        brief: "Capture layout audit",
        autoWake: false,
      }),
    });
    expect(addRes.status).toBe(201);

    // 4. Human-in-the-loop intervention directly on board wakes @designer
    const postRes = await app.request("/api/swarms/ui-collab/messages", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        content: "@designer please inspect mobile spacing and share screenshot.",
      }),
    });
    expect(postRes.status).toBe(201);
    const postBody = (await postRes.json()) as { message: { author: string; kind: string } };
    expect(postBody.message.author).toBe("user");
    expect(postBody.message.kind).toBe("intervention");

    await manager.getSwarm("ui-collab")!.waitForIdle(5000);

    // 5. GET snapshot exposes messages + artifact timeline
    const snapRes = await app.request("/api/swarms/ui-collab");
    expect(snapRes.status).toBe(200);
    const snapBody = (await snapRes.json()) as {
      swarm: {
        messages: Array<{ author: string }>;
        artifacts: Array<{ label?: string; artifact: { label: string } }>;
      };
    };
    expect(snapBody.swarm.messages.some((m) => m.author === "user")).toBe(true);
    expect(snapBody.swarm.messages.some((m) => m.author === "designer")).toBe(true);
    expect(snapBody.swarm.artifacts).toHaveLength(1);
    expect(snapBody.swarm.artifacts[0].artifact.label).toBe("screenshot.png");

    // 6. Human pauses and then kills worker via REST
    const stopRes = await app.request("/api/swarms/ui-collab/workers/designer/stop", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ reason: "human paused" }),
    });
    expect(stopRes.status).toBe(200);

    const killRes = await app.request("/api/swarms/ui-collab/workers/designer/kill", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ reason: "human terminated" }),
    });
    expect(killRes.status).toBe(200);

    // 7. Verify real-time WS app_event stream captured all key lifecycle events
    const eventTypes = new Set(streamedEvents.map((e) => e.type));
    expect(eventTypes.has("swarm_created")).toBe(true);
    expect(eventTypes.has("swarm_board_message")).toBe(true);
    expect(eventTypes.has("swarm_roster_event")).toBe(true);
    expect(eventTypes.has("swarm_runtime_event")).toBe(true);
    expect(eventTypes.has("swarm_worker_progress")).toBe(true);
    expect(wsMessages.length).toBe(streamedEvents.length);
    expect(wsMessages[0]).toMatchObject({
      type: "app_event",
      event: { type: "swarm:event", source: "server" },
    });

    // 8. Delete / dispose swarm
    const delRes = await app.request("/api/swarms/ui-collab", { method: "DELETE" });
    expect(delRes.status).toBe(200);

    await scheduler.dispose();
  });
});
