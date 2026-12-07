const CANONICAL_PROVIDER_ID = "deepseek";
const FALLBACK_PROVIDER_ID = "deepseek-cloud";

let activeProviderId = null;

export default {
  async onload(ctx) {
    const cfg = (typeof ctx.config?.get === "function" ? ctx.config.get() : null) || {};
    const requestedId = typeof cfg.providerId === "string" && cfg.providerId.trim()
      ? cfg.providerId.trim()
      : CANONICAL_PROVIDER_ID;
    const baseUrl = typeof cfg.baseUrl === "string" && cfg.baseUrl.trim()
      ? cfg.baseUrl.trim()
      : "https://api.deepseek.com";

    const buildPayload = (id) => ({
      provider: {
        id,
        displayName: id === CANONICAL_PROVIDER_ID ? "DeepSeek" : "DeepSeek (Plugin)",
        providerClass: "cloud-api",
        authType: "api-key",
        defaultBaseUrl: baseUrl,
        defaultApi: "openai-completions",
        runtimePolicy: {
          maxConcurrentRequests: null,
          allowBackgroundTasks: true,
          foregroundPriority: false,
        },
        capabilities: {
          chat: { enabled: true },
          judge: { enabled: true },
        },
      },
    });

    let targetId = requestedId;
    let res = await ctx.bus.request("provider:register", buildPayload(targetId));
    // During the backward-compatible transition while legacy built-in "deepseek" is still present,
    // fall back to "deepseek-cloud" unless the user explicitly specified a custom providerId.
    if (
      !res?.ok
      && targetId === CANONICAL_PROVIDER_ID
      && typeof res?.error === "string"
      && res.error.includes("built-in")
    ) {
      targetId = FALLBACK_PROVIDER_ID;
      res = await ctx.bus.request("provider:register", buildPayload(targetId));
    }

    if (!res?.ok) {
      throw new Error(res?.error || `Failed to register provider "${targetId}"`);
    }
    activeProviderId = targetId;
    ctx.log?.info?.(`Registered cloud-api provider "${targetId}" (${baseUrl})`);
  },

  async onunload(ctx) {
    const providerId = activeProviderId || CANONICAL_PROVIDER_ID;
    activeProviderId = null;
    try {
      await ctx.bus.request("provider:unregister", { providerId });
    } catch {
      // Host also cleans up plugin-owned providers on plugin_unloaded.
    }
  },
};
