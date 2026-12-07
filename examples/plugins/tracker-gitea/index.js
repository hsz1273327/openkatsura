import { createGiteaWorkTrackerAdapter } from "./adapter.js";

export async function activate(ctx) {
  const fetchImpl = ctx?.network?.fetch
    ? (url, init) => ctx.network.fetch(url, init)
    : undefined;
  const adapter = createGiteaWorkTrackerAdapter({ fetchImpl });
  const res = await ctx.bus.request("tracker:register-adapter", { adapter });
  if (!res?.ok) {
    ctx.log?.warn?.(`tracker-gitea registration failed: ${res?.error || "unknown error"}`);
  }
}

export async function deactivate(ctx) {
  await ctx.bus.request("tracker:unregister-adapter", { adapterId: "gitea" });
}
