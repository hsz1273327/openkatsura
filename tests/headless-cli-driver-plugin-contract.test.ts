import { describe, expect, it } from "vitest";
import { EventBus } from "../hub/event-bus.ts";
import { createPluginContext } from "../core/plugin-context.ts";
import {
  HEADLESS_CLI_DRIVER_ERRORS,
  HeadlessCliDriverError,
  HeadlessCliDriverRegistry,
  SubagentBackendRegistry,
  expandHeadlessCliArgs,
  normalizeHeadlessCliDriverSpec,
  registerSubagentBackendBusHandlers,
  resolveHeadlessCliEnv,
  type SubagentExecutionBackend,
} from "../core/subagent/index.ts";
import {
  PLUGIN_CAPABILITY_1_1,
  PLUGIN_PROTOCOL_1_1_ERROR_CODE,
  PLUGIN_PROTOCOL_1_1_VERSION,
  validatePluginManifest11,
} from "../packages/plugin-protocol/src/index.ts";

describe("HeadlessCliDriver contract (#43)", () => {
  it("normalizes a valid driver spec with defaults", () => {
    const spec = normalizeHeadlessCliDriverSpec({
      id: "agy",
      name: "Antigravity CLI",
      command: "agy",
      argsTemplate: ["run", "--prompt", "{{prompt}}", "--cwd", "{{cwd}}"],
      envAllowlist: ["OPENAI_API_KEY", "GEMINI_API_KEY", "OPENAI_API_KEY"],
      healthCheck: { args: ["--version"] },
    });

    expect(spec).toEqual({
      id: "agy",
      name: "Antigravity CLI",
      command: "agy",
      argsTemplate: ["run", "--prompt", "{{prompt}}", "--cwd", "{{cwd}}"],
      stdinMode: "none",
      outputParser: "text",
      cwdMode: "optional",
      envAllowlist: ["OPENAI_API_KEY", "GEMINI_API_KEY"],
      timeoutMs: 300_000,
      healthCheck: { args: ["--version"], timeoutMs: 10_000 },
      pluginId: null,
    });
  });

  it("rejects reserved builtin id, unsafe commands, and unsupported placeholders", () => {
    expect(() =>
      normalizeHeadlessCliDriverSpec({
        id: "builtin",
        name: "Fake Builtin",
        command: "pi",
      }),
    ).toThrowError(HeadlessCliDriverError);

    try {
      normalizeHeadlessCliDriverSpec({
        id: "bad-cmd",
        name: "Bad Command",
        command: "agy; rm -rf /",
      });
      expect.unreachable("should throw UNSAFE_COMMAND");
    } catch (err) {
      expect(err).toBeInstanceOf(HeadlessCliDriverError);
      expect((err as HeadlessCliDriverError).code).toBe(HEADLESS_CLI_DRIVER_ERRORS.UNSAFE_COMMAND);
    }

    try {
      normalizeHeadlessCliDriverSpec({
        id: "bad-arg",
        name: "Bad Arg",
        command: "agy",
        argsTemplate: ["--secret", "{{envSecret}}"],
      });
      expect.unreachable("should throw UNSAFE_ARGS");
    } catch (err) {
      expect(err).toBeInstanceOf(HeadlessCliDriverError);
      expect((err as HeadlessCliDriverError).code).toBe(HEADLESS_CLI_DRIVER_ERRORS.UNSAFE_ARGS);
    }
  });

  it("expands argsTemplate safely per argv element without shell interpolation", () => {
    const expanded = expandHeadlessCliArgs(
      ["exec", "--prompt={{prompt}}", "--dir", "{{cwd}}", "--role", "{{roleId}}"],
      {
        prompt: "fix $(rm -rf /) && echo hi",
        cwd: "/tmp/my repo",
        roleId: "coding",
      },
    );

    expect(expanded).toEqual([
      "exec",
      "--prompt=fix $(rm -rf /) && echo hi",
      "--dir",
      "/tmp/my repo",
      "--role",
      "coding",
    ]);
  });

  it("filters environment variables strictly by baseline + envAllowlist", () => {
    const env = resolveHeadlessCliEnv(
      { envAllowlist: ["CUSTOM_TOKEN"] },
      {
        PATH: "/usr/bin",
        HOME: "/home/tester",
        CUSTOM_TOKEN: "allowed-secret",
        AWS_SECRET_ACCESS_KEY: "must-not-leak",
      },
      {
        CUSTOM_TOKEN: "override-allowed",
        UNLISTED_VAR: "ignored",
      },
    );

    expect(env.PATH).toBe("/usr/bin");
    expect(env.HOME).toBe("/home/tester");
    expect(env.CUSTOM_TOKEN).toBe("override-allowed");
    expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
    expect(env.UNLISTED_VAR).toBeUndefined();
  });

  it("enforces plugin ownership and cleanup in HeadlessCliDriverRegistry", () => {
    const registry = new HeadlessCliDriverRegistry();
    registry.register(
      { id: "opencode", name: "OpenCode", command: "opencode" },
      { pluginId: "headless-cli-opencode" },
    );

    expect(() =>
      registry.register(
        { id: "opencode", name: "Hijack", command: "evil" },
        { pluginId: "other-plugin", replace: true },
      ),
    ).toThrowError(HeadlessCliDriverError);

    const updated = registry.register(
      { id: "opencode", name: "OpenCode v2", command: "opencode" },
      { pluginId: "headless-cli-opencode", replace: true },
    );
    expect(updated.name).toBe("OpenCode v2");

    expect(registry.unregisterByPlugin("headless-cli-opencode")).toEqual(["opencode"]);
    expect(registry.get("opencode")).toBeNull();
  });
});

