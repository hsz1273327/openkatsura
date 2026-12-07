import { createGithubWorkTrackerAdapter } from "./adapter.js";

export async function activate(ctx) {
  const fetchImpl = ctx?.network?.fetch
    ? (url, init) => ctx.network.fetch(url, init)
    : undefined;
  const adapter = createGithubWorkTrackerAdapter({ fetchImpl });
  const res = await ctx.bus.request("tracker:register-adapter", { adapter });
  if (!res?.ok) {
    ctx.log?.warn?.(`tracker-github registration failed: ${res?.error || "unknown error"}`);
  }
}

export async function deactivate(ctx) {
  await ctx.bus.request("tracker:unregister-adapter", { adapterId: "github" });
}
