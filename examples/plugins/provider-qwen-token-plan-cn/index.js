const PROVIDER_ID = "qwen-token-plan-cn";

export default {
  async onload(ctx) {
    const cfg = (typeof ctx.config?.get === "function" ? ctx.config.get() : null) || {};
    const baseUrl = typeof cfg.baseUrl === "string" && cfg.baseUrl.trim()
      ? cfg.baseUrl.trim()
      : "https://coding.dashscope.aliyuncs.com/v1";

    const res = await ctx.bus.request("provider:register", {
      provider: {
        id: PROVIDER_ID,
        displayName: "Qwen Token Plan (CN)",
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
    if (!res?.ok) {
      throw new Error(res?.error || `Failed to register provider "${PROVIDER_ID}"`);
    }
    ctx.log?.info?.(`Registered cloud-api provider "${PROVIDER_ID}" (${baseUrl})`);
  },

  async onunload(ctx) {
    try {
      await ctx.bus.request("provider:unregister", { providerId: PROVIDER_ID });
    } catch {
      // Host also cleans up plugin-owned providers on plugin_unloaded.
    }
  },
};
