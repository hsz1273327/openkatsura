/* global process */
import path from "node:path";

const DRIVER_ID = "example-cli";

export default {
  async onload(ctx) {
    const mockScript = path.join(ctx.pluginDir, "mock-cli.mjs");
    const cfg = (typeof ctx.config?.get === "function" ? ctx.config.get() : null) || {};
    const customCommand = typeof cfg.command === "string" && cfg.command.trim() ? cfg.command.trim() : null;
    const timeoutMs = typeof cfg.timeoutMs === "number" && Number.isInteger(cfg.timeoutMs)
      ? cfg.timeoutMs
      : 120_000;

    const driver = {
      id: DRIVER_ID,
      name: "Example Headless CLI",
      description: "Template headless CLI backend plugin emitting JSONL progress, artifacts, and final summary.",
      command: customCommand || process.execPath,
      argsTemplate: customCommand
        ? ["--prompt", "{{prompt}}", "--cwd", "{{cwd}}"]
        : [mockScript, "--prompt", "{{prompt}}", "--cwd", "{{cwd}}", "--role", "{{roleId}}"],
      stdinMode: "none",
      outputParser: "jsonl",
      cwdMode: "optional",
      envAllowlist: customCommand ? [] : ["ELECTRON_RUN_AS_NODE"],
      timeoutMs,
      healthCheck: {
        args: customCommand ? ["--version"] : [mockScript, "--version"],
        timeoutMs: 5_000,
      },
    };

    const res = await ctx.bus.request("subagent:register-backend", {
      driver,
      replace: true,
    });
    if (!res?.ok) {
      throw new Error(res?.error || `Failed to register driver "${DRIVER_ID}"`);
    }
    ctx.log?.info?.(`Registered headless CLI backend "${DRIVER_ID}"`);
  },

  async onunload(ctx) {
    try {
      await ctx.bus.request("subagent:unregister-backend", { driverId: DRIVER_ID });
    } catch {
      // Host also cleans up plugin-owned backends on plugin_unloaded.
    }
  },
};
