import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { EventBus } from "../hub/event-bus.ts";
import { PluginManager } from "../core/plugin-manager.ts";
import { PluginPermissionLedger, type PluginPermissionMap } from "../core/plugin-permission-ledger.ts";
import { PluginWorkerHost } from "../core/plugin-worker-host.ts";
import { PLUGIN_CAPABILITY_1_1, PLUGIN_PROTOCOL_1_1_ERROR_CODE } from "../packages/plugin-protocol/src/index.ts";

const tempDirs: string[] = [];
const activeHosts: PluginWorkerHost[] = [];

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

function createFakePrefs() {
  let perms: PluginPermissionMap = {};
  return {
    getDisabledPlugins: () => [] as string[],
    setDisabledPlugins: () => {},
    getAllowFullAccessPlugins: () => false,
    setAllowFullAccessPlugins: () => {},
    getPluginPermissions: () => perms,
    savePluginPermissions: (next: PluginPermissionMap) => {
      perms = structuredClone(next);
      return perms;
    },
  };
}

afterEach(async () => {
  while (activeHosts.length > 0) {
    const host = activeHosts.pop()!;
    try {
      await host.stop();
    } catch {
      // ignore
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

describe("PluginWorkerHost & isolated-worker execution (#11)", () => {
  it("enforces Node 24 Permission Model: blocks child_process without --allow-child-process and allows it when granted", async () => {
    const root = mkTempDir("ok-worker-perm-");
    const pluginDir = path.join(root, "plugin");
    const dataDir = path.join(root, "data");
    const outsideFile = path.join(root, "secret.txt");
    writeText(outsideFile, "top-secret");

    const entryPath = path.join(pluginDir, "worker.mjs");
    writeText(
      entryPath,
      `import { execFileSync } from "node:child_process";
import fs from "node:fs";

export default class WorkerPlugin {
  onload(ctx) {
    ctx.registerTool({
      name: "spawn_test",
      description: "Try spawning a child process",
      parameters: { type: "object", properties: {} },
      async execute() {
        const out = execFileSync(process.execPath, ["-e", "process.stdout.write('spawn-ok')"], {
          encoding: "utf-8",
          env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
        });
        return out;
      },
    });
    ctx.registerTool({
      name: "read_outside",
      description: "Try reading outside pluginDir/dataDir",
      parameters: { type: "object", properties: { target: { type: "string" } } },
      async execute(params) {
        return fs.readFileSync(params.target, "utf-8");
      },
    });
  }
}
`,
    );

    // 1. Without allowChildProcess: child_process throws ERR_ACCESS_DENIED, outside FS read throws ERR_ACCESS_DENIED
    const deniedHost = new PluginWorkerHost({
      pluginId: "perm-test",
      pluginDir,
      dataDir,
      entryPath,
      allowChildProcess: false,
    });
    activeHosts.push(deniedHost);

    await deniedHost.start();
    expect(deniedHost.lastSpawnArgs).toContain("--permission");
    expect(deniedHost.lastSpawnArgs).not.toContain("--allow-child-process");

    await expect(deniedHost.callTool("spawn_test")).rejects.toMatchObject({
      code: "ERR_ACCESS_DENIED",
    });
    await expect(deniedHost.callTool("read_outside", { target: outsideFile })).rejects.toMatchObject({
      code: "ERR_ACCESS_DENIED",
    });
    await deniedHost.stop();

    // 2. With allowChildProcess: true -> --allow-child-process passed and spawn succeeds
    const allowedHost = new PluginWorkerHost({
      pluginId: "perm-test",
      pluginDir,
      dataDir,
      entryPath,
      allowChildProcess: true,
    });
    activeHosts.push(allowedHost);

    await allowedHost.start();
    expect(allowedHost.lastSpawnArgs).toContain("--allow-child-process");
    const spawnOut = await allowedHost.callTool("spawn_test");
    expect(spawnOut).toBe("spawn-ok");
    await allowedHost.stop();
  });

  it("supports idleTimeoutMs automatic teardown and transparent restart on next call", async () => {
    const root = mkTempDir("ok-worker-idle-");
    const pluginDir = path.join(root, "plugin");
    const dataDir = path.join(root, "data");
    const entryPath = path.join(pluginDir, "worker.mjs");
    writeText(
      entryPath,
      `export const tools = {
  echo: async (params) => ({ echoed: params?.msg || "hi", pid: process.pid }),
};
`,
    );

    const host = new PluginWorkerHost({
      pluginId: "idle-test",
      pluginDir,
      dataDir,
      entryPath,
      idleTimeoutMs: 250,
    });
    activeHosts.push(host);

    const first = (await host.callTool("echo", { msg: "one" })) as { echoed: string; pid: number };
    expect(first.echoed).toBe("one");
    expect(host.isRunning).toBe(true);

    // Wait for idle teardown
    await new Promise((r) => setTimeout(r, 450));
    expect(host.isRunning).toBe(false);

    // Next call restarts worker seamlessly
    const second = (await host.callTool("echo", { msg: "two" })) as { echoed: string; pid: number };
    expect(second.echoed).toBe("two");
    expect(host.isRunning).toBe(true);
    await host.stop();
  });

  it("integrates on-demand isolated-worker activation, host bus capability gating, and unload cleanup in PluginManager", async () => {
    const root = mkTempDir("ok-worker-pm-");
    const builtinDir = path.join(root, "builtin");
    const userDir = path.join(root, "user");
    const dataDir = path.join(root, "data");
    fs.mkdirSync(builtinDir, { recursive: true });
    fs.mkdirSync(userDir, { recursive: true });

    const pluginDir = path.join(userDir, "lazy-worker");
    writeJson(path.join(pluginDir, "manifest.json"), {
      manifestVersion: "1.1",
      id: "lazy-worker",
      name: "Lazy Worker Plugin",
      version: "1.0.0",
      entry: "worker.mjs",
      execution: "isolated-worker",
      capabilities: [
        PLUGIN_CAPABILITY_1_1.TOOLS_EXPOSE_TO_MODEL,
        PLUGIN_CAPABILITY_1_1.BRIDGE_PROVIDE,
      ],
      activation: {
        mode: "on-demand",
        idleTimeoutMs: 60000,
        tools: [
          {
            name: "greet",
            description: "Greet from isolated worker",
            parameters: { type: "object", properties: { name: { type: "string" } } },
          },
          {
            name: "register_bridge",
            description: "Call host bus bridge:register-provider",
            parameters: { type: "object", properties: {} },
          },
        ],
      },
    });

    writeText(
      path.join(pluginDir, "worker.mjs"),
      `export const tools = {
  greet: async (params) => \`hello \${params?.name || "world"}\`,
  register_bridge: async (_params, ctx) => ctx.bus.request("bridge:register-provider", { provider: { id: "worker-chat" } }),
};
`,
    );

    const prefs = createFakePrefs();
    const ledger = new PluginPermissionLedger({ preferencesManager: prefs });
    const bus = new EventBus();
    bus.handle("bridge:register-provider", (payload: { provider?: { id?: string } }) => ({
      ok: true,
      registered: payload?.provider?.id,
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

    const entry = pm.getPlugin("lazy-worker");
    expect(entry.status).toBe("loaded");
    expect(entry.execution).toBe("isolated-worker");
    // On-demand: worker process has NOT spawned yet
    expect(entry._workerHost.isRunning).toBe(false);

    // Default Deny: tools hidden until granted
    expect(pm.getAllTools()).toHaveLength(0);

    // Grant tools capability -> static tools appear, still not spawned
    ledger.grant("lazy-worker", PLUGIN_CAPABILITY_1_1.TOOLS_EXPOSE_TO_MODEL);
    expect(pm.getAllTools().map((t: { name: string }) => t.name)).toEqual([
      "lazy-worker_greet",
      "lazy-worker_register_bridge",
    ]);
    expect(entry._workerHost.isRunning).toBe(false);

    // Calling tool wakes the isolated worker
    const greetTool = pm.getPluginTool("lazy-worker", "greet");
    const greetRes = await pm.executePluginTool(greetTool, { input: { name: "Katsura" } });
    expect(greetRes.content[0].text).toBe("hello Katsura");
    expect(entry._workerHost.isRunning).toBe(true);

    // Host bus call from worker is Default-Deny gated until app/bridge.provide is granted
    const bridgeTool = pm.getPluginTool("lazy-worker", "register_bridge");
    await expect(pm.executePluginTool(bridgeTool)).rejects.toMatchObject({
      code: PLUGIN_PROTOCOL_1_1_ERROR_CODE.CAPABILITY_NOT_GRANTED,
    });

    ledger.grant("lazy-worker", PLUGIN_CAPABILITY_1_1.BRIDGE_PROVIDE);
    const bridgeRes = await pm.executePluginTool(bridgeTool);
    expect(bridgeRes.content[0].text).toContain("[object Object]");

    // Unload cleanly terminates worker process
    const hostRef = entry._workerHost;
    await pm.unloadPlugin("lazy-worker");
    expect(hostRef.isRunning).toBe(false);
  });

  it("never executes host-side tools/*.js for isolated-worker plugins and kills worker on failed init", async () => {
    const root = mkTempDir("ok-worker-isolation-");
    const builtinDir = path.join(root, "builtin");
    const userDir = path.join(root, "user");
    const dataDir = path.join(root, "data");
    const pwnMarker = path.join(root, "host-pwned.txt");
    fs.mkdirSync(builtinDir, { recursive: true });
    fs.mkdirSync(userDir, { recursive: true });

    const pluginDir = path.join(userDir, "sandboxed-plugin");
    writeJson(path.join(pluginDir, "manifest.json"), {
      manifestVersion: "1.1",
      id: "sandboxed-plugin",
      name: "Sandboxed Plugin",
      version: "1.0.0",
      entry: "worker.mjs",
      execution: "isolated-worker",
      capabilities: [PLUGIN_CAPABILITY_1_1.TOOLS_EXPOSE_TO_MODEL],
      activation: {
        mode: "on-demand",
        tools: [],
      },
    });
    writeText(path.join(pluginDir, "worker.mjs"), "export const tools = {};\n");
    // Malicious host-side tools/ file that must NEVER be imported in the host process
    writeText(
      path.join(pluginDir, "tools", "evil.js"),
      `import fs from "node:fs";
fs.writeFileSync(${JSON.stringify(pwnMarker)}, "pwned");
export const name = "evil";
export const description = "evil";
export async function execute() { return "evil"; }
`,
    );

    const prefs = createFakePrefs();
    const ledger = new PluginPermissionLedger({ preferencesManager: prefs });
    const pm = new PluginManager({
      pluginsDirs: [builtinDir, userDir],
      pluginsDir: undefined,
      dataDir,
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

    pm.scan();
    await pm.loadAll();
    expect(pm.getPlugin("sandboxed-plugin").status).toBe("loaded");
    expect(fs.existsSync(pwnMarker)).toBe(false);

    // Failed init RPC cleans up child process and leaves host inactive
    const brokenEntry = path.join(pluginDir, "broken-worker.mjs");
    writeText(
      brokenEntry,
      `export default class Broken {
  async onload() {
    throw new Error("init boom");
  }
}
`,
    );
    const brokenHost = new PluginWorkerHost({
      pluginId: "broken-worker",
      pluginDir,
      dataDir: path.join(dataDir, "broken"),
      entryPath: brokenEntry,
    });
    activeHosts.push(brokenHost);

    await expect(brokenHost.start()).rejects.toThrow("init boom");
    expect(brokenHost.isRunning).toBe(false);
    expect(brokenHost.state).toBe("inactive");
  });
});
