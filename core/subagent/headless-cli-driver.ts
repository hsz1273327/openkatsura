export const HEADLESS_CLI_DRIVER_ERRORS = Object.freeze({
  INVALID_DRIVER: "INVALID_DRIVER",
  DUPLICATE_DRIVER: "DUPLICATE_DRIVER",
  DRIVER_NOT_FOUND: "DRIVER_NOT_FOUND",
  UNSAFE_COMMAND: "UNSAFE_COMMAND",
  UNSAFE_ARGS: "UNSAFE_ARGS",
  CWD_REQUIRED: "CWD_REQUIRED",
} as const);

export type HeadlessCliDriverErrorCode =
  (typeof HEADLESS_CLI_DRIVER_ERRORS)[keyof typeof HEADLESS_CLI_DRIVER_ERRORS];

export class HeadlessCliDriverError extends Error {
  readonly code: HeadlessCliDriverErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(
    code: HeadlessCliDriverErrorCode,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "HeadlessCliDriverError";
    this.code = code;
    if (details) this.details = details;
  }
}

export type HeadlessCliStdinMode = "none" | "prompt";
export type HeadlessCliOutputParser = "text" | "jsonl" | "last-message";
export type HeadlessCliCwdMode = "inherit" | "required" | "optional";

export interface HeadlessCliHealthCheck {
  args: string[];
  timeoutMs: number;
}

export interface HeadlessCliDriverSpec {
  id: string;
  name: string;
  description?: string;
  command: string;
  argsTemplate: string[];
  stdinMode: HeadlessCliStdinMode;
  outputParser: HeadlessCliOutputParser;
  cwdMode: HeadlessCliCwdMode;
  envAllowlist: string[];
  timeoutMs: number;
  healthCheck?: HeadlessCliHealthCheck;
  pluginId?: string | null;
}

export interface HeadlessCliDriverInput {
  id: string;
  name: string;
  description?: string;
  command: string;
  argsTemplate?: string[];
  stdinMode?: HeadlessCliStdinMode;
  outputParser?: HeadlessCliOutputParser;
  cwdMode?: HeadlessCliCwdMode;
  envAllowlist?: string[];
  timeoutMs?: number;
  healthCheck?: {
    args: string[];
    timeoutMs?: number;
  };
  pluginId?: string | null;
}

export interface HeadlessCliArgVars {
  prompt: string;
  cwd?: string | null;
  roleId?: string;
  anchorKey?: string;
  taskId?: string;
}

export interface HeadlessCliProbeResult {
  driverId: string;
  command: string;
  available: boolean;
  version?: string | null;
  error?: string | null;
  latencyMs: number;
}

