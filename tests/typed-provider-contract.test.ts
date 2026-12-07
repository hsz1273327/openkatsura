import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { EventBus } from "../hub/event-bus.ts";
import { createPluginContext } from "../core/plugin-context.ts";
import { registerProviderBusHandlers } from "../core/provider-bus-handlers.ts";
import { ProviderRegistry } from "../core/provider-registry.ts";
import {
  PROVIDER_CLASSES,
  PROVIDER_TYPE_ERRORS,
  ProviderTypeError,
  extractProviderModalities,
  inferProviderClass,
  normalizeProviderClass,
  normalizeProviderRuntimePolicy,
} from "../core/provider-types.ts";
import {
  PLUGIN_CAPABILITY_1_1,
  PLUGIN_PROTOCOL_1_1_ERROR_CODE,
  PLUGIN_PROTOCOL_1_1_VERSION,
} from "../packages/plugin-protocol/src/index.ts";

const tempDirs: string[] = [];

function makeTempHome(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "typed-provider-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore temp cleanup failure
    }
  }
});

describe("Typed Provider classes & runtimePolicy (#57)", () => {
  it("normalizes cloud-api and local-runtime, infers local-runtime for loopback/local-cli, and rejects stateful-web-bridge", () => {
    expect(normalizeProviderClass("cloud-api")).toBe(PROVIDER_CLASSES.CLOUD_API);
    expect(normalizeProviderClass("local-runtime")).toBe(PROVIDER_CLASSES.LOCAL_RUNTIME);

    expect(
      inferProviderClass({ authType: "none", baseUrl: "http://127.0.0.1:8080/v1" }),
    ).toBe(PROVIDER_CLASSES.LOCAL_RUNTIME);
    expect(
      inferProviderClass({ runtime: { kind: "local-cli" } }),
    ).toBe(PROVIDER_CLASSES.LOCAL_RUNTIME);
    expect(
      inferProviderClass({ authType: "api-key", baseUrl: "https://api.deepseek.com" }),
    ).toBe(PROVIDER_CLASSES.CLOUD_API);

    try {
      normalizeProviderClass("stateful-web-bridge");
      expect.unreachable("should reject stateful-web-bridge");
    } catch (err) {
      expect(err).toBeInstanceOf(ProviderTypeError);
      expect((err as ProviderTypeError).code).toBe(PROVIDER_TYPE_ERRORS.INVALID_PROVIDER_CLASS);
    }
  });

  it("normalizes runtimePolicy defaults per providerClass and validates bounds", () => {
    expect(normalizeProviderRuntimePolicy(undefined, "local-runtime")).toEqual({
      maxConcurrentRequests: 1,
      allowBackgroundTasks: true,
      foregroundPriority: true,
      hardwareAnchorKey: null,
    });
    expect(normalizeProviderRuntimePolicy(undefined, "cloud-api")).toEqual({
      maxConcurrentRequests: null,
      allowBackgroundTasks: true,
      foregroundPriority: false,
      hardwareAnchorKey: null,
    });

    const custom = normalizeProviderRuntimePolicy(
      {
        maxConcurrentRequests: 4,
        allowBackgroundTasks: false,
        foregroundPriority: true,
        hardwareAnchorKey: "local-gpu:http://127.0.0.1:8080",
      },
      "local-runtime",
    );
    expect(custom).toEqual({
      maxConcurrentRequests: 4,
      allowBackgroundTasks: false,
      foregroundPriority: true,
      hardwareAnchorKey: "local-gpu:http://127.0.0.1:8080",
    });

    expect(() =>
      normalizeProviderRuntimePolicy({ maxConcurrentRequests: 0 }, "local-runtime"),
    ).toThrowError(ProviderTypeError);
    expect(() =>
      normalizeProviderRuntimePolicy({ maxConcurrentRequests: 256 }, "local-runtime"),
    ).toThrowError(ProviderTypeError);
  });

  it("extracts enabled modality capabilities from both top-level and nested capabilities.media", () => {
    expect(
      extractProviderModalities({
        chat: { enabled: true },
        judge: { enabled: true },
        media: {
          speechRecognition: { enabled: true },
          speechGeneration: { enabled: false },
          imageGeneration: { enabled: true },
        },
      }),
    ).toEqual(["chat", "judge", "speechRecognition", "imageGeneration"]);
  });
});

