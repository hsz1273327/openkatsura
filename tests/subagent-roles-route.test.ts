import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import { AnchorQueueScheduler } from "../core/subagent/anchor-queue-scheduler.ts";
import { BuiltinSubagentExecutionBackend } from "../core/subagent/builtin-backend.ts";
import { CliSubagentBackend } from "../core/subagent/cli-backend.ts";
import { SubagentBackendRegistry } from "../core/subagent/execution-backend.ts";
import { HeadlessCliDriverRegistry } from "../core/subagent/headless-cli-driver.ts";
import { SubagentRoleRegistry } from "../core/subagent/role-profiles.ts";
import { createSubagentRolesRoute } from "../server/routes/subagent-roles.ts";

function makeTestApp(principal?: Record<string, unknown>) {
  const registry = new SubagentRoleRegistry();
  const persistSpy = vi.fn();
  const engine = {
    getSubagentRoleRegistry: () => registry,
    saveSubagentRoleCustomizations: persistSpy,
  };
  const app = new Hono();
  if (principal) {
    app.use("*", async (c, next) => {
      (c as unknown as { set: (k: string, v: unknown) => void }).set("authPrincipal", principal);
      await next();
    });
  }
  app.route("/api", createSubagentRolesRoute(engine));
  return { app, registry, persistSpy };
}

