export const PROVIDER_CLASSES = Object.freeze({
  CLOUD_API: "cloud-api",
  LOCAL_RUNTIME: "local-runtime",
} as const);

export type ProviderClass = (typeof PROVIDER_CLASSES)[keyof typeof PROVIDER_CLASSES];

export const PROVIDER_MODALITY_CAPABILITIES = Object.freeze([
  "chat",
  "judge",
  "speechRecognition",
  "speechGeneration",
  "imageGeneration",
  "videoGeneration",
] as const);

export type ProviderModalityCapability = (typeof PROVIDER_MODALITY_CAPABILITIES)[number];

export const PROVIDER_TYPE_ERRORS = Object.freeze({
  INVALID_PROVIDER_CLASS: "INVALID_PROVIDER_CLASS",
  INVALID_RUNTIME_POLICY: "INVALID_RUNTIME_POLICY",
} as const);

export type ProviderTypeErrorCode =
  (typeof PROVIDER_TYPE_ERRORS)[keyof typeof PROVIDER_TYPE_ERRORS];

export class ProviderTypeError extends Error {
  readonly code: ProviderTypeErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(
    code: ProviderTypeErrorCode,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "ProviderTypeError";
    this.code = code;
    if (details) this.details = details;
  }
}

export interface ProviderRuntimePolicyInput {
  maxConcurrentRequests?: number | null;
  allowBackgroundTasks?: boolean;
  foregroundPriority?: boolean;
  hardwareAnchorKey?: string | null;
}

export interface ProviderRuntimePolicy {
  maxConcurrentRequests: number | null;
  allowBackgroundTasks: boolean;
  foregroundPriority: boolean;
  hardwareAnchorKey: string | null;
}

export interface LocalRuntimeProbeSnapshot {
  available: boolean;
  endpoint?: string | null;
  modelId?: string | null;
  contextWindow?: number | null;
  totalSlots?: number | null;
  activeSlots?: number | null;
  modalities?: string[];
  error?: string | null;
  latencyMs?: number;
}

export type LocalRuntimeProbeFn = (options?: {
  baseUrl?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}) => Promise<LocalRuntimeProbeSnapshot>;

const VALID_PROVIDER_CLASSES = new Set<string>(Object.values(PROVIDER_CLASSES));

function isLoopbackHost(baseUrl: unknown): boolean {
  if (typeof baseUrl !== "string" || !baseUrl.trim()) return false;
  try {
    const parsed = new URL(baseUrl.trim());
    const host = parsed.hostname.toLowerCase();
    return host === "localhost"
      || host === "127.0.0.1"
      || host === "::1"
      || host === "[::1]"
      || host.endsWith(".localhost");
  } catch {
    return false;
  }
}

export interface ProviderClassInferenceContext {
  runtime?: { kind?: unknown } | null;
  baseUrl?: unknown;
  authType?: unknown;
}

/**
 * Infer a provider's ProviderClass when legacy configs or built-in definitions
 * do not explicitly declare `providerClass`.
 */
export function inferProviderClass(context: ProviderClassInferenceContext = {}): ProviderClass {
  const runtimeKind = typeof context.runtime?.kind === "string" ? context.runtime.kind.trim() : "";
  if (runtimeKind === "local-cli") {
    return PROVIDER_CLASSES.LOCAL_RUNTIME;
  }
  if (context.authType === "none" && isLoopbackHost(context.baseUrl)) {
    return PROVIDER_CLASSES.LOCAL_RUNTIME;
  }
  return PROVIDER_CLASSES.CLOUD_API;
}

/**
 * Strictly validate an explicit ProviderClass or infer a safe default when omitted.
 */
export function normalizeProviderClass(
  raw: unknown,
  fallbackContext?: ProviderClassInferenceContext,
): ProviderClass {
  if (raw === undefined || raw === null || raw === "") {
    return inferProviderClass(fallbackContext);
  }
  const normalized = typeof raw === "string" ? raw.trim() : "";
  if (!VALID_PROVIDER_CLASSES.has(normalized)) {
    throw new ProviderTypeError(
      PROVIDER_TYPE_ERRORS.INVALID_PROVIDER_CLASS,
      `Unsupported providerClass "${String(raw)}". Allowed values are "cloud-api" and "local-runtime".`,
      { providerClass: raw },
    );
  }
  return normalized as ProviderClass;
}

/**
 * Validate and normalize a provider's runtime concurrency / priority policy.
 */
