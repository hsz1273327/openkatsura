/* global fetch, AbortSignal, URL */
import path from "node:path";

/**
 * Strip trailing `/v1` or `/` from an OpenAI-compatible base URL to reach llama-server root endpoints
 * (`/health`, `/props`, `/slots`).
 */
export function normalizeLlamaServerOrigin(baseUrl) {
  const raw = typeof baseUrl === "string" && baseUrl.trim() ? baseUrl.trim() : "http://localhost:8080/v1";
  const parsed = new URL(raw);
  const cleanPath = parsed.pathname.replace(/\/+$/, "").replace(/\/v1$/i, "");
  return `${parsed.origin}${cleanPath}`;
}

async function fetchJsonSafe(fetchFn, url, timeoutMs) {
  const signal = typeof AbortSignal?.timeout === "function" ? AbortSignal.timeout(timeoutMs) : undefined;
  const res = await fetchFn(url, { method: "GET", ...(signal ? { signal } : {}) });
  let body = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  return { ok: res.ok, status: res.status, body };
}

/**
 * Probe a running llama-server instance via `/health`, `/props`, and `/slots`.
 * Returns a standard OpenKatsura `LocalRuntimeProbeSnapshot`.
 */
export async function probeLlamaServer({
  baseUrl = "http://localhost:8080/v1",
  fetchImpl = undefined,
  timeoutMs = 5_000,
} = {}) {
  const startedAt = Date.now();
  const fetchFn = typeof fetchImpl === "function" ? fetchImpl : fetch;
  let rootUrl;
  try {
    rootUrl = normalizeLlamaServerOrigin(baseUrl);
  } catch (err) {
    return {
      available: false,
      endpoint: String(baseUrl || ""),
      error: err instanceof Error ? err.message : String(err),
      latencyMs: Date.now() - startedAt,
    };
  }

  try {
    const health = await fetchJsonSafe(fetchFn, `${rootUrl}/health`, timeoutMs);
    if (!health.ok) {
      const statusText = health.body?.error?.message || health.body?.status || `HTTP ${health.status}`;
      return {
        available: false,
        endpoint: rootUrl,
        error: `llama-server /health returned ${statusText}`,
        latencyMs: Date.now() - startedAt,
      };
    }

    const [propsRes, slotsRes] = await Promise.allSettled([
      fetchJsonSafe(fetchFn, `${rootUrl}/props`, timeoutMs),
      fetchJsonSafe(fetchFn, `${rootUrl}/slots`, timeoutMs),
    ]);

    const props = propsRes.status === "fulfilled" && propsRes.value.ok ? propsRes.value.body : null;
    const slots = slotsRes.status === "fulfilled" && slotsRes.value.ok ? slotsRes.value.body : null;

    const rawModelPath =
      props?.default_generation_settings?.model
      || props?.model_alias
      || props?.model_path
      || null;
    const modelId = typeof rawModelPath === "string" && rawModelPath.trim()
      ? path.basename(rawModelPath.trim())
      : null;

    const contextWindow =
      typeof props?.default_generation_settings?.n_ctx === "number"
        ? props.default_generation_settings.n_ctx
        : (typeof props?.n_ctx === "number" ? props.n_ctx : null);

    let totalSlots = null;
    let activeSlots = null;
    if (Array.isArray(slots)) {
      totalSlots = slots.length;
      activeSlots = slots.filter((s) => s && (s.is_processing === true || s.state === 1)).length;
    } else if (typeof props?.total_slots === "number") {
      totalSlots = props.total_slots;
    }

    const modalities = ["chat", "judge"];
    if (props?.modalities?.vision === true) {
      modalities.push("vision");
    }
    if (props?.modalities?.audio === true) {
      modalities.push("audio", "speechRecognition");
    }

    return {
      available: true,
      endpoint: rootUrl,
      modelId,
      contextWindow,
      totalSlots,
      activeSlots,
      modalities,
      error: null,
      latencyMs: Date.now() - startedAt,
    };
  } catch (err) {
    return {
      available: false,
      endpoint: rootUrl,
      error: err instanceof Error ? err.message : String(err),
      latencyMs: Date.now() - startedAt,
    };
  }
}