const DRIVER_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const UNSAFE_COMMAND_RE = /[\0\r\n;|&`$<>]/;
const PLACEHOLDER_RE = /\{\{([a-zA-Z0-9_.-]+)\}\}/g;

const ALLOWED_PLACEHOLDERS = new Set<string>([
  "prompt",
  "cwd",
  "roleId",
  "anchorKey",
  "taskId",
]);

const VALID_STDIN_MODES = new Set<HeadlessCliStdinMode>(["none", "prompt"]);
const VALID_OUTPUT_PARSERS = new Set<HeadlessCliOutputParser>(["text", "jsonl", "last-message"]);
const VALID_CWD_MODES = new Set<HeadlessCliCwdMode>(["inherit", "required", "optional"]);

export const DEFAULT_HEADLESS_CLI_TIMEOUT_MS = 300_000;
export const MIN_HEADLESS_CLI_TIMEOUT_MS = 1_000;
export const MAX_HEADLESS_CLI_TIMEOUT_MS = 3_600_000;

export const DEFAULT_HEALTH_CHECK_TIMEOUT_MS = 10_000;
export const MIN_HEALTH_CHECK_TIMEOUT_MS = 500;
export const MAX_HEALTH_CHECK_TIMEOUT_MS = 60_000;

const BASELINE_ENV_KEYS = Object.freeze([
  "PATH",
  "Path",
  "HOME",
  "USERPROFILE",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TERM",
  "TMPDIR",
  "TEMP",
  "TMP",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
  "SystemRoot",
  "ComSpec",
  "PATHEXT",
  "APPDATA",
  "LOCALAPPDATA",
]);

function normalizeId(raw: unknown): string {
  const id = typeof raw === "string" ? raw.trim() : "";
  if (!id || raw !== id || !DRIVER_ID_RE.test(id)) {
    throw new HeadlessCliDriverError(
      HEADLESS_CLI_DRIVER_ERRORS.INVALID_DRIVER,
      `HeadlessCliDriver id must match ${DRIVER_ID_RE.source} without surrounding whitespace.`,
      { id: raw },
    );
  }
  if (id === "builtin") {
    throw new HeadlessCliDriverError(
      HEADLESS_CLI_DRIVER_ERRORS.INVALID_DRIVER,
      'HeadlessCliDriver id "builtin" is reserved for the server-bundled Pi backend.',
      { id },
    );
  }
  return id;
}

function normalizeName(raw: unknown, id: string): string {
  const name = typeof raw === "string" ? raw.trim() : "";
  if (!name || name.length > 120) {
    throw new HeadlessCliDriverError(
      HEADLESS_CLI_DRIVER_ERRORS.INVALID_DRIVER,
      `HeadlessCliDriver "${id}" requires a non-empty name (max 120 characters).`,
      { id, name: raw },
    );
  }
  return name;
}

function normalizeCommand(raw: unknown, id: string): string {
  const command = typeof raw === "string" ? raw.trim() : "";
  if (!command) {
    throw new HeadlessCliDriverError(
      HEADLESS_CLI_DRIVER_ERRORS.UNSAFE_COMMAND,
      `HeadlessCliDriver "${id}" requires a non-empty command executable.`,
      { id },
    );
  }
  if (UNSAFE_COMMAND_RE.test(command)) {
    throw new HeadlessCliDriverError(
      HEADLESS_CLI_DRIVER_ERRORS.UNSAFE_COMMAND,
      `HeadlessCliDriver "${id}" command must be a single executable path/name without shell metacharacters.`,
      { id, command },
    );
  }
  return command;
}

function validateArgsArray(raw: unknown, id: string, fieldName: string, allowPlaceholders: boolean): string[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    throw new HeadlessCliDriverError(
      HEADLESS_CLI_DRIVER_ERRORS.UNSAFE_ARGS,
      `HeadlessCliDriver "${id}" ${fieldName} must be an array of strings.`,
      { id, fieldName },
    );
  }
  const result: string[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    if (typeof item !== "string") {
      throw new HeadlessCliDriverError(
        HEADLESS_CLI_DRIVER_ERRORS.UNSAFE_ARGS,
        `HeadlessCliDriver "${id}" ${fieldName}[${i}] must be a string.`,
        { id, fieldName, index: i },
      );
    }
    if (item.includes("\0")) {
      throw new HeadlessCliDriverError(
        HEADLESS_CLI_DRIVER_ERRORS.UNSAFE_ARGS,
        `HeadlessCliDriver "${id}" ${fieldName}[${i}] must not contain NUL bytes.`,
        { id, fieldName, index: i },
      );
    }
    if (allowPlaceholders) {
      for (const match of item.matchAll(PLACEHOLDER_RE)) {
        const key = match[1];
        if (!ALLOWED_PLACEHOLDERS.has(key)) {
          throw new HeadlessCliDriverError(
            HEADLESS_CLI_DRIVER_ERRORS.UNSAFE_ARGS,
            `HeadlessCliDriver "${id}" ${fieldName}[${i}] uses unsupported placeholder "{{${key}}}".`,
            { id, fieldName, index: i, placeholder: key },
          );
        }
      }
    }
    result.push(item);
  }
  return result;
}

function normalizeEnvAllowlist(raw: unknown, id: string): string[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    throw new HeadlessCliDriverError(
      HEADLESS_CLI_DRIVER_ERRORS.INVALID_DRIVER,
      `HeadlessCliDriver "${id}" envAllowlist must be an array of environment variable names.`,
      { id },
    );
  }
  const unique = new Set<string>();
  for (const item of raw) {
    const name = typeof item === "string" ? item.trim() : "";
    if (!name || !ENV_NAME_RE.test(name)) {
      throw new HeadlessCliDriverError(
        HEADLESS_CLI_DRIVER_ERRORS.INVALID_DRIVER,
        `HeadlessCliDriver "${id}" envAllowlist contains invalid variable name "${String(item)}".`,
        { id, variable: item },
      );
    }
    unique.add(name);
  }
  return [...unique];
}

function normalizeTimeout(raw: unknown, id: string, fallback: number, min: number, max: number, fieldName: string): number {
  if (raw === undefined || raw === null) return fallback;
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < min || raw > max) {
    throw new HeadlessCliDriverError(
      HEADLESS_CLI_DRIVER_ERRORS.INVALID_DRIVER,
      `HeadlessCliDriver "${id}" ${fieldName} must be an integer between ${min} and ${max} ms.`,
      { id, fieldName, value: raw },
    );
  }
  return raw;
}

export function normalizeHeadlessCliDriverSpec(
  input: HeadlessCliDriverInput | Record<string, unknown>,
  options: { pluginId?: string | null } = {},
): HeadlessCliDriverSpec {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new HeadlessCliDriverError(
      HEADLESS_CLI_DRIVER_ERRORS.INVALID_DRIVER,
      "HeadlessCliDriver spec must be an object.",
    );
  }
  const raw = input as Record<string, unknown>;
  const id = normalizeId(raw.id);
  const name = normalizeName(raw.name, id);
  const description = typeof raw.description === "string" && raw.description.trim()
    ? raw.description.trim().slice(0, 500)
    : undefined;
  const command = normalizeCommand(raw.command, id);
  const argsTemplate = validateArgsArray(raw.argsTemplate, id, "argsTemplate", true);

  const stdinMode = (raw.stdinMode ?? "none") as HeadlessCliStdinMode;
  if (!VALID_STDIN_MODES.has(stdinMode)) {
    throw new HeadlessCliDriverError(
      HEADLESS_CLI_DRIVER_ERRORS.INVALID_DRIVER,
      `HeadlessCliDriver "${id}" has invalid stdinMode "${String(raw.stdinMode)}".`,
      { id, stdinMode: raw.stdinMode },
    );
  }

  const outputParser = (raw.outputParser ?? "text") as HeadlessCliOutputParser;
  if (!VALID_OUTPUT_PARSERS.has(outputParser)) {
    throw new HeadlessCliDriverError(
      HEADLESS_CLI_DRIVER_ERRORS.INVALID_DRIVER,
      `HeadlessCliDriver "${id}" has invalid outputParser "${String(raw.outputParser)}".`,
      { id, outputParser: raw.outputParser },
    );
  }

  const cwdMode = (raw.cwdMode ?? "optional") as HeadlessCliCwdMode;
  if (!VALID_CWD_MODES.has(cwdMode)) {
    throw new HeadlessCliDriverError(
      HEADLESS_CLI_DRIVER_ERRORS.INVALID_DRIVER,
      `HeadlessCliDriver "${id}" has invalid cwdMode "${String(raw.cwdMode)}".`,
      { id, cwdMode: raw.cwdMode },
    );
  }

  const envAllowlist = normalizeEnvAllowlist(raw.envAllowlist, id);
  const timeoutMs = normalizeTimeout(
    raw.timeoutMs,
    id,
    DEFAULT_HEADLESS_CLI_TIMEOUT_MS,
    MIN_HEADLESS_CLI_TIMEOUT_MS,
    MAX_HEADLESS_CLI_TIMEOUT_MS,
    "timeoutMs",
  );

  let healthCheck: HeadlessCliHealthCheck | undefined;
  if (raw.healthCheck !== undefined && raw.healthCheck !== null) {
    if (typeof raw.healthCheck !== "object" || Array.isArray(raw.healthCheck)) {
      throw new HeadlessCliDriverError(
        HEADLESS_CLI_DRIVER_ERRORS.INVALID_DRIVER,
        `HeadlessCliDriver "${id}" healthCheck must be an object.`,
        { id },
      );
    }
    const hc = raw.healthCheck as Record<string, unknown>;
    const hcArgs = validateArgsArray(hc.args, id, "healthCheck.args", false);
    const hcTimeoutMs = normalizeTimeout(
      hc.timeoutMs,
      id,
      DEFAULT_HEALTH_CHECK_TIMEOUT_MS,
      MIN_HEALTH_CHECK_TIMEOUT_MS,
      MAX_HEALTH_CHECK_TIMEOUT_MS,
      "healthCheck.timeoutMs",
    );
    healthCheck = { args: hcArgs, timeoutMs: hcTimeoutMs };
  }

  const resolvedPluginId = options.pluginId !== undefined
    ? (typeof options.pluginId === "string" && options.pluginId.trim() ? options.pluginId.trim() : null)
    : (typeof raw.pluginId === "string" && raw.pluginId.trim() ? raw.pluginId.trim() : null);

  return {
    id,
    name,
    ...(description ? { description } : {}),
    command,
    argsTemplate,
    stdinMode,
    outputParser,
    cwdMode,
    envAllowlist,
    timeoutMs,
    ...(healthCheck ? { healthCheck } : {}),
    ...(resolvedPluginId !== null ? { pluginId: resolvedPluginId } : { pluginId: null }),
  };
}

/**
 * Safely expand placeholders in a structured argv array without shell interpolation.
 */
export function expandHeadlessCliArgs(
  argsTemplate: readonly string[],
  vars: HeadlessCliArgVars,
): string[] {
  const lookup: Record<string, string> = {
    prompt: vars.prompt ?? "",
    cwd: vars.cwd ?? "",
    roleId: vars.roleId ?? "",
    anchorKey: vars.anchorKey ?? "",
    taskId: vars.taskId ?? "",
  };
  return argsTemplate.map((segment) =>
    segment.replace(PLACEHOLDER_RE, (_full, key: string) => {
      if (!ALLOWED_PLACEHOLDERS.has(key)) {
        throw new HeadlessCliDriverError(
          HEADLESS_CLI_DRIVER_ERRORS.UNSAFE_ARGS,
          `Unsupported placeholder "{{${key}}}" in CLI argsTemplate.`,
          { placeholder: key },
        );
      }
      return lookup[key] ?? "";
    }),
  );
}

/**
 * Build a minimal, allowlisted environment map for spawning a headless CLI process.
 */
export function resolveHeadlessCliEnv(
  driver: Pick<HeadlessCliDriverSpec, "envAllowlist">,
  baseEnv: NodeJS.ProcessEnv = process.env,
  extraEnv?: Record<string, string>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of BASELINE_ENV_KEYS) {
    const value = baseEnv[key];
    if (typeof value === "string") {
      out[key] = value;
    }
  }
  for (const key of driver.envAllowlist) {
    const value = baseEnv[key];
    if (typeof value === "string") {
      out[key] = value;
    }
  }
  if (extraEnv) {
    const allowSet = new Set(driver.envAllowlist);
    for (const [key, value] of Object.entries(extraEnv)) {
      if (allowSet.has(key) && typeof value === "string") {
        out[key] = value;
      }
    }
  }
  return out;
}

/**
 * Runtime registry of plugin-registered HeadlessCliDriverSpec definitions.
 */
export class HeadlessCliDriverRegistry {
  private readonly _drivers = new Map<string, HeadlessCliDriverSpec>();

  register(
    input: HeadlessCliDriverInput | Record<string, unknown>,
    options: { pluginId?: string | null; replace?: boolean } = {},
  ): HeadlessCliDriverSpec {
    const spec = normalizeHeadlessCliDriverSpec(input, { pluginId: options.pluginId });
    const existing = this._drivers.get(spec.id);
    if (existing) {
      if (!options.replace) {
        throw new HeadlessCliDriverError(
          HEADLESS_CLI_DRIVER_ERRORS.DUPLICATE_DRIVER,
          `HeadlessCliDriver "${spec.id}" is already registered.`,
          { id: spec.id, existingPluginId: existing.pluginId ?? null },
        );
      }
      if (spec.pluginId && existing.pluginId !== spec.pluginId) {
        throw new HeadlessCliDriverError(
          HEADLESS_CLI_DRIVER_ERRORS.DUPLICATE_DRIVER,
          `HeadlessCliDriver "${spec.id}" is owned by ${existing.pluginId ? `plugin "${existing.pluginId}"` : "host"} and cannot be overwritten by "${spec.pluginId}".`,
          { id: spec.id, existingPluginId: existing.pluginId ?? null, pluginId: spec.pluginId },
        );
      }
    }
    this._drivers.set(spec.id, spec);
    return {
      ...spec,
      argsTemplate: [...spec.argsTemplate],
      envAllowlist: [...spec.envAllowlist],
      ...(spec.healthCheck ? { healthCheck: { ...spec.healthCheck, args: [...spec.healthCheck.args] } } : {}),
    };
  }

  unregister(id: string): boolean {
    return this._drivers.delete(id);
  }

  unregisterByPlugin(pluginId: string): string[] {
    const normalized = typeof pluginId === "string" ? pluginId.trim() : "";
    if (!normalized) return [];
    const removed: string[] = [];
    for (const [id, spec] of this._drivers.entries()) {
      if (spec.pluginId === normalized) {
        this._drivers.delete(id);
        removed.push(id);
      }
    }
    return removed;
  }

  get(id: string): HeadlessCliDriverSpec | null {
    const spec = this._drivers.get(id);
    if (!spec) return null;
    return {
      ...spec,
      argsTemplate: [...spec.argsTemplate],
      envAllowlist: [...spec.envAllowlist],
      ...(spec.healthCheck ? { healthCheck: { ...spec.healthCheck, args: [...spec.healthCheck.args] } } : {}),
    };
  }

  list(): HeadlessCliDriverSpec[] {
    return [...this._drivers.values()].map((spec) => ({
      ...spec,
      argsTemplate: [...spec.argsTemplate],
      envAllowlist: [...spec.envAllowlist],
      ...(spec.healthCheck ? { healthCheck: { ...spec.healthCheck, args: [...spec.healthCheck.args] } } : {}),
    }));
  }
}
