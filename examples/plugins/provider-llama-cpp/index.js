import { probeLlamaServer } from "./probe.js";

const PROVIDER_ID = "llama-cpp";

export default {
  async onload(ctx) {
    const cfg = (typeof ctx.config?.get === "function" ? ctx.config.get() : null) || {};
    const baseUrl = typeof cfg.baseUrl === "string" && cfg.baseUrl.trim()
      ? cfg.baseUrl.trim()
      : "http://localhost:8080/v1";
    const hardwareAnchorKey = typeof cfg.hardwareAnchorKey === "string" && cfg.hardwareAnchorKey.trim()
      ? cfg.hardwareAnchorKey.trim()
      : "local-gpu:llama-cpp";
    const configuredMax = typeof cfg.maxConcurrentRequests === "number" && Number.isInteger(cfg.maxConcurrentRequests)
      ? cfg.maxConcurrentRequests
      : 1;
    const sttBaseUrl = typeof cfg.sttBaseUrl === "string" && cfg.sttBaseUrl.trim() ? cfg.sttBaseUrl.trim() : null;
    const ttsBaseUrl = typeof cfg.ttsBaseUrl === "string" && cfg.ttsBaseUrl.trim() ? cfg.ttsBaseUrl.trim() : null;

    const fetchImpl = typeof ctx.network?.fetch === "function" ? ctx.network.fetch.bind(ctx.network) : undefined;

    // Best-effort probe of running llama-server; never fail plugin load if server is offline.
    let probe = null;
    try {
      probe = await probeLlamaServer({ baseUrl, fetchImpl, timeoutMs: 3_000 });
    } catch {
      probe = null;
    }

    const maxConcurrentRequests =
      probe?.available && typeof probe.totalSlots === "number" && probe.totalSlots >= 1
        ? probe.totalSlots
        : configuredMax;

    const capabilities = {
      chat: { enabled: true },
      judge: { enabled: true },
      ...(sttBaseUrl || probe?.modalities?.includes("audio")
        ? {
            speechRecognition: {
              enabled: true,
              baseUrl: sttBaseUrl || baseUrl,
            },
          }
        : {}),
      ...(ttsBaseUrl
        ? {
            speechGeneration: {
              enabled: true,
              baseUrl: ttsBaseUrl,
            },
          }
        : {}),
    };

    const res = await ctx.bus.request("provider:register", {
      provider: {
        id: PROVIDER_ID,
        displayName: "llama.cpp (GGUF)",
        providerClass: "local-runtime",
        authType: "none",
        defaultBaseUrl: baseUrl,
        defaultApi: "openai-completions",
        runtimePolicy: {
          maxConcurrentRequests,
          allowBackgroundTasks: true,
          foregroundPriority: true,
          hardwareAnchorKey,
        },
        capabilities,
        probe: (opts = {}) => probeLlamaServer({
          baseUrl: opts.baseUrl || baseUrl,
          fetchImpl: opts.fetchImpl || fetchImpl,
          ...opts,
        }),
      },
    });
    if (!res?.ok) {
      throw new Error(res?.error || `Failed to register provider "${PROVIDER_ID}"`);
    }
    ctx.log?.info?.(
      `Registered local-runtime provider "${PROVIDER_ID}" (baseUrl=${baseUrl}, slots=${maxConcurrentRequests}, probed=${Boolean(probe?.available)})`,
    );
  },

  async onunload(ctx) {
    try {
      await ctx.bus.request("provider:unregister", { providerId: PROVIDER_ID });
    } catch {
      // Host also cleans up plugin-owned providers on plugin_unloaded.
    }
  },
};