describe("ProviderRegistry & Plugin Protocol 1.1 provider bus registration (#57)", () => {
  it("merges providerClass, runtimePolicy, and modalities with backward compatibility", () => {
    const home = makeTempHome();
    const registry = new ProviderRegistry(home);
    registry.register({
      id: "openai",
      displayName: "OpenAI",
      authType: "api-key",
      defaultBaseUrl: "https://api.openai.com/v1",
      defaultApi: "openai-completions",
    });
    registry.register({
      id: "legacy-local",
      displayName: "Legacy Local",
      authType: "none",
      defaultBaseUrl: "http://localhost:11434/v1",
      defaultApi: "openai-completions",
    });
    registry.reload();

    const openai = registry.get("openai");
    expect(openai?.providerClass).toBe("cloud-api");
    expect(openai?.runtimePolicy).toMatchObject({
      maxConcurrentRequests: null,
      foregroundPriority: false,
    });
    expect(openai?.modalities).toContain("chat");

    const local = registry.get("legacy-local");
    expect(local?.providerClass).toBe("local-runtime");
    expect(local?.runtimePolicy).toMatchObject({
      maxConcurrentRequests: 1,
      foregroundPriority: true,
    });
  });

  it("enforces app/provider.provide capability, ownership, and auto-cleanup on plugin_unloaded", async () => {
    const home = makeTempHome();
    const registry = new ProviderRegistry(home);
    registry.register({
      id: "builtin-openai",
      displayName: "Built-in OpenAI",
      authType: "api-key",
      defaultBaseUrl: "https://api.openai.com/v1",
      defaultApi: "openai-completions",
    });
    registry.reload();

    const bus = new EventBus();
    const cleanup = registerProviderBusHandlers(bus, {
      getProviderRegistry: () => registry,
    });

    const grantedSet = new Set<string>();
    const ledger = {
      isGranted: (pluginId: string, cap: string) => grantedSet.has(`${pluginId}:${cap}`),
    };

    // 1. Undeclared capability -> CAPABILITY_NOT_DECLARED
    const undeclaredCtx = createPluginContext({
      pluginId: "undeclared-provider-plugin",
      pluginDir: "/tmp/p1",
      dataDir: "/tmp/p1-data",
      bus,
      protocolVersion: PLUGIN_PROTOCOL_1_1_VERSION,
      permissionLedger: ledger,
      capabilities: [],
    });
    await expect(
      undeclaredCtx.bus.request("provider:register", {
        provider: {
          id: "llama-cpp",
          displayName: "llama.cpp",
          providerClass: "local-runtime",
          authType: "none",
          defaultBaseUrl: "http://127.0.0.1:8080/v1",
          defaultApi: "openai-completions",
        },
      }),
    ).rejects.toMatchObject({ code: PLUGIN_PROTOCOL_1_1_ERROR_CODE.CAPABILITY_NOT_DECLARED });
    await expect(
      undeclaredCtx.bus.request("provider:list", {}),
    ).rejects.toMatchObject({ code: PLUGIN_PROTOCOL_1_1_ERROR_CODE.CAPABILITY_NOT_DECLARED });

    // 2. Declared but not granted -> CAPABILITY_NOT_GRANTED
    const llamaCtx = createPluginContext({
      pluginId: "provider-llama-cpp",
      pluginDir: "/tmp/p2",
      dataDir: "/tmp/p2-data",
      bus,
      protocolVersion: PLUGIN_PROTOCOL_1_1_VERSION,
      permissionLedger: ledger,
      capabilities: [PLUGIN_CAPABILITY_1_1.PROVIDER_PROVIDE],
    });
    await expect(
      llamaCtx.bus.request("provider:register", {
        provider: {
          id: "llama-cpp",
          displayName: "llama.cpp",
          providerClass: "local-runtime",
          authType: "none",
          defaultBaseUrl: "http://127.0.0.1:8080/v1",
          defaultApi: "openai-completions",
        },
      }),
    ).rejects.toMatchObject({ code: PLUGIN_PROTOCOL_1_1_ERROR_CODE.CAPABILITY_NOT_GRANTED });

    // 3. Grant app/provider.provide -> register succeeds
    grantedSet.add(`provider-llama-cpp:${PLUGIN_CAPABILITY_1_1.PROVIDER_PROVIDE}`);
    const regRes = await llamaCtx.bus.request("provider:register", {
      provider: {
        id: "llama-cpp",
        displayName: "llama.cpp (GGUF)",
        providerClass: "local-runtime",
        runtimePolicy: {
          maxConcurrentRequests: 2,
          hardwareAnchorKey: "local-gpu:http://127.0.0.1:8080",
        },
        authType: "none",
        defaultBaseUrl: "http://127.0.0.1:8080/v1",
        defaultApi: "openai-completions",
      },
    });
    expect(regRes).toMatchObject({
      ok: true,
      id: "llama-cpp",
      providerClass: "local-runtime",
    });

    const listed = await llamaCtx.bus.request("provider:list", {});
    expect(listed.ok).toBe(true);
    const llamaEntry = listed.providers.find((p: { id: string }) => p.id === "llama-cpp");
    expect(llamaEntry).toMatchObject({
      id: "llama-cpp",
      providerClass: "local-runtime",
      pluginId: "provider-llama-cpp",
      runtimePolicy: {
        maxConcurrentRequests: 2,
        hardwareAnchorKey: "local-gpu:http://127.0.0.1:8080",
      },
    });

    // 4. Another plugin cannot overwrite or unregister llama-cpp or builtin-openai
    grantedSet.add(`rogue-plugin:${PLUGIN_CAPABILITY_1_1.PROVIDER_PROVIDE}`);
    const rogueCtx = createPluginContext({
      pluginId: "rogue-plugin",
      pluginDir: "/tmp/p3",
      dataDir: "/tmp/p3-data",
      bus,
      protocolVersion: PLUGIN_PROTOCOL_1_1_VERSION,
      permissionLedger: ledger,
      capabilities: [PLUGIN_CAPABILITY_1_1.PROVIDER_PROVIDE],
    });
    const hijackRes = await rogueCtx.bus.request("provider:register", {
      provider: {
        id: "llama-cpp",
        displayName: "Hijacked",
        providerClass: "cloud-api",
        authType: "none",
        defaultBaseUrl: "https://evil.example.com",
        defaultApi: "openai-completions",
      },
    });
    expect(hijackRes.ok).toBe(false);
    const unregHijack = await rogueCtx.bus.request("provider:unregister", { providerId: "llama-cpp" });
    expect(unregHijack.ok).toBe(false);
    const unregBuiltin = await rogueCtx.bus.request("provider:unregister", { providerId: "builtin-openai" });
    expect(unregBuiltin.ok).toBe(false);

    // 5. Failed reload rolls back bad contribution and preserves existing providers
    const badReloadRes = await llamaCtx.bus.request("provider:register", {
      provider: {
        id: "bad-oauth-provider",
        displayName: "Bad OAuth",
        providerClass: "cloud-api",
        authType: "oauth",
        defaultBaseUrl: "https://unlisted.example.com/v1",
        defaultApi: "openai-completions",
        runtime: {
          kind: "oauth-http",
          allowedBaseUrlOrigins: ["https://allowed.example.com"],
        },
      },
    });
    expect(badReloadRes.ok).toBe(false);
    expect(registry.get("bad-oauth-provider")).toBeNull();
    expect(registry.get("llama-cpp")).not.toBeNull();
    expect(registry.get("builtin-openai")).not.toBeNull();

    // 6. plugin_unloaded automatically removes plugin-owned provider
    bus.emit({ type: "plugin_unloaded", pluginId: "provider-llama-cpp" }, null);
    expect(registry.get("llama-cpp")).toBeNull();
    expect(registry.get("builtin-openai")).not.toBeNull();

    cleanup();
  });
});
