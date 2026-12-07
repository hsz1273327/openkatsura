import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Hono } from "hono";
import {
  WorkTrackerRegistry,
  registerWorkTrackerBusHandlers,
  type WorkTrackerAdapter,
} from "../core/tracker/index.ts";
import { createWorkTrackersRoute } from "../server/routes/work-trackers.ts";
import { classifyHttpRoute } from "../server/http/route-security.ts";
import { createGithubWorkTrackerAdapter } from "../examples/plugins/tracker-github/adapter.js";
import { createGiteaWorkTrackerAdapter } from "../examples/plugins/tracker-gitea/adapter.js";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("WorkTrackerRegistry, local adapter, and secure credentials (#47)", () => {
  it("runs full Issue/Milestone/Label/Comment/Artifact/Watch lifecycle on built-in local adapter", async () => {
    const home = createTempDir("katsura-tracker-local-");
    const registry = new WorkTrackerRegistry({ hanakoHome: home });

    expect(registry.listAdapters().map((a) => a.id)).toContain("local");

    const binding = registry.createBinding({
      projectKey: "/workspace/demo",
      adapterId: "local",
      displayName: "Demo Local Board",
      config: { token: "should-be-stripped" },
    });
    expect(binding.adapterId).toBe("local");
    expect(binding.hasCredentials).toBe(false);
    expect(binding.config).not.toHaveProperty("token");

    const { adapter, context } = registry.resolveExecution(binding.id);

    const ms = await adapter.createMilestone!(binding, { title: "v1.0", description: "Initial release" }, context);
    expect(ms.number).toBe(1);

    const created = await adapter.createIssue(
      binding,
      { title: "Build WorkTracker", body: "Spec details", labels: ["agent:ready"], milestone: ms.id },
      context,
    );
    expect(created.number).toBe(1);
    expect(created.labels).toEqual(["agent:ready"]);
    expect(created.milestone?.title).toBe("v1.0");

    const listed = await adapter.listIssues(binding, { state: "open", labels: ["agent:ready"] }, context);
    expect(listed).toHaveLength(1);

    const labeled = await adapter.addLabels(binding, created.id, ["role:coding"], context);
    expect(labeled.labels).toEqual(["agent:ready", "role:coding"]);

    const unlabeled = await adapter.removeLabels(binding, created.id, ["agent:ready"], context);
    expect(unlabeled.labels).toEqual(["role:coding"]);

    const comment = await adapter.addComment(binding, created.id, "Started implementation", context);
    expect(comment.body).toBe("Started implementation");
    expect(await adapter.listComments(binding, created.id, context)).toHaveLength(1);

    const artifact = await adapter.attachArtifact(
      binding,
      created.id,
      {
        name: "preview.png",
        mimeType: "image/png",
        contentBase64: Buffer.from("PNGDATA").toString("base64"),
        summary: "Render preview",
      },
      context,
    );
    expect(artifact.name).toBe("preview.png");
    expect(artifact.path && fs.existsSync(artifact.path)).toBe(true);

    const watch1 = await adapter.watchChanges!(binding, null, context);
    expect(watch1.events.length).toBeGreaterThanOrEqual(4);
    expect(watch1.nextCursor).toBeTruthy();

    await adapter.updateIssue(binding, created.id, { state: "closed" }, context);
    const watch2 = await adapter.watchChanges!(binding, watch1.nextCursor, context);
    expect(watch2.events).toHaveLength(1);
    expect(watch2.events[0].kind).toBe("issue_updated");
    expect(watch2.events[0].issue?.state).toBe("closed");

    const milestones = await adapter.listMilestones(binding, { state: "open" }, context);
    expect(milestones[0].closedIssues).toBe(1);
    expect(milestones[0].openIssues).toBe(0);
  });

  it("isolates secret credentials in credentials.json and persists across reload without leaking plaintext", () => {
    const home = createTempDir("katsura-tracker-creds-");
    const registry1 = new WorkTrackerRegistry({ hanakoHome: home });
    registry1.registerAdapter(createGithubWorkTrackerAdapter() as unknown as WorkTrackerAdapter, {
      pluginId: "tracker-github",
    });

    const binding = registry1.createBinding({
      projectKey: "/workspace/repo",
      adapterId: "github",
      displayName: "OpenKatsura GitHub",
      config: { owner: "hsz1273327", repo: "openkatsura" },
      credentials: { token: "ghp_super_secret_token" },
    });
    expect(binding.hasCredentials).toBe(true);

    // Verify bindings.json never contains secret token
    const bindingsRaw = fs.readFileSync(path.join(home, "work-trackers", "bindings.json"), "utf-8");
    expect(bindingsRaw).not.toContain("ghp_super_secret_token");

    // Verify reload preserves binding & credentials
    const registry2 = new WorkTrackerRegistry({ hanakoHome: home });
    registry2.registerAdapter(createGithubWorkTrackerAdapter() as unknown as WorkTrackerAdapter, {
      pluginId: "tracker-github",
    });
    const reloaded = registry2.getBinding(binding.id);
    expect(reloaded?.hasCredentials).toBe(true);
    const exec = registry2.resolveExecution(binding.id);
    expect(exec.context.credentials.token).toBe("ghp_super_secret_token");
  });

  it("enforces EventBus ownership, protects built-in local adapter, and auto-cleans on plugin_unloaded", () => {
    const home = createTempDir("katsura-tracker-bus-");
    const registry = new WorkTrackerRegistry({ hanakoHome: home });
    const handlers = new Map<string, (payload?: Record<string, unknown>, ctx?: { caller?: { pluginId?: string } | null } | null) => unknown>();
    const listeners: Array<(event: { type?: string; pluginId?: string }) => void> = [];

    const bus = {
      handle: (type: string, fn: (payload?: Record<string, unknown>, ctx?: { caller?: { pluginId?: string } | null } | null) => unknown) => {
        handlers.set(type, fn);
      },
      subscribe: (fn: (event: { type?: string; pluginId?: string }) => void) => {
        listeners.push(fn);
      },
    };
    registerWorkTrackerBusHandlers(bus, { getRegistry: () => registry });

    const ghAdapter = createGithubWorkTrackerAdapter();
    const regOk = handlers.get("tracker:register-adapter")!(
      { adapter: ghAdapter },
      { caller: { pluginId: "tracker-github" } },
    ) as { ok: boolean };
    expect(regOk.ok).toBe(true);

    // Another plugin cannot overwrite github
    const overwriteDenied = handlers.get("tracker:register-adapter")!(
      { adapter: ghAdapter },
      { caller: { pluginId: "evil-plugin" } },
    ) as { ok: boolean; error?: string };
    expect(overwriteDenied.ok).toBe(false);
    expect(overwriteDenied.error).toContain("owned by plugin");

    // Cannot override built-in local
    const localDenied = handlers.get("tracker:register-adapter")!(
      { adapter: { ...ghAdapter, id: "local" } },
      { caller: { pluginId: "evil-plugin" } },
    ) as { ok: boolean; error?: string };
    expect(localDenied.ok).toBe(false);

    // plugin_unloaded auto-cleans plugin adapters
    for (const listener of listeners) {
      listener({ type: "plugin_unloaded", pluginId: "tracker-github" });
    }
    expect(registry.getAdapter("github")).toBeNull();
    expect(registry.getAdapter("local")).not.toBeNull();
  });
});

