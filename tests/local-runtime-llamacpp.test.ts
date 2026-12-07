import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { EventBus } from "../hub/event-bus.ts";
import {
  LOCAL_RUNTIME_QUEUE_ERRORS,
  LocalRuntimeQueueError,
  LocalRuntimeScheduler,
  resolveLocalRuntimeAnchorKey,
} from "../core/local-runtime-scheduler.ts";
import { createPluginContext } from "../core/plugin-context.ts";
import { registerProviderBusHandlers } from "../core/provider-bus-handlers.ts";
import { ProviderRegistry } from "../core/provider-registry.ts";
import {
  PLUGIN_CAPABILITY_1_1,
  PLUGIN_PROTOCOL_1_1_VERSION,
  validatePluginManifest11,
} from "../packages/plugin-protocol/src/index.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const LLAMA_PLUGIN_DIR = path.join(REPO_ROOT, "examples", "plugins", "provider-llama-cpp");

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

describe("LocalRuntimeScheduler (#58)", () => {
  it("resolves shared hardware anchor keys from explicit hardwareAnchorKey or baseUrl origin", () => {
    expect(
      resolveLocalRuntimeAnchorKey({
        id: "llama-cpp",
        baseUrl: "http://127.0.0.1:8080/v1",
        runtimePolicy: { hardwareAnchorKey: "local-gpu:rtx4090" },
      }),
    ).toBe("local-gpu:rtx4090");

    expect(
      resolveLocalRuntimeAnchorKey({
        id: "llama-cpp",
        baseUrl: "http://127.0.0.1:8080/v1",
      }),
    ).toBe("local-runtime:http://127.0.0.1:8080");

    expect(
      resolveLocalRuntimeAnchorKey({
        id: "whisper-local",
        baseUrl: "http://127.0.0.1:8080/audio/transcriptions",
      }),
    ).toBe("local-runtime:http://127.0.0.1:8080");
  });

  it("enforces slot caps and prioritizes foreground interactive turns ahead of background workloads", async () => {
    const scheduler = new LocalRuntimeScheduler();
    const anchorKey = "local-gpu:llama-cpp";
    const order: string[] = [];

    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const p1 = scheduler.schedule(
      { anchorKey, maxConcurrentRequests: 1, priority: "foreground", workload: "chat" },
      async () => {
        order.push("start:chat-1");
        await firstGate;
        order.push("end:chat-1");
      },
    );

    const pBg = scheduler.schedule(
      { anchorKey, maxConcurrentRequests: 1, priority: "background", workload: "judge" },
      async () => {
        order.push("start:bg-judge");
        order.push("end:bg-judge");
      },
    );

    const pFg = scheduler.schedule(
      { anchorKey, maxConcurrentRequests: 1, priority: "foreground", workload: "chat" },
      async () => {
        order.push("start:fg-chat-2");
        order.push("end:fg-chat-2");
      },
    );

    const snap = scheduler.getSnapshot();
    expect(snap.totalActive).toBe(1);
    expect(snap.totalQueued).toBe(2);
    expect(snap.anchors[anchorKey]).toMatchObject({
      activeCount: 1,
      foregroundQueued: 1,
      backgroundQueued: 1,
    });

    releaseFirst();
    await Promise.all([p1, pBg, pFg]);

    // Foreground turn MUST run before queued background judge task
    expect(order).toEqual([
      "start:chat-1",
      "end:chat-1",
      "start:fg-chat-2",
      "end:fg-chat-2",
      "start:bg-judge",
      "end:bg-judge",
    ]);
    expect(scheduler.getSnapshot().totalActive).toBe(0);
    expect(scheduler.getSnapshot().totalQueued).toBe(0);
  });

  it("supports abort, queueTimeoutMs, allowBackgroundTasks=false, and dynamic updateSlotLimit", async () => {
    const scheduler = new LocalRuntimeScheduler();
    const anchorKey = "local-gpu:shared";

    await expect(
      scheduler.schedule(
        { anchorKey, priority: "background", allowBackgroundTasks: false },
        async () => "never",
      ),
    ).rejects.toMatchObject({
      code: LOCAL_RUNTIME_QUEUE_ERRORS.BACKGROUND_DISABLED,
    });

    let releaseHolder!: () => void;
    const holderGate = new Promise<void>((resolve) => {
      releaseHolder = resolve;
    });
    const holder = scheduler.schedule({ anchorKey, maxConcurrentRequests: 1 }, async () => {
      await holderGate;
    });

    // 1. Abort while queued
    const controller = new AbortController();
    const abortedPromise = scheduler.schedule(
      { anchorKey, maxConcurrentRequests: 1, signal: controller.signal },
      async () => "never",
    );
    controller.abort();
    await expect(abortedPromise).rejects.toBeInstanceOf(LocalRuntimeQueueError);
    await expect(abortedPromise).rejects.toMatchObject({
      code: LOCAL_RUNTIME_QUEUE_ERRORS.QUEUE_ABORTED,
    });

    // 2. Timeout while queued
    await expect(
      scheduler.schedule(
        { anchorKey, maxConcurrentRequests: 1, queueTimeoutMs: 40 },
        async () => "never",
      ),
    ).rejects.toMatchObject({
      code: LOCAL_RUNTIME_QUEUE_ERRORS.QUEUE_TIMEOUT,
    });

    // 3. Dynamic updateSlotLimit immediately wakes queued waiter
    let secondStarted = false;
    const second = scheduler.schedule({ anchorKey, maxConcurrentRequests: 1 }, async () => {
      secondStarted = true;
      return "woken";
    });
    expect(secondStarted).toBe(false);
    scheduler.updateSlotLimit(anchorKey, 2);
    await expect(second).resolves.toBe("woken");
    expect(secondStarted).toBe(true);

    releaseHolder();
    await holder;
  });
});

