import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import {
  PLUGIN_CAPABILITY_1_1,
  PLUGIN_CAPABILITY_1_1_CATALOG,
  PLUGIN_CAPABILITY_1_1_LIST,
  PLUGIN_PROTOCOL_1_1_ERROR_CODE,
  PLUGIN_PROTOCOL_1_1_VERSION,
  isPluginManifest11,
  mapV1CapabilityTo11,
  validatePluginManifest11,
} from "../packages/plugin-protocol/src/index.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const SCHEMA_PATH = path.join(REPO_ROOT, "schemas", "plugin-manifest-1.1.schema.json");
const CLI_SCRIPT = path.join(REPO_ROOT, "scripts", "validate-plugin-manifest.mjs");

const tempDirs: string[] = [];

function makeTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "katsura-proto-1-1-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Plugin Protocol 1.1 schema & capability parity", () => {
  it("keeps JSON Schema capability enum 100% in sync with PLUGIN_CAPABILITY_1_1_LIST", () => {
    const schema = JSON.parse(fs.readFileSync(SCHEMA_PATH, "utf-8"));
    expect(schema.$schema).toBe("https://json-schema.org/draft/2020-12/schema");
    expect(schema.properties.manifestVersion.const).toBe(PLUGIN_PROTOCOL_1_1_VERSION);
    expect(schema.$defs.capability.enum).toEqual([...PLUGIN_CAPABILITY_1_1_LIST]);
    expect(new Set(PLUGIN_CAPABILITY_1_1_LIST).size).toBe(PLUGIN_CAPABILITY_1_1_CATALOG.length);
  });

  it("maps every legacy v1 capability, bus permission, and UI host capability to a 1.1 capability", () => {
    const v1Inventory = [
      // ResourceIO
      "resource.read",
      "resource.search",
      "resource.materialize",
      "resource.write",
      "resource.watch",
      // Network
      "network.fetch",
      // Session & Agent bus
      "session.read",
      "session.write",
      "agent.read",
      "agent.write",
      // Model, media, usage, providers
      "model.sample",
      "media.generate",
      "usage.read",
      "provider.read",
      "providers.manage",
      "provider.credentials.read",
      // Tasks
      "task.read",
      "task.write",
      "task.control",
      // Runtime / extension points
      "tools",
      "registerTool",
      "commands.slash",
      "routes",
      "bus.handle",
      "extensions",
      "bridge:register-provider",
      // UI host capabilities
      "external.open",
      "clipboard.writeText",
      "resource.open",
      "resource.pick",
      "resource.requestAccess",
      "sessionFile.open",
    ];
    for (const v1Cap of v1Inventory) {
      const mapped = mapV1CapabilityTo11(v1Cap);
      expect(mapped, `v1 capability "${v1Cap}" must map to a 1.1 capability`).not.toBeNull();
    }
    expect(mapV1CapabilityTo11("bridge:register-provider")).toBe(PLUGIN_CAPABILITY_1_1.BRIDGE_PROVIDE);
    expect(mapV1CapabilityTo11("provider.credentials.read")).toBe(PLUGIN_CAPABILITY_1_1.PROVIDER_CREDENTIALS_READ);
    expect(mapV1CapabilityTo11("app/process.spawn")).toBe(PLUGIN_CAPABILITY_1_1.PROCESS_SPAWN);
    expect(mapV1CapabilityTo11("unknown.cap")).toBeNull();
  });
});