export function normalizeProviderRuntimePolicy(
  raw: unknown,
  providerClass: ProviderClass,
): ProviderRuntimePolicy {
  const isLocal = providerClass === PROVIDER_CLASSES.LOCAL_RUNTIME;
  const defaults: ProviderRuntimePolicy = {
    maxConcurrentRequests: isLocal ? 1 : null,
    allowBackgroundTasks: true,
    foregroundPriority: isLocal,
    hardwareAnchorKey: null,
  };

  if (raw === undefined || raw === null) {
    return defaults;
  }
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new ProviderTypeError(
      PROVIDER_TYPE_ERRORS.INVALID_RUNTIME_POLICY,
      "Provider runtimePolicy must be an object.",
      { runtimePolicy: raw },
    );
  }

  const input = raw as Record<string, unknown>;
  let maxConcurrentRequests = defaults.maxConcurrentRequests;
  if (input.maxConcurrentRequests !== undefined) {
    if (input.maxConcurrentRequests === null) {
      maxConcurrentRequests = null;
    } else if (
      typeof input.maxConcurrentRequests === "number"
      && Number.isInteger(input.maxConcurrentRequests)
      && input.maxConcurrentRequests >= 1
      && input.maxConcurrentRequests <= 128
    ) {
      maxConcurrentRequests = input.maxConcurrentRequests;
    } else {
      throw new ProviderTypeError(
        PROVIDER_TYPE_ERRORS.INVALID_RUNTIME_POLICY,
        "Provider runtimePolicy.maxConcurrentRequests must be null or an integer between 1 and 128.",
        { maxConcurrentRequests: input.maxConcurrentRequests },
      );
    }
  }

  let allowBackgroundTasks = defaults.allowBackgroundTasks;
  if (input.allowBackgroundTasks !== undefined) {
    if (typeof input.allowBackgroundTasks !== "boolean") {
      throw new ProviderTypeError(
        PROVIDER_TYPE_ERRORS.INVALID_RUNTIME_POLICY,
        "Provider runtimePolicy.allowBackgroundTasks must be a boolean.",
        { allowBackgroundTasks: input.allowBackgroundTasks },
      );
    }
    allowBackgroundTasks = input.allowBackgroundTasks;
  }

  let foregroundPriority = defaults.foregroundPriority;
  if (input.foregroundPriority !== undefined) {
    if (typeof input.foregroundPriority !== "boolean") {
      throw new ProviderTypeError(
        PROVIDER_TYPE_ERRORS.INVALID_RUNTIME_POLICY,
        "Provider runtimePolicy.foregroundPriority must be a boolean.",
        { foregroundPriority: input.foregroundPriority },
      );
    }
    foregroundPriority = input.foregroundPriority;
  }

  let hardwareAnchorKey = defaults.hardwareAnchorKey;
  if (input.hardwareAnchorKey !== undefined) {
    if (input.hardwareAnchorKey === null || input.hardwareAnchorKey === "") {
      hardwareAnchorKey = null;
    } else if (typeof input.hardwareAnchorKey === "string" && input.hardwareAnchorKey.trim()) {
      hardwareAnchorKey = input.hardwareAnchorKey.trim();
    } else {
      throw new ProviderTypeError(
        PROVIDER_TYPE_ERRORS.INVALID_RUNTIME_POLICY,
        "Provider runtimePolicy.hardwareAnchorKey must be a non-empty string or null.",
        { hardwareAnchorKey: input.hardwareAnchorKey },
      );
    }
  }

  return {
    maxConcurrentRequests,
    allowBackgroundTasks,
    foregroundPriority,
    hardwareAnchorKey,
  };
}

/**
 * Extract the declared modality capabilities from a merged provider capabilities object.
 * Inspects both top-level keys (e.g. `capabilities.chat`, `capabilities.speechRecognition`)
 * and nested `capabilities.media.*` entries used by built-in/normalized provider declarations.
 */
export function extractProviderModalities(
  capabilities: Record<string, unknown> | null | undefined,
): ProviderModalityCapability[] {
  if (!capabilities || typeof capabilities !== "object") return [];
  const media =
    capabilities.media && typeof capabilities.media === "object" && !Array.isArray(capabilities.media)
      ? (capabilities.media as Record<string, unknown>)
      : null;
  const out: ProviderModalityCapability[] = [];
  for (const mod of PROVIDER_MODALITY_CAPABILITIES) {
    const topEntry = capabilities[mod];
    const mediaEntry = media ? media[mod] : undefined;
    const isEnabled = (entry: unknown): boolean =>
      Boolean(entry && typeof entry === "object" && (entry as { enabled?: unknown }).enabled !== false);
    if (isEnabled(topEntry) || isEnabled(mediaEntry)) {
      out.push(mod);
    }
  }
  return out;
}