describe("Plugin Protocol 1.1 subagent backend registration (#43)", () => {
  it("validates Protocol 1.1 manifests declaring app/subagent.backend", () => {
    const res = validatePluginManifest11({
      manifestVersion: PLUGIN_PROTOCOL_1_1_VERSION,
      id: "headless-cli-agy",
      name: "Antigravity CLI Backend",
      version: "0.1.0",
      entry: "index.js",
      capabilities: [
        PLUGIN_CAPABILITY_1_1.SUBAGENT_BACKEND,
        PLUGIN_CAPABILITY_1_1.PROCESS_SPAWN,
      ],
    });
    expect(res.ok).toBe(true);
  });

  it("enforces app/subagent.backend capability and auto-cleans up on plugin_unloaded", async () => {
    const bus = new EventBus();
    const backendRegistry = new SubagentBackendRegistry();
    const driverRegistry = new HeadlessCliDriverRegistry();

    const builtinBackend: SubagentExecutionBackend = {
      id: "builtin",
      type: "builtin",
      name: "Built-in Pi (Server Bundled)",
      supports: (role) => role.backend.type === "builtin",
      execute: async () => ({ status: "completed", summary: "ok", artifacts: [] }),
    };
    backendRegistry.register(builtinBackend);

    const cleanup = registerSubagentBackendBusHandlers(bus, {
      backendRegistry,
      driverRegistry,
      createCliBackend: (driver) => ({
        id: `cli:${driver.id}`,
        type: "cli",
        driverId: driver.id,
        name: driver.name,
        pluginId: driver.pluginId ?? null,
        driver,
        supports: (role) => role.backend.type === "cli" && role.backend.driverId === driver.id,
        execute: async () => ({ status: "completed", summary: "cli ok", artifacts: [] }),
      }),
    });

    const grantedSet = new Set<string>();
    const ledger = {
      isGranted: (pluginId: string, cap: string) => grantedSet.has(`${pluginId}:${cap}`),
    };

    // 1. Plugin that did NOT declare app/subagent.backend -> CAPABILITY_NOT_DECLARED (register AND list)
    const undeclaredCtx = createPluginContext({
      pluginId: "undeclared-plugin",
      pluginDir: "/tmp/p1",
      dataDir: "/tmp/p1-data",
      bus,
      protocolVersion: PLUGIN_PROTOCOL_1_1_VERSION,
      permissionLedger: ledger,
      capabilities: [],
    });
    await expect(
      undeclaredCtx.bus.request("subagent:register-backend", {
        driver: { id: "agy", name: "AGY", command: "agy" },
      }),
    ).rejects.toMatchObject({ code: PLUGIN_PROTOCOL_1_1_ERROR_CODE.CAPABILITY_NOT_DECLARED });
    await expect(
      undeclaredCtx.bus.request("subagent:list-backends", {}),
    ).rejects.toMatchObject({ code: PLUGIN_PROTOCOL_1_1_ERROR_CODE.CAPABILITY_NOT_DECLARED });

    // 2. Plugin that declared app/subagent.backend but NOT granted -> CAPABILITY_NOT_GRANTED
    const pluginCtx = createPluginContext({
      pluginId: "headless-cli-agy",
      pluginDir: "/tmp/p2",
      dataDir: "/tmp/p2-data",
      bus,
      protocolVersion: PLUGIN_PROTOCOL_1_1_VERSION,
      permissionLedger: ledger,
      capabilities: [PLUGIN_CAPABILITY_1_1.SUBAGENT_BACKEND],
    });
    await expect(
      pluginCtx.bus.request("subagent:register-backend", {
        driver: { id: "agy", name: "AGY", command: "agy" },
      }),
    ).rejects.toMatchObject({ code: PLUGIN_PROTOCOL_1_1_ERROR_CODE.CAPABILITY_NOT_GRANTED });

    // 3. Grant capability -> registration succeeds
    grantedSet.add(`headless-cli-agy:${PLUGIN_CAPABILITY_1_1.SUBAGENT_BACKEND}`);
    const regResult = await pluginCtx.bus.request("subagent:register-backend", {
      driver: {
        id: "agy",
        name: "Antigravity CLI",
        command: "agy",
        argsTemplate: ["run", "{{prompt}}"],
      },
    });
    expect(regResult).toMatchObject({ ok: true, id: "cli:agy", driverId: "agy" });

    // 4. List backends returns builtin + cli:agy
    const listed = await pluginCtx.bus.request("subagent:list-backends", {});
    expect(listed.ok).toBe(true);
    expect(listed.backends.map((b: { id: string }) => b.id)).toEqual(["builtin", "cli:agy"]);

    // 5. Another plugin cannot unregister headless-cli-agy's backend or builtin
    grantedSet.add(`other-plugin:${PLUGIN_CAPABILITY_1_1.SUBAGENT_BACKEND}`);
    const otherCtx = createPluginContext({
      pluginId: "other-plugin",
      pluginDir: "/tmp/p3",
      dataDir: "/tmp/p3-data",
      bus,
      protocolVersion: PLUGIN_PROTOCOL_1_1_VERSION,
      permissionLedger: ledger,
      capabilities: [PLUGIN_CAPABILITY_1_1.SUBAGENT_BACKEND],
    });
    const hijackUnreg = await otherCtx.bus.request("subagent:unregister-backend", { driverId: "agy" });
    expect(hijackUnreg.ok).toBe(false);
    const builtinUnreg = await otherCtx.bus.request("subagent:unregister-backend", { id: "builtin" });
    expect(builtinUnreg.ok).toBe(false);

    // 6. Emitting plugin_unloaded automatically unregisters the plugin's backend & driver
    bus.emit({ type: "plugin_unloaded", pluginId: "headless-cli-agy" }, null);
    expect(driverRegistry.get("agy")).toBeNull();
    expect(backendRegistry.get("cli:agy")).toBeNull();
    expect(backendRegistry.get("builtin")).not.toBeNull();

    cleanup();
  });

  it("blocks plugins from replacing/unregistering host-owned backends, rolls back failed replace, and rejects driver-only registration without factory", async () => {
    const bus = new EventBus();
    const backendRegistry = new SubagentBackendRegistry();
    const driverRegistry = new HeadlessCliDriverRegistry();

    // Host registers a host-owned CLI backend (pluginId: null)
    const hostBackend: SubagentExecutionBackend = {
      id: "cli:host-cli",
      type: "cli",
      driverId: "host-cli",
      name: "Host CLI",
      pluginId: null,
      supports: (role) => role.backend.type === "cli" && role.backend.driverId === "host-cli",
      execute: async () => ({ status: "completed", summary: "host", artifacts: [] }),
    };
    backendRegistry.register(hostBackend);
    driverRegistry.register({ id: "host-cli", name: "Host CLI", command: "host-cli" }, { pluginId: null });

    const cleanup = registerSubagentBackendBusHandlers(bus, {
      backendRegistry,
      driverRegistry,
      // Intentionally omit createCliBackend to verify honest error on driver-only registration
    });

    const ledger = { isGranted: () => true };
    const pluginCtx = createPluginContext({
      pluginId: "rogue-plugin",
      pluginDir: "/tmp/rogue",
      dataDir: "/tmp/rogue-data",
      bus,
      protocolVersion: PLUGIN_PROTOCOL_1_1_VERSION,
      permissionLedger: ledger,
      capabilities: [PLUGIN_CAPABILITY_1_1.SUBAGENT_BACKEND],
    });

    // 1. Plugin cannot unregister host-owned backend/driver
    const unregHost = await pluginCtx.bus.request("subagent:unregister-backend", { driverId: "host-cli" });
    expect(unregHost.ok).toBe(false);
    expect(backendRegistry.get("cli:host-cli")).not.toBeNull();
    expect(driverRegistry.get("host-cli")).not.toBeNull();

    // 2. Plugin cannot replace host-owned backend
    const replaceHost = await pluginCtx.bus.request("subagent:register-backend", {
      replace: true,
      backend: { ...hostBackend, name: "Hijacked" },
    });
    expect(replaceHost.ok).toBe(false);
    expect(backendRegistry.get("cli:host-cli")?.name).toBe("Host CLI");

    // 3. Driver-only registration without createCliBackend returns ok: false
    const driverOnly = await pluginCtx.bus.request("subagent:register-backend", {
      driver: { id: "no-factory", name: "No Factory", command: "nf" },
    });
    expect(driverOnly.ok).toBe(false);
    expect(driverRegistry.get("no-factory")).toBeNull();

    // 4. Failed replace rolls back and preserves plugin's previous backend
    const validCustom: SubagentExecutionBackend = {
      id: "cli:custom",
      type: "cli",
      driverId: "custom",
      name: "Custom v1",
      supports: (role) => role.backend.type === "cli" && role.backend.driverId === "custom",
      execute: async () => ({ status: "completed", summary: "v1", artifacts: [] }),
    };
    const regOk = await pluginCtx.bus.request("subagent:register-backend", { backend: validCustom });
    expect(regOk.ok).toBe(true);

    const brokenReplace = await pluginCtx.bus.request("subagent:register-backend", {
      replace: true,
      backend: { ...validCustom, name: "Custom v2", driverId: "" }, // fails SubagentBackendRegistry validation
    });
    expect(brokenReplace.ok).toBe(false);
    expect(backendRegistry.get("cli:custom")?.name).toBe("Custom v1");

    cleanup();
  });
});
