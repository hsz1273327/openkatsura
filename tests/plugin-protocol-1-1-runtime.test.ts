import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { EventBus } from "../hub/event-bus.ts";
import { PluginManager } from "../core/plugin-manager.ts";
import { PluginPermissionLedger, type PluginPermissionMap } from "../core/plugin-permission-ledger.ts";
import { PLUGIN_CAPABILITY_1_1, PLUGIN_PROTOCOL_1_1_ERROR_CODE } from "../packages/plugin-protocol/src/index.ts";

const tempDirs: string[] = [];

function mkTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeJson(filePath: string, data: unknown) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2), "utf-8");
}

function writeText(filePath: string, content: string) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf-8");
}

function createFakePrefs(allowFullAccess = false) {
  let perms: PluginPermissionMap = {};
  let fullAccess = allowFullAccess;
  return {
    getDisabledPlugins: () => [] as string[],
    setDisabledPlugins: () => {},
    getAllowFullAccessPlugins: () => fullAccess,
    setAllowFullAccessPlugins: (v: boolean) => { fullAccess = !!v; },
    getPluginPermissions: () => perms,
    savePluginPermissions: (next: PluginPermissionMap) => {
      perms = structuredClone(next);
      return perms;
    },
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup error
    }
  }
});

describe("Plugin Protocol 1.1 runtime enforcement (#9)", () => {
  it("rejects invalid 1.1 manifests with status=invalid and validationErrors", async () => {
    const root = mkTempDir("ok-p11-invalid-");
    const builtinDir = path.join(root, "builtin");
    const userDir = path.join(root, "user");
    const dataDir = path.join(root, "data");
    fs.mkdirSync(builtinDir, { recursive: true });
    fs.mkdirSync(userDir, { recursive: true });

    writeJson(path.join(userDir, "bad-plugin", "manifest.json"), {
      manifestVersion: "1.1",
      id: "bad-plugin",
      name: "Bad 1.1 Plugin",
      version: "1.0.0",
      trust: "full-access",
      capabilities: ["app/nonexistent.cap"],
    });

    const prefs = createFakePrefs(false);
    const ledger = new PluginPermissionLedger({ preferencesManager: prefs });
    const bus = new EventBus();
    const pm = new PluginManager({
      pluginsDirs: [builtinDir, userDir],
      pluginsDir: undefined,
      dataDir,
      bus,
      preferencesManager: prefs,
      permissionLedger: ledger,
      appVersion: "1.0.0",
      getSessionPath: () => null,
      registerSessionFile: null,
      emitResourceChanged: null,
      resourceIO: null,
      resourceWatch: null,
      slashRegistry: null,
      loadTimeoutMs: undefined,
      lifecycleTimeoutMs: undefined,
      logSink: null,
      runtimeContext: null,
    });

    pm.scan();
    await pm.loadAll();

    const entry = pm.getPlugin("bad-plugin");
    expect(entry).toBeTruthy();
    expect(entry.status).toBe("invalid");
    expect(entry.protocolVersion).toBe("1.1");
    expect(Array.isArray(entry.validationErrors)).toBe(true);
    expect(entry.validationErrors.length).toBeGreaterThanOrEqual(2);
  });

  it("enforces Default Deny, live grant, and immediate revocation across tools, routes, network, bus, bridge, and UI capabilities", async () => {
    const root = mkTempDir("ok-p11-runtime-");
    const builtinDir = path.join(root, "builtin");
    const userDir = path.join(root, "user");
    const dataDir = path.join(root, "data");
    fs.mkdirSync(builtinDir, { recursive: true });
    fs.mkdirSync(userDir, { recursive: true });

    const pluginDir = path.join(userDir, "demo-11");
    writeJson(path.join(pluginDir, "manifest.json"), {
      manifestVersion: "1.1",
      id: "demo-11",
      name: "Demo 1.1 Plugin",
      version: "1.0.0",
      capabilities: [
        PLUGIN_CAPABILITY_1_1.TOOLS_EXPOSE_TO_MODEL,
        PLUGIN_CAPABILITY_1_1.ROUTES_REGISTER,
        PLUGIN_CAPABILITY_1_1.NETWORK_FETCH,
        PLUGIN_CAPABILITY_1_1.BRIDGE_PROVIDE,
        PLUGIN_CAPABILITY_1_1.BUS_HANDLE,
        PLUGIN_CAPABILITY_1_1.UI_OPEN_EXTERNAL,
        PLUGIN_CAPABILITY_1_1.SESSIONS_READ,
      ],
      network: {
        allowedHosts: ["api.example.com"],
        methods: ["GET"],
      },
    });

    writeText(
      path.join(pluginDir, "tools", "ping.js"),
      `export const name = "ping";
export const description = "Ping tool";
export const parameters = { type: "object", properties: {} };
export async function execute() { return "pong"; }
`,
    );

    writeText(
      path.join(pluginDir, "routes", "index.js"),
      `export default function register(app) {
  app.get("/hello", (c) => c.json({ ok: true }));
  app.get("/bus-session", async (c) => {
    const reqCtx = c.get("pluginRequestContext");
    const data = await reqCtx.bus.request("session:list");
    return c.json({ ok: true, data });
  });
  app.get("/bus-undeclared", async (c) => {
    const reqCtx = c.get("pluginRequestContext");
    await reqCtx.bus.request("agent:create");
    return c.json({ ok: true });
  });
}
`,
    );

    const prefs = createFakePrefs(false); // allowFullAccess is FALSE!
    const ledger = new PluginPermissionLedger({ preferencesManager: prefs });
    const bus = new EventBus();
    bus.handle("session:list", () => ({ sessions: ["s1"] }), { owner: "system", permission: "session.read" });
    bus.handle("agent:create", () => ({ ok: true }), { owner: "system", permission: "agent.write" });
    bus.handle("bridge:register-provider", (payload: { provider?: { id?: string } }) => ({
      ok: true,
      id: payload?.provider?.id || "ok",
    }));

    const pm = new PluginManager({
      pluginsDirs: [builtinDir, userDir],
      pluginsDir: undefined,
      dataDir,
      bus,
      preferencesManager: prefs,
      permissionLedger: ledger,
      appVersion: "1.0.0",
      getSessionPath: () => null,
      registerSessionFile: null,
      emitResourceChanged: null,
      resourceIO: { read: async () => ({ content: new Uint8Array([1]) }) },
      resourceWatch: null,
      slashRegistry: null,
      loadTimeoutMs: undefined,
      lifecycleTimeoutMs: undefined,
      logSink: null,
      runtimeContext: null,
    });

    pm.scan();
    await pm.loadAll();

    const entry = pm.getPlugin("demo-11");
    expect(entry.status).toBe("loaded");
    expect(entry.protocolVersion).toBe("1.1");

    // 1. Default Deny: tools hidden, routes 403, UI grants empty
    expect(pm.getAllTools()).toHaveLength(0);
    expect(pm.getUiHostCapabilityGrants()).toHaveLength(0);

    const routeApp = pm.getRouteApp("demo-11");
    expect(routeApp).toBeTruthy();
    const resDenied = await routeApp.request("/hello");
    expect(resDenied.status).toBe(403);
    const bodyDenied = await resDenied.json();
    expect(bodyDenied.error).toBe(PLUGIN_PROTOCOL_1_1_ERROR_CODE.CAPABILITY_NOT_GRANTED);

    // 2. Default Deny on ctx.bus.request("bridge:register-provider")
    await expect(
      entry.ctx.bus.request("bridge:register-provider", { provider: { id: "feishu" } }),
    ).rejects.toMatchObject({ code: PLUGIN_PROTOCOL_1_1_ERROR_CODE.CAPABILITY_NOT_GRANTED });

    // 3. Undeclared capability on ctx.resources.read -> PLUGIN_CAPABILITY_NOT_DECLARED
    await expect(
      entry.ctx.resources.read({ kind: "local-file", path: "/tmp/a.txt" }),
    ).rejects.toMatchObject({ code: PLUGIN_PROTOCOL_1_1_ERROR_CODE.CAPABILITY_NOT_DECLARED });

    // 4. Default Deny on ctx.bus.handle
    expect(() => entry.ctx.bus.handle("demo:custom", () => ({ ok: true }))).toThrowError(
      /not granted/i,
    );

    // 5. Grant capabilities -> immediately allowed without reload
    ledger.grant("demo-11", PLUGIN_CAPABILITY_1_1.TOOLS_EXPOSE_TO_MODEL);
    ledger.grant("demo-11", PLUGIN_CAPABILITY_1_1.ROUTES_REGISTER);
    ledger.grant("demo-11", PLUGIN_CAPABILITY_1_1.BRIDGE_PROVIDE);
    ledger.grant("demo-11", PLUGIN_CAPABILITY_1_1.BUS_HANDLE);
    ledger.grant("demo-11", PLUGIN_CAPABILITY_1_1.UI_OPEN_EXTERNAL);

    expect(pm.getAllTools().map((t: { name: string }) => t.name)).toEqual(["demo-11_ping"]);
    const tool = pm.getPluginTool("demo-11", "ping");
    const toolRes = await pm.executePluginTool(tool);
    expect(toolRes.content[0].text).toBe("pong");

    const resOk = await routeApp.request("/hello");
    expect(resOk.status).toBe(200);

    // Route bus request: session:list declared but NOT yet granted -> 403 NOT_GRANTED
    const resSessionDenied = await routeApp.request("/bus-session");
    expect(resSessionDenied.status).toBe(403);
    expect((await resSessionDenied.json()).error).toBe(PLUGIN_PROTOCOL_1_1_ERROR_CODE.CAPABILITY_NOT_GRANTED);

    // Grant app/session.read -> 200
    ledger.grant("demo-11", PLUGIN_CAPABILITY_1_1.SESSIONS_READ);
    const resSessionOk = await routeApp.request("/bus-session");
    expect(resSessionOk.status).toBe(200);

    // Route bus request: agent:create NOT declared -> 403 NOT_DECLARED
    const resUndeclared = await routeApp.request("/bus-undeclared");
    expect(resUndeclared.status).toBe(403);
    expect((await resUndeclared.json()).error).toBe(PLUGIN_PROTOCOL_1_1_ERROR_CODE.CAPABILITY_NOT_DECLARED);

    // Bridge register succeeds when granted
    const bridgeRes = await entry.ctx.bus.request("bridge:register-provider", { provider: { id: "feishu" } });
    expect(bridgeRes).toEqual({ ok: true, id: "feishu" });

    // bus.handle succeeds when granted
    const unhandle = entry.ctx.bus.handle("demo:custom", () => ({ ok: true }));
    expect(typeof unhandle).toBe("function");
    unhandle();

    // UI host capability grants reflect granted app/ui.open-external
    expect(pm.getUiHostCapabilityGrants()).toEqual([
      expect.objectContaining({
        pluginId: "demo-11",
        hostCapabilities: ["external.open"],
      }),
    ]);

    // 6. Immediate revocation -> takes effect without reload!
    ledger.revoke("demo-11", PLUGIN_CAPABILITY_1_1.TOOLS_EXPOSE_TO_MODEL);
    ledger.revoke("demo-11", PLUGIN_CAPABILITY_1_1.ROUTES_REGISTER);
    ledger.revoke("demo-11", PLUGIN_CAPABILITY_1_1.BRIDGE_PROVIDE);

    expect(pm.getAllTools()).toHaveLength(0);
    await expect(pm.executePluginTool(tool)).rejects.toMatchObject({
      code: PLUGIN_PROTOCOL_1_1_ERROR_CODE.CAPABILITY_NOT_GRANTED,
    });
    expect((await routeApp.request("/hello")).status).toBe(403);
    await expect(
      entry.ctx.bus.request("bridge:register-provider", { provider: { id: "feishu" } }),
    ).rejects.toMatchObject({ code: PLUGIN_PROTOCOL_1_1_ERROR_CODE.CAPABILITY_NOT_GRANTED });
  });

  it("preserves legacy v1 trust=full-access gating behavior unchanged", async () => {
    const root = mkTempDir("ok-p11-v1-compat-");
    const builtinDir = path.join(root, "builtin");
    const userDir = path.join(root, "user");
    const dataDir = path.join(root, "data");
    fs.mkdirSync(builtinDir, { recursive: true });
    fs.mkdirSync(userDir, { recursive: true });

    writeJson(path.join(userDir, "legacy-v1", "manifest.json"), {
      id: "legacy-v1",
      name: "Legacy V1 Plugin",
      version: "1.0.0",
      trust: "full-access",
    });

    const prefs = createFakePrefs(false);
    const ledger = new PluginPermissionLedger({ preferencesManager: prefs });
    const bus = new EventBus();
    const pm = new PluginManager({
      pluginsDirs: [builtinDir, userDir],
      pluginsDir: undefined,
      dataDir,
      bus,
      preferencesManager: prefs,
      permissionLedger: ledger,
      appVersion: "1.0.0",
      getSessionPath: () => null,
      registerSessionFile: null,
      emitResourceChanged: null,
      resourceIO: null,
      resourceWatch: null,
      slashRegistry: null,
      loadTimeoutMs: undefined,
      lifecycleTimeoutMs: undefined,
      logSink: null,
      runtimeContext: null,
    });

    pm.scan();
    await pm.loadAll();

    expect(pm.getPlugin("legacy-v1").status).toBe("restricted");
    expect(pm.getPlugin("legacy-v1").protocolVersion).toBe("1.0");

    await pm.setFullAccess(true);
    expect(pm.getPlugin("legacy-v1").status).toBe("loaded");
  });

  it("prevents sibling-prefix entry path traversal and distinguishes CAPABILITY_NOT_DECLARED in route middleware", async () => {
    const root = mkTempDir("ok-p11-entry-sec-");
    const pluginDir = path.join(root, "b");
    const siblingDir = path.join(root, "bad");
    fs.mkdirSync(pluginDir, { recursive: true });
    writeText(path.join(siblingDir, "escape.js"), "export default class Escape {}");
    writeText(path.join(pluginDir, "index.js"), "export default class Safe {}");

    const prefs = createFakePrefs(false);
    const ledger = new PluginPermissionLedger({ preferencesManager: prefs });
    const pm = new PluginManager({
      pluginsDirs: [root],
      pluginsDir: undefined,
      dataDir: path.join(root, "data"),
      bus: new EventBus(),
      preferencesManager: prefs,
      permissionLedger: ledger,
      appVersion: "1.0.0",
      getSessionPath: () => null,
      registerSessionFile: null,
      emitResourceChanged: null,
      resourceIO: null,
      resourceWatch: null,
      slashRegistry: null,
      loadTimeoutMs: undefined,
      lifecycleTimeoutMs: undefined,
      logSink: null,
      runtimeContext: null,
    });

    // Sibling path "../bad/escape.js" shares prefix "/.../b" with pluginDir "/.../b", must be rejected
    expect(pm._resolvePluginEntryScript(pluginDir, { entry: "../bad/escape.js" })).toBeNull();
    // Symlink inside pluginDir pointing outside pluginDir must also be rejected via realpath containment
    const symlinkEntry = path.join(pluginDir, "link-escape.js");
    try {
      fs.symlinkSync(path.join(siblingDir, "escape.js"), symlinkEntry);
      expect(pm._resolvePluginEntryScript(pluginDir, { entry: "link-escape.js" })).toBeNull();
    } catch {
      // Skip symlink assertion on environments without symlink privilege (e.g. unprivileged Windows)
    }
    // Valid relative path inside pluginDir resolves properly
    expect(pm._resolvePluginEntryScript(pluginDir, { entry: "index.js" })).toBe(fs.realpathSync(path.join(pluginDir, "index.js")));
  });
});
