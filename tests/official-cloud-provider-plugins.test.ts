import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { EventBus } from "../hub/event-bus.ts";
import { createPluginContext } from "../core/plugin-context.ts";
import { registerProviderBusHandlers } from "../core/provider-bus-handlers.ts";
import { ProviderRegistry } from "../core/provider-registry.ts";
import {
  PLUGIN_CAPABILITY_1_1,
  PLUGIN_PROTOCOL_1_1_VERSION,
  validatePluginManifest11,
} from "../packages/plugin-protocol/src/index.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const EXAMPLES_DIR = path.join(REPO_ROOT, "examples", "plugins");

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup errors
    }
  }
});

describe("Official curated cloud-api provider plugins (#60)", () => {
  const officialCloudPlugins = [
    { dir: "provider-deepseek", expectedId: "deepseek-plugin", expectedUrl: "https://api.deepseek.com" },
    { dir: "provider-qwen-token-plan-cn", expectedId: "qwen-token-plan-cn", expectedUrl: "https://coding.dashscope.aliyuncs.com/v1" },
  ];

  it("validates Protocol 1.1 manifests for provider-deepseek and provider-qwen-token-plan-cn", () => {
    for (const item of officialCloudPlugins) {
      const raw = JSON.parse(
        fs.readFileSync(path.join(EXAMPLES_DIR, item.dir, "manifest.json"), "utf8"),
      ) as Record<string, unknown>;
      const res = validatePluginManifest11(raw);
      expect(res.ok, `${item.dir}: ${JSON.stringify(res.errors)}`).toBe(true);
    }
  });

  it("loads and unloads both official cloud-api plugins via EventBus into ProviderRegistry", async () => {
    const home = makeTempDir("official-cloud-home-");
    const registry = new ProviderRegistry(home);
    const bus = new EventBus();
    const cleanup = registerProviderBusHandlers(bus, {
      getProviderRegistry: () => registry,
    });

    for (const item of officialCloudPlugins) {
      const pluginDir = path.join(EXAMPLES_DIR, item.dir);
      const ctx = createPluginContext({
        pluginId: item.dir,
        pluginDir,
        dataDir: makeTempDir(`${item.dir}-data-`),
        bus,
        protocolVersion: PLUGIN_PROTOCOL_1_1_VERSION,
        permissionLedger: { isGranted: () => true },
        capabilities: [PLUGIN_CAPABILITY_1_1.PROVIDER_PROVIDE],
      });

      const mod = await import(pathToFileURL(path.join(pluginDir, "index.js")).href);
      await mod.default.onload(ctx);

      const entry = registry.get(item.expectedId);
      expect(entry).not.toBeNull();
      expect(entry?.providerClass).toBe("cloud-api");
      expect(entry?.baseUrl).toBe(item.expectedUrl);
      expect(entry?.modalities).toEqual(expect.arrayContaining(["chat", "judge"]));

      await mod.default.onunload(ctx);
      expect(registry.get(item.expectedId)).toBeNull();
    }

    cleanup();
  });
});