describe("validatePluginManifest11", () => {
  it("accepts a minimal zero-capability 1.1 manifest", () => {
    const manifest = {
      manifestVersion: "1.1",
      id: "hello-skills",
      name: "Hello Skills",
      version: "1.0.0",
      capabilities: [],
    };
    expect(isPluginManifest11(manifest)).toBe(true);
    const res = validatePluginManifest11(manifest);
    expect(res.ok).toBe(true);
    expect(res.errors).toEqual([]);
    expect(res.warnings).toEqual([]);
  });

  it("accepts a Bridge QQ 1.1 manifest with network allowedHosts", () => {
    const manifest = {
      manifestVersion: "1.1",
      id: "bridge-qq",
      name: "QQ Bot Bridge",
      version: "1.1.0",
      description: "QQ Open Platform v2 Workstation provider",
      entry: "index.js",
      execution: "in-process",
      activation: { mode: "on-startup" },
      capabilities: ["app/bridge.provide", "app/network.fetch"],
      network: {
        allowedHosts: ["bots.qq.com", "api.sgroup.qq.com"],
        methods: ["GET", "POST"],
        timeoutMs: 15000,
      },
    };
    const res = validatePluginManifest11(manifest);
    expect(res.ok).toBe(true);
    expect(res.errors).toEqual([]);
  });

  it("accepts an isolated-worker on-demand plugin with static tools and UI surfaces", () => {
    const manifest = {
      manifestVersion: "1.1",
      id: "code-lsp",
      name: "Local LSP",
      version: "0.2.0-beta.1",
      minAppVersion: "1.0.0",
      entry: "dist/index.js",
      icon: "assets/icon.svg",
      execution: "isolated-worker",
      activation: {
        mode: "on-demand",
        idleTimeoutMs: 1800000,
        tools: [
          {
            name: "lsp_query",
            description: "Query definitions from local language server.",
            sessionPermission: { readOnly: true },
            parameters: { type: "object", properties: { file: { type: "string" } } },
          },
        ],
      },
      capabilities: [
        "app/tools.expose-to-model",
        "app/resources.read",
        "app/process.spawn",
        "app/routes.register",
        "app/ui.clipboard-write",
      ],
      contributes: {
        page: { title: { zh: "代码导航", en: "Code Nav" }, route: "/lsp" },
        settings: { title: "LSP", ui: { route: "/settings.html" } },
        ui: {
          inputStatus: [
            { id: "lsp-status", title: "LSP", tooltip: "Language Server", toolName: "lsp_query" },
          ],
        },
      },
    };
    const res = validatePluginManifest11(manifest);
    expect(res.ok).toBe(true);
    expect(res.warnings).toEqual([]);
  });

  it("rejects wrong manifestVersion and forbidden legacy trust field", () => {
    const res = validatePluginManifest11({
      manifestVersion: 1,
      id: "legacy-plugin",
      name: "Legacy",
      version: "1.0.0",
      trust: "full-access",
      capabilities: [],
    });
    expect(res.ok).toBe(false);
    const codes = res.errors.map((e) => e.code);
    expect(codes).toContain(PLUGIN_PROTOCOL_1_1_ERROR_CODE.MANIFEST_UNSUPPORTED_VERSION);
    expect(codes).toContain("LEGACY_FIELD_FORBIDDEN");
  });

  it("enforces semantic constraints across network, surfaces, activation, and execution", () => {
    const res = validatePluginManifest11({
      manifestVersion: "1.1",
      id: "Bad_ID",
      name: "",
      version: "not-semver",
      execution: "isolated-worker",
      capabilities: ["app/unknown.cap", "app/resources.read", "app/resources.read"],
      network: {
        allowedHosts: ["*", "https://example.com/path"],
      },
      activation: {
        mode: "on-startup",
        idleTimeoutMs: 60000,
        tools: [{ name: "t1", description: "desc", parameters: {} }],
      },
      contributes: {
        page: { title: "Dash", route: "no-leading-slash" },
      },
    });
    expect(res.ok).toBe(false);
    const codes = new Set(res.errors.map((e) => e.code));
    expect(codes.has("INVALID_PLUGIN_ID")).toBe(true);
    expect(codes.has("INVALID_NAME")).toBe(true);
    expect(codes.has("INVALID_SEMVER")).toBe(true);
    expect(codes.has("UNKNOWN_CAPABILITY")).toBe(true);
    expect(codes.has("DUPLICATE_CAPABILITY")).toBe(true);
    expect(codes.has("ISOLATED_WORKER_REQUIRES_ENTRY")).toBe(true);
    expect(codes.has("MISSING_REQUIRED_CAPABILITY")).toBe(true);
    expect(codes.has("INVALID_HOST_PATTERN")).toBe(true);
    expect(codes.has("IDLE_TIMEOUT_REQUIRES_ON_DEMAND")).toBe(true);
    expect(codes.has("INVALID_ROUTE")).toBe(true);
  });

  it("rejects path traversal in entry and warns when process.spawn is used in-process", () => {
    const badEntry = validatePluginManifest11({
      manifestVersion: "1.1",
      id: "escape-plugin",
      name: "Escape",
      version: "1.0.0",
      entry: "../outside.js",
      capabilities: [],
    });
    expect(badEntry.ok).toBe(false);
    expect(badEntry.errors.some((e) => e.code === "INVALID_ENTRY_PATH")).toBe(true);

    const warnRes = validatePluginManifest11({
      manifestVersion: "1.1",
      id: "inproc-spawn",
      name: "InProc Spawn",
      version: "1.0.0",
      capabilities: ["app/process.spawn"],
    });
    expect(warnRes.ok).toBe(true);
    expect(warnRes.warnings.some((w) => w.code === "PROCESS_SPAWN_IN_PROCESS_WARNING")).toBe(true);
  });
});