describe("Official llama.cpp (GGUF) provider plugin (#58)", () => {
  it("manifest passes Plugin Protocol 1.1 validation", () => {
    const raw = JSON.parse(
      fs.readFileSync(path.join(LLAMA_PLUGIN_DIR, "manifest.json"), "utf8"),
    ) as Record<string, unknown>;
    const result = validatePluginManifest11(raw);
    expect(result.ok, JSON.stringify(result.errors)).toBe(true);
  });

  it("probeLlamaServer parses /health, /props, and /slots including multimodal audio & vision", async () => {
    const { probeLlamaServer } = await import(pathToFileURL(path.join(LLAMA_PLUGIN_DIR, "probe.js")).href);

    const mockFetch = async (url: string) => {
      if (url.endsWith("/health")) {
        return { ok: true, status: 200, json: async () => ({ status: "ok" }) };
      }
      if (url.endsWith("/props")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            default_generation_settings: {
              model: "/models/Qwen2.5-Omni-7B-Q4_K_M.gguf",
              n_ctx: 32768,
            },
            modalities: { vision: true, audio: true },
          }),
        };
      }
      if (url.endsWith("/slots")) {
        return {
          ok: true,
          status: 200,
          json: async () => [
            { id: 0, is_processing: true },
            { id: 1, is_processing: false },
            { id: 2, is_processing: false },
          ],
        };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    };

    const snap = await probeLlamaServer({
      baseUrl: "http://localhost:8080/v1",
      fetchImpl: mockFetch,
    });
    expect(snap).toMatchObject({
      available: true,
      endpoint: "http://localhost:8080",
      modelId: "Qwen2.5-Omni-7B-Q4_K_M.gguf",
      contextWindow: 32768,
      totalSlots: 3,
      activeSlots: 1,
      modalities: ["chat", "judge", "vision", "audio", "speechRecognition"],
      error: null,
    });

    const offline = await probeLlamaServer({
      baseUrl: "http://localhost:8080/v1",
      fetchImpl: async () => {
        throw new Error("ECONNREFUSED");
      },
    });
    expect(offline.available).toBe(false);
    expect(offline.error).toContain("ECONNREFUSED");
  });

  it("loads provider-llama-cpp plugin via EventBus, registers local-runtime provider with probed slots, and unloads cleanly", async () => {
    const home = makeTempDir("llama-plugin-home-");
    const registry = new ProviderRegistry(home);
    const bus = new EventBus();
    const cleanup = registerProviderBusHandlers(bus, {
      getProviderRegistry: () => registry,
    });

    const mockFetchImpl = async (url: string) => {
      if (url.endsWith("/health")) {
        return new Response(JSON.stringify({ status: "ok" }), { status: 200 });
      }
      if (url.endsWith("/props")) {
        return new Response(
          JSON.stringify({
            model_alias: "gemma-3-12b-q4.gguf",
            n_ctx: 16384,
            modalities: { vision: true, audio: true },
          }),
          { status: 200 },
        );
      }
      if (url.endsWith("/slots")) {
        return new Response(JSON.stringify([{ id: 0 }, { id: 1 }]), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    };

    const ctx = createPluginContext({
      pluginId: "provider-llama-cpp",
      pluginDir: LLAMA_PLUGIN_DIR,
      dataDir: makeTempDir("llama-plugin-data-"),
      bus,
      protocolVersion: PLUGIN_PROTOCOL_1_1_VERSION,
      permissionLedger: { isGranted: () => true },
      capabilities: [
        PLUGIN_CAPABILITY_1_1.PROVIDER_PROVIDE,
        PLUGIN_CAPABILITY_1_1.NETWORK_FETCH,
      ],
      network: {
        allowedHosts: ["localhost"],
        allowLocalhost: true,
        methods: ["GET", "POST"],
      },
      fetchImpl: mockFetchImpl,
    });

    const mod = await import(pathToFileURL(path.join(LLAMA_PLUGIN_DIR, "index.js")).href);
    await mod.default.onload(ctx);

    const entry = registry.get("llama-cpp");
    expect(entry).not.toBeNull();
    expect(entry?.providerClass).toBe("local-runtime");
    expect(entry?.runtimePolicy).toMatchObject({
      maxConcurrentRequests: 2,
      foregroundPriority: true,
      hardwareAnchorKey: "local-gpu:llama-cpp",
    });
    expect(entry?.modalities).toEqual(expect.arrayContaining(["chat", "judge", "speechRecognition"]));

    await mod.default.onunload(ctx);
    expect(registry.get("llama-cpp")).toBeNull();

    cleanup();
  });
});
