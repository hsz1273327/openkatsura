const DRIVER_ID = "pi-cli";

export default {
  async onload(ctx) {
    const cfg = (typeof ctx.config?.get === "function" ? ctx.config.get() : null) || {};
    const command = typeof cfg.command === "string" && cfg.command.trim() ? cfg.command.trim() : "pi";
    const timeoutMs = typeof cfg.timeoutMs === "number" && Number.isInteger(cfg.timeoutMs)
      ? cfg.timeoutMs
      : 600_000;

    const argsTemplate = ["--print", "--mode", "json"];
    if (typeof cfg.provider === "string" && cfg.provider.trim()) {
      argsTemplate.push("--provider", cfg.provider.trim());
    }
    if (typeof cfg.model === "string" && cfg.model.trim()) {
      argsTemplate.push("--model", cfg.model.trim());
    }
    argsTemplate.push("{{prompt}}");

    const res = await ctx.bus.request("subagent:register-backend", {
      replace: true,
      driver: {
        id: DRIVER_ID,
        name: "External Pi CLI (pi)",
        description: "Runs subagent tasks via a standalone external pi CLI process instead of the server-bundled Pi runtime.",
        command,
        argsTemplate,
        stdinMode: "none",
        outputParser: "jsonl",
        cwdMode: "optional",
        envAllowlist: ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY", "OPENROUTER_API_KEY"],
        timeoutMs,
        healthCheck: {
          args: ["--version"],
          timeoutMs: 10_000,
        },
      },
    });
    if (!res?.ok) {
      throw new Error(res?.error || `Failed to register driver "${DRIVER_ID}"`);
    }
    ctx.log?.info?.(`Registered headless CLI backend "${DRIVER_ID}" (${command})`);
  },

  async onunload(ctx) {
    try {
      await ctx.bus.request("subagent:unregister-backend", { driverId: DRIVER_ID });
    } catch {
      // Host also cleans up plugin-owned backends on plugin_unloaded.
    }
  },
};