describe("Official GitHub & Gitea plugin adapters + REST routes (#47)", () => {
  it("executes GitHub REST API v3 contract via tracker-github plugin adapter", async () => {
    const calls: Array<{ method: string; url: string; auth?: string; body?: unknown }> = [];
    const mockFetch: typeof globalThis.fetch = async (url, init) => {
      const method = String(init?.method || "GET");
      const headers = (init?.headers || {}) as Record<string, string>;
      const parsedBody = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ method, url: String(url), auth: headers.Authorization, body: parsedBody });

      if (method === "POST" && String(url).endsWith("/issues")) {
        return new Response(
          JSON.stringify({
            number: 42,
            title: parsedBody.title,
            body: parsedBody.body || "",
            state: "open",
            labels: [{ name: "agent:ready" }],
            assignees: [],
            html_url: "https://github.com/hsz1273327/openkatsura/issues/42",
            created_at: "2026-12-07T00:00:00Z",
            updated_at: "2026-12-07T00:01:00Z",
          }),
          { status: 201 },
        );
      }
      if (method === "GET" && String(url).includes("/issues?")) {
        return new Response(
          JSON.stringify([
            {
              number: 42,
              title: "GitHub Task",
              body: "Details",
              state: "open",
              labels: [{ name: "agent:ready" }],
              assignees: [],
              created_at: "2026-12-07T00:00:00Z",
              updated_at: "2026-12-07T00:02:00Z",
            },
            {
              number: 43,
              title: "PR should be skipped",
              pull_request: { url: "..." },
              state: "open",
              labels: [],
              assignees: [],
              created_at: "2026-12-07T00:00:00Z",
              updated_at: "2026-12-07T00:02:00Z",
            },
          ]),
          { status: 200 },
        );
      }
      if (method === "POST" && String(url).endsWith("/comments")) {
        return new Response(
          JSON.stringify({
            id: 999,
            user: { login: "katsura-bot" },
            body: parsedBody.body,
            created_at: "2026-12-07T00:03:00Z",
          }),
          { status: 201 },
        );
      }
      return new Response("[]", { status: 200 });
    };

    const adapter = createGithubWorkTrackerAdapter({ fetchImpl: mockFetch });
    const binding = {
      id: "trk-gh",
      projectKey: "/repo",
      adapterId: "github",
      displayName: "GH",
      config: { owner: "hsz1273327", repo: "openkatsura" },
      hasCredentials: true,
      enabled: true,
      createdAt: "",
      updatedAt: "",
    };
    const ctx = { credentials: { token: "ghp_test" } };

    const created = await adapter.createIssue(binding, { title: "GitHub Task", labels: ["agent:ready"] }, ctx);
    expect(created.number).toBe(42);
    expect(calls[0].auth).toBe("Bearer ghp_test");

    const watched = await adapter.watchChanges(binding, "2026-12-07T00:01:00Z", ctx);
    expect(watched.events).toHaveLength(1);
    expect(watched.events[0].issueNumber).toBe(42);

    const art = await adapter.attachArtifact(
      binding,
      "42",
      { name: "pcb.png", mimeType: "image/png", url: "https://example.com/pcb.png", summary: "Top layer" },
      ctx,
    );
    expect(art.name).toBe("pcb.png");
    expect(calls.some((c) => c.method === "POST" && c.url.endsWith("/issues/42/comments"))).toBe(true);
  });

  it("executes Gitea REST API v1 contract via tracker-gitea plugin adapter", async () => {
    const calls: Array<{ method: string; url: string; auth?: string }> = [];
    const mockFetch: typeof globalThis.fetch = async (url, init) => {
      const method = String(init?.method || "GET");
      const headers = (init?.headers || {}) as Record<string, string>;
      calls.push({ method, url: String(url), auth: headers.Authorization });

      if (method === "GET" && String(url).endsWith("/labels")) {
        return new Response(JSON.stringify([{ id: 7, name: "agent:ready" }]), { status: 200 });
      }
      if (method === "POST" && String(url).endsWith("/issues")) {
        return new Response(
          JSON.stringify({
            number: 5,
            title: "Gitea Task",
            body: "Self-hosted",
            state: "open",
            labels: [{ id: 7, name: "agent:ready" }],
            assignees: [],
            created_at: "2026-12-07T00:00:00Z",
            updated_at: "2026-12-07T00:05:00Z",
          }),
          { status: 201 },
        );
      }
      if (method === "GET" && String(url).includes("/milestones")) {
        return new Response(
          JSON.stringify([{ id: 2, title: "Sprint 1", description: "", state: "open", open_issues: 1, closed_issues: 0 }]),
          { status: 200 },
        );
      }
      return new Response("[]", { status: 200 });
    };

    const adapter = createGiteaWorkTrackerAdapter({ fetchImpl: mockFetch });
    const binding = {
      id: "trk-gitea",
      projectKey: "/repo",
      adapterId: "gitea",
      displayName: "Gitea",
      config: { baseUrl: "http://127.0.0.1:3000", owner: "dev", repo: "pcb" },
      hasCredentials: true,
      enabled: true,
      createdAt: "",
      updatedAt: "",
    };
    const ctx = { credentials: { token: "gitea_pat_123" } };

    const issue = await adapter.createIssue(binding, { title: "Gitea Task", labels: ["agent:ready"] }, ctx);
    expect(issue.number).toBe(5);
    expect(calls[0].auth).toBe("token gitea_pat_123");

    const milestones = await adapter.listMilestones(binding, { state: "open" }, ctx);
    expect(milestones).toHaveLength(1);
    expect(milestones[0].title).toBe("Sprint 1");
  });

  it("exposes /api/work-trackers/* REST routes with scope enforcement", async () => {
    const home = createTempDir("katsura-tracker-routes-");
    const registry = new WorkTrackerRegistry({ hanakoHome: home });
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
    app.route("/api", createWorkTrackersRoute({ workTrackerRegistry: registry }));

    const adaptersRes = await app.request("/api/work-trackers/adapters");
    expect(adaptersRes.status).toBe(200);
    const adaptersJson = await adaptersRes.json();
    expect(adaptersJson.adapters.some((a: { id: string }) => a.id === "local")).toBe(true);

    const denied = await app.request("/api/work-trackers/bindings", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-test-scopes": "settings.read" },
      body: JSON.stringify({ projectKey: "/proj", adapterId: "local" }),
    });
    expect(denied.status).toBe(403);

    const createdRes = await app.request("/api/work-trackers/bindings", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-test-scopes": "settings.write" },
      body: JSON.stringify({ projectKey: "/proj", adapterId: "local", displayName: "Local Board" }),
    });
    expect(createdRes.status).toBe(201);
    const createdJson = await createdRes.json();

    const issueRes = await app.request(`/api/work-trackers/bindings/${createdJson.binding.id}/issues`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-test-scopes": "settings.write" },
      body: JSON.stringify({ title: "Route Created Issue" }),
    });
    expect(issueRes.status).toBe(201);

    const listIssuesRes = await app.request(`/api/work-trackers/bindings/${createdJson.binding.id}/issues`);
    expect(listIssuesRes.status).toBe(200);
    const listIssuesJson = await listIssuesRes.json();
    expect(listIssuesJson.count).toBe(1);

    expect(classifyHttpRoute({ method: "GET", path: "/api/work-trackers/adapters" })).toEqual({
      kind: "scope",
      scope: "settings.read",
    });
    expect(classifyHttpRoute({ method: "POST", path: "/api/work-trackers/bindings" })).toEqual({
      kind: "scope",
      scope: "settings.write",
    });
    expect(classifyHttpRoute({ method: "DELETE", path: "/api/work-trackers/bindings/b1" })).toEqual({
      kind: "scope",
      scope: "settings.write",
    });
  });
});