describe("validate-plugin-manifest CLI", () => {
  it("exits 0 for valid manifest directory and exits 1 for invalid manifest with --json", () => {
    const dir = makeTempDir();
    const manifestPath = path.join(dir, "manifest.json");
    fs.writeFileSync(manifestPath, JSON.stringify({
      manifestVersion: "1.1",
      id: "cli-test",
      name: "CLI Test",
      version: "1.0.0",
      capabilities: ["app/bridge.provide"],
    }, null, 2));

    const okOut = execFileSync(process.execPath, [CLI_SCRIPT, dir, "--json"], { encoding: "utf-8" });
    const okParsed = JSON.parse(okOut);
    expect(okParsed.ok).toBe(true);
    expect(okParsed.id).toBe("cli-test");

    fs.writeFileSync(manifestPath, JSON.stringify({
      manifestVersion: "1.1",
      id: "cli-test",
      name: "CLI Test",
      version: "1.0.0",
      capabilities: ["app/nonexistent"],
    }, null, 2));

    let failedStatus: number | null = null;
    let failedStdout = "";
    try {
      execFileSync(process.execPath, [CLI_SCRIPT, manifestPath, "--json"], { encoding: "utf-8" });
    } catch (err: unknown) {
      const execErr = err as { status?: number; stdout?: string | Buffer };
      failedStatus = execErr.status ?? null;
      failedStdout = String(execErr.stdout || "");
    }
    expect(failedStatus).toBe(1);
    const errParsed = JSON.parse(failedStdout);
    expect(errParsed.ok).toBe(false);
    expect(errParsed.errors[0].code).toBe("UNKNOWN_CAPABILITY");
  });

  it("rejects whitespace-padded and duplicate network.allowedHosts entries to stay parity with JSON Schema", () => {
    const res = validatePluginManifest11({
      manifestVersion: "1.1",
      id: "net-strict",
      name: "Strict Net",
      version: "1.0.0",
      capabilities: ["app/network.fetch"],
      network: {
        allowedHosts: [" api.example.com ", "api.example.com", "api.example.com"],
      },
    });
    expect(res.ok).toBe(false);
    expect(res.errors.some((e) => e.code === "INVALID_HOST_PATTERN" && e.path === "/network/allowedHosts/0")).toBe(true);
    expect(res.errors.some((e) => e.code === "DUPLICATE_HOST_PATTERN" && e.path === "/network/allowedHosts/2")).toBe(true);
  });
});
