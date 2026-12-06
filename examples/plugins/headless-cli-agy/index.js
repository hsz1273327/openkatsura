const DRIVER_ID = "agy";

export default {
  async onload(ctx) {
    const cfg = (typeof ctx.config?.get === "function" ? ctx.config.get() : null) || {};
    const command = typeof cfg.command === "string" && cfg.command.trim() ? cfg.command.trim() : "agy";
    const timeoutMs = typeof cfg.timeoutMs === "number" && Number.isInteger(cfg.timeoutMs)
      ? cfg.timeoutMs
      : 600_000;

    const argsTemplate = ["--print", "--output-format", "stream-json"];
    if (typeof cfg.mode === "string" && cfg.mode.trim()) {
      argsTemplate.push("--mode", cfg.mode.trim());
    }
    if (typeof cfg.model === "string" && cfg.model.trim()) {
      argsTemplate.push("--model", cfg.model.trim());
    }
    if (typeof cfg.effort === "string" && cfg.effort.trim()) {
      argsTemplate.push("--effort", cfg.effort.trim());
    }
    argsTemplate.push("{{prompt}}");

    const res = await ctx.bus.request("subagent:register-backend", {
      replace: true,
      driver: {
        id: DRIVER_ID,
        name: "Antigravity CLI (agy)",
        description: "Runs subagent tasks via the external Antigravity CLI in non-interactive stream-json mode.",
        command,
        argsTemplate,
        stdinMode: "none",
        outputParser: "jsonl",
        cwdMode: "optional",
        envAllowlist: ["GEMINI_API_KEY", "GOOGLE_API_KEY", "ANTIGRAVITY_API_KEY"],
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