describe("Subagent roles preference REST routes (/api/preferences/subagent-roles)", () => {
  it("lists built-in roles and supports full CRUD + reset lifecycle", async () => {
    const { app, persistSpy } = makeTestApp();

    // GET list
    const listRes = await app.request("/api/preferences/subagent-roles");
    expect(listRes.status).toBe(200);
    const listBody = await listRes.json();
    expect(listBody.roles.map((r: { id: string }) => r.id)).toEqual([
      "research",
      "coding",
      "browser",
      "computer_use",
    ]);

    // POST create custom role
    const createRes = await app.request("/api/preferences/subagent-roles", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: "docs-writer",
        name: "Docs Writer",
        description: "Updates markdown documentation",
        systemPrompt: "Write concise technical docs.",
        access: "write",
        anchorStrategy: "git-repo",
        backend: { type: "builtin" },
      }),
    });
    expect(createRes.status).toBe(201);
    const createdBody = await createRes.json();
    expect(createdBody.role.id).toBe("docs-writer");
    expect(persistSpy).toHaveBeenCalledTimes(1);

    // GET single role
    const getRes = await app.request("/api/preferences/subagent-roles/docs-writer");
    expect(getRes.status).toBe(200);
    expect((await getRes.json()).role.name).toBe("Docs Writer");

    // PUT update role
    const putRes = await app.request("/api/preferences/subagent-roles/docs-writer", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "Technical Writer",
        description: "Updated desc",
        systemPrompt: "Write crisp docs.",
        access: "write",
        anchorStrategy: "directory",
        backend: { type: "cli", driverId: "opencode" },
      }),
    });
    expect(putRes.status).toBe(200);
    const updatedBody = await putRes.json();
    expect(updatedBody.role).toMatchObject({
      id: "docs-writer",
      name: "Technical Writer",
      anchorStrategy: "directory",
      backend: { type: "cli", driverId: "opencode" },
    });

    // DELETE custom role
    const delRes = await app.request("/api/preferences/subagent-roles/docs-writer", {
      method: "DELETE",
    });
    expect(delRes.status).toBe(200);
    expect(await delRes.json()).toMatchObject({ deleted: true, restoredBuiltin: false });

    // GET missing role -> 404
    const missingRes = await app.request("/api/preferences/subagent-roles/docs-writer");
    expect(missingRes.status).toBe(404);
  });

  it("enforces settings.write scope on all mutating endpoints while allowing reads", async () => {
    const readOnlyPrincipal = {
      credentialKind: "device_token",
      trustState: "remote",
      scopes: ["settings.read", "chat.write"],
    };
    const { app, persistSpy } = makeTestApp(readOnlyPrincipal);

    expect((await app.request("/api/preferences/subagent-roles")).status).toBe(200);

    const postRes = await app.request("/api/preferences/subagent-roles", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: "unauth-role",
        name: "Unauth",
        description: "desc",
        systemPrompt: "prompt",
        access: "read",
        anchorStrategy: "parallel",
        backend: { type: "builtin" },
      }),
    });
    expect(postRes.status).toBe(403);

    const putRes = await app.request("/api/preferences/subagent-roles/coding", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "Coding",
        description: "desc",
        systemPrompt: "prompt",
        access: "write",
        anchorStrategy: "git-repo",
        backend: { type: "builtin" },
      }),
    });
    expect(putRes.status).toBe(403);

    const delRes = await app.request("/api/preferences/subagent-roles/coding", {
      method: "DELETE",
    });
    expect(delRes.status).toBe(403);

    const resetRes = await app.request("/api/preferences/subagent-roles/reset", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: "coding" }),
    });
    expect(resetRes.status).toBe(403);
    expect(persistSpy).not.toHaveBeenCalled();
  });

  it("returns 400 on invalid role payloads and rejects deleting an un-customized built-in role", async () => {
    const { app } = makeTestApp();

    const invalidRes = await app.request("/api/preferences/subagent-roles", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: "__proto__",
        name: "Bad",
        description: "Bad",
        systemPrompt: "Bad",
        access: "read",
        anchorStrategy: "parallel",
        backend: { type: "builtin" },
      }),
    });
    expect(invalidRes.status).toBe(400);

    const deleteBuiltinRes = await app.request("/api/preferences/subagent-roles/research", {
      method: "DELETE",
    });
    expect(deleteBuiltinRes.status).toBe(400);
  });

  it("resets overridden built-in roles via POST /reset and rejects malformed JSON without wiping customizations", async () => {
    const { app, registry } = makeTestApp();

    const overrideRes = await app.request("/api/preferences/subagent-roles/coding", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "Custom Coding",
        description: "Custom",
        systemPrompt: "Custom prompt",
        access: "write",
        anchorStrategy: "git-worktree",
        backend: { type: "cli", driverId: "codex" },
      }),
    });
    expect(overrideRes.status).toBe(200);

    // Malformed JSON must return 400 and leave existing customizations intact
    const badResetRes = await app.request("/api/preferences/subagent-roles/reset", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{ bad json",
    });
    expect(badResetRes.status).toBe(400);
    expect(registry.get("coding")?.backend).toEqual({ type: "cli", driverId: "codex" });

    const resetRes = await app.request("/api/preferences/subagent-roles/reset", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: "coding" }),
    });
    expect(resetRes.status).toBe(200);
    const resetBody = await resetRes.json();
    const coding = resetBody.roles.find((r: { id: string }) => r.id === "coding");
    expect(coding.anchorStrategy).toBe("git-repo");
    expect(coding.backend).toEqual({ type: "builtin" });
  });

  it("exposes live AnchorQueueScheduler snapshot at GET /api/preferences/subagent-roles/queues", async () => {
    // 1. Fallback when scheduler is absent
    const { app: fallbackApp } = makeTestApp();
    const fallbackRes = await fallbackApp.request("/api/preferences/subagent-roles/queues");
    expect(fallbackRes.status).toBe(200);
    expect(await fallbackRes.json()).toEqual({
      queues: {
        disposed: false,
        totalActive: 0,
        totalQueued: 0,
        anchors: {},
      },
    });

    // 2. Real AnchorQueueScheduler with an active holder + queued waiter
    const scheduler = new AnchorQueueScheduler();
    const registry = new SubagentRoleRegistry();
    const app = new Hono();
    app.route("/api", createSubagentRolesRoute({
      getSubagentRoleRegistry: () => registry,
      getAnchorQueueScheduler: () => scheduler,
    }));

    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const firstRun = scheduler.schedule(
      { policy: "keyed", anchorKey: "git:/repos/openkatsura", taskId: "t1", role: "coding", label: "First" },
      async () => {
        await firstGate;
      },
    );
    const secondRun = scheduler.schedule(
      { policy: "keyed", anchorKey: "git:/repos/openkatsura", taskId: "t2", role: "coding", label: "Second" },
      async () => {},
    );

    const liveRes = await app.request("/api/preferences/subagent-roles/queues");
    expect(liveRes.status).toBe(200);
    const liveBody = await liveRes.json();
    expect(liveBody.queues.totalActive).toBe(1);
    expect(liveBody.queues.totalQueued).toBe(1);
    expect(liveBody.queues.anchors["git:/repos/openkatsura"]).toMatchObject({
      anchorKey: "git:/repos/openkatsura",
      policy: "keyed",
      activeCount: 1,
      queueLength: 1,
    });

    releaseFirst();
    await Promise.all([firstRun, secondRun]);
    await scheduler.dispose();
  });

  it("lists registered backends and probes headless CLI drivers via /api/subagent-backends (#45)", async () => {
    const roleRegistry = new SubagentRoleRegistry();
    const backendRegistry = new SubagentBackendRegistry();
    const driverRegistry = new HeadlessCliDriverRegistry();

    backendRegistry.register(
      new BuiltinSubagentExecutionBackend({
        executeIsolated: async () => ({ replyText: "ok" }),
      }),
    );
    const agyDriver = driverRegistry.register(
      {
        id: "agy",
        name: "Antigravity CLI (agy)",
        command: "agy",
        argsTemplate: ["--print", "{{prompt}}"],
        healthCheck: { args: ["--version"] },
      },
      { pluginId: "headless-cli-agy" },
    );
    backendRegistry.register(new CliSubagentBackend(agyDriver));

    const probeSpy = vi.fn(async (driver) => ({
      driverId: driver.id,
      command: driver.command,
      available: true,
      version: "agy 1.2.3",
      error: null,
      latencyMs: 12,
    }));

    const app = new Hono();
    app.route("/api", createSubagentRolesRoute({
      getSubagentRoleRegistry: () => roleRegistry,
      getSubagentBackendRegistry: () => backendRegistry,
      getHeadlessCliDriverRegistry: () => driverRegistry,
      probeHeadlessCliDriver: probeSpy,
    }));

    // 1. GET /api/subagent-backends returns builtin + plugin CLI backend
    const listRes = await app.request("/api/subagent-backends");
    expect(listRes.status).toBe(200);
    const listBody = await listRes.json();
    expect(listBody.backends.map((b: { id: string }) => b.id)).toEqual(["builtin", "cli:agy"]);
    expect(listBody.drivers.map((d: { id: string }) => d.id)).toEqual(["agy"]);

    // 2. POST /api/subagent-backends/agy/probe invokes probe and returns result
    const probeRes = await app.request("/api/subagent-backends/agy/probe", { method: "POST" });
    expect(probeRes.status).toBe(200);
    const probeBody = await probeRes.json();
    expect(probeBody.probe).toMatchObject({
      driverId: "agy",
      available: true,
      version: "agy 1.2.3",
    });
    expect(probeSpy).toHaveBeenCalledTimes(1);

    // 3. POST /api/subagent-backends/unknown/probe returns 404
    const missingProbe = await app.request("/api/subagent-backends/unknown/probe", { method: "POST" });
    expect(missingProbe.status).toBe(404);

    // 4. POST /api/subagent-backends/:driverId/probe enforces settings.write scope (403 for read-only principal)
    const restrictedApp = new Hono();
    restrictedApp.use("*", async (c, next) => {
      (c as unknown as { set: (k: string, v: unknown) => void }).set("authPrincipal", {
        credentialKind: "device_token",
        trustState: "remote",
        scopes: ["settings.read"],
      });
      await next();
    });
    restrictedApp.route("/api", createSubagentRolesRoute({
      getSubagentRoleRegistry: () => roleRegistry,
      getSubagentBackendRegistry: () => backendRegistry,
      getHeadlessCliDriverRegistry: () => driverRegistry,
      probeHeadlessCliDriver: probeSpy,
    }));
    expect((await restrictedApp.request("/api/subagent-backends")).status).toBe(200);
    const forbiddenProbe = await restrictedApp.request("/api/subagent-backends/agy/probe", { method: "POST" });
    expect(forbiddenProbe.status).toBe(403);
    expect(probeSpy).toHaveBeenCalledTimes(1);
  });
});
