import type { AnchorStrategy } from "./anchor-resolver.ts";

export const SUBAGENT_ROLE_ERRORS = Object.freeze({
  INVALID_PROFILE: "INVALID_PROFILE",
  ROLE_NOT_FOUND: "ROLE_NOT_FOUND",
  ROLE_ALREADY_EXISTS: "ROLE_ALREADY_EXISTS",
  CANNOT_DELETE_BUILTIN: "CANNOT_DELETE_BUILTIN",
} as const);

export type SubagentRoleErrorCode =
  (typeof SUBAGENT_ROLE_ERRORS)[keyof typeof SUBAGENT_ROLE_ERRORS];

export class SubagentRoleError extends Error {
  readonly code: SubagentRoleErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(
    code: SubagentRoleErrorCode,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "SubagentRoleError";
    this.code = code;
    if (details) this.details = details;
  }
}

export type SubagentRoleAccess = "read" | "write";

export type SubagentRoleBackend =
  | { type: "builtin"; model?: string | null }
  | { type: "cli"; driverId: string };

export interface SubagentRoleProfile {
  id: string;
  name: string;
  description: string;
  systemPrompt: string;
  access: SubagentRoleAccess;
  toolFilter: string[] | null;
  builtinFilter: string[] | null;
  anchorStrategy: AnchorStrategy;
  backend: SubagentRoleBackend;
  builtin: boolean;
  enabled: boolean;
  singletonKey: string | null;
  profileId: string | null;
  maxConcurrency: number | null;
  timeoutMs: number | null;
}

export interface SubagentRoleProfileInput {
  id: string;
  name: string;
  description: string;
  systemPrompt: string;
  access: SubagentRoleAccess;
  toolFilter?: string[] | null;
  builtinFilter?: string[] | null;
  anchorStrategy: AnchorStrategy;
  backend: SubagentRoleBackend;
  enabled?: boolean;
  singletonKey?: string | null;
  profileId?: string | null;
  maxConcurrency?: number | null;
  timeoutMs?: number | null;
}

export const BUILTIN_SUBAGENT_ROLE_IDS = Object.freeze([
  "research",
  "coding",
  "browser",
  "computer_use",
] as const);

export type BuiltinSubagentRoleId = (typeof BUILTIN_SUBAGENT_ROLE_IDS)[number];

const VALID_ROLE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const FORBIDDEN_ROLE_IDS = new Set([
  "__proto__",
  "constructor",
  "prototype",
  "toString",
  "valueOf",
  "hasOwnProperty",
  "reset",
]);
const VALID_ACCESS_MODES = new Set<SubagentRoleAccess>(["read", "write"]);
const VALID_ANCHOR_STRATEGIES = new Set<AnchorStrategy>([
  "parallel",
  "git-repo",
  "git-worktree",
  "directory",
  "singleton",
  "profile",
]);

const BUILTIN_ROLE_DEFINITIONS: readonly SubagentRoleProfile[] = Object.freeze([
  {
    id: "research",
    name: "Research",
    description:
      "Read-only exploration and investigation subagent that can fan out in parallel across files, docs, and web sources.",
    systemPrompt:
      "You are a read-only research subagent. Inspect code, documentation, and search results thoroughly without modifying files, and return a concise, citation-backed summary.",
    access: "read",
    toolFilter: ["read", "search", "web_search", "web_fetch", "session_find"],
    builtinFilter: ["read", "grep", "find", "ls"],
    anchorStrategy: "parallel",
    backend: { type: "builtin" },
    builtin: true,
    enabled: true,
    singletonKey: null,
    profileId: null,
    maxConcurrency: null,
    timeoutMs: null,
  },
  {
    id: "coding",
    name: "Coding",
    description:
      "Repository-anchored engineering subagent serialized per Git repository to avoid concurrent edits and build conflicts.",
    systemPrompt:
      "You are a coding subagent working inside a repository-anchored queue. Follow TDD, keep changes minimal and well-tested, and summarize modified files and verification results.",
    access: "write",
    toolFilter: null,
    builtinFilter: null,
    anchorStrategy: "git-repo",
    backend: { type: "builtin" },
    builtin: true,
    enabled: true,
    singletonKey: null,
    profileId: null,
    maxConcurrency: null,
    timeoutMs: null,
  },
  {
    id: "browser",
    name: "Browser",
    description:
      "Serialized browser automation subagent that isolates web interactions and screenshots from the main conversation.",
    systemPrompt:
      "You are a browser automation subagent. Perform the requested web navigation, inspection, or form actions carefully and return a concise factual summary.",
    access: "write",
    toolFilter: ["browser"],
    builtinFilter: [],
    anchorStrategy: "singleton",
    backend: { type: "builtin" },
    builtin: true,
    enabled: true,
    singletonKey: "global:browser",
    profileId: null,
    maxConcurrency: null,
    timeoutMs: null,
  },
  {
    id: "computer_use",
    name: "Computer Use",
    description:
      "Single-instance desktop GUI control subagent serialized on the global desktop anchor.",
    systemPrompt:
      "You are the dedicated Computer Use subagent. Drive desktop applications through the computer tool, verify state transitions, and always stop the lease when finished.",
    access: "write",
    toolFilter: ["computer"],
    builtinFilter: [],
    anchorStrategy: "singleton",
    backend: { type: "builtin" },
    builtin: true,
    enabled: true,
    singletonKey: "global:desktop",
    profileId: null,
    maxConcurrency: null,
    timeoutMs: null,
  },
]);

const BUILTIN_ROLE_MAP = new Map<string, SubagentRoleProfile>(
  BUILTIN_ROLE_DEFINITIONS.map((role) => [role.id, role]),
);

function nonEmpty(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function normalizeStringArrayOrNull(value: unknown, fieldName: string): string[] | null {
  if (value === undefined || value === null) return null;
  if (!Array.isArray(value)) {
    throw new SubagentRoleError(
      SUBAGENT_ROLE_ERRORS.INVALID_PROFILE,
      `${fieldName} must be an array of strings or null.`,
      { field: fieldName },
    );
  }
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const item of value) {
    const trimmed = nonEmpty(item);
    if (!trimmed) {
      throw new SubagentRoleError(
        SUBAGENT_ROLE_ERRORS.INVALID_PROFILE,
        `${fieldName} entries must be non-empty strings.`,
        { field: fieldName },
      );
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      normalized.push(trimmed);
    }
  }
  return normalized;
}

function normalizePositiveIntOrNull(value: unknown, fieldName: string): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 1) {
    throw new SubagentRoleError(
      SUBAGENT_ROLE_ERRORS.INVALID_PROFILE,
      `${fieldName} must be a positive number or null.`,
      { field: fieldName, value },
    );
  }
  return Math.floor(value);
}

function normalizeBackend(raw: unknown): SubagentRoleBackend {
  if (!raw || typeof raw !== "object") {
    throw new SubagentRoleError(
      SUBAGENT_ROLE_ERRORS.INVALID_PROFILE,
      "backend must be an object with type 'builtin' or 'cli'.",
      { field: "backend" },
    );
  }
  const obj = raw as Record<string, unknown>;
  if (obj.type === "builtin") {
    const model = nonEmpty(obj.model);
    return model ? { type: "builtin", model } : { type: "builtin" };
  }
  if (obj.type === "cli") {
    const driverId = nonEmpty(obj.driverId);
    if (!driverId) {
      throw new SubagentRoleError(
        SUBAGENT_ROLE_ERRORS.INVALID_PROFILE,
        "CLI backend requires a non-empty driverId.",
        { field: "backend.driverId" },
      );
    }
    return { type: "cli", driverId };
  }
  throw new SubagentRoleError(
    SUBAGENT_ROLE_ERRORS.INVALID_PROFILE,
    `Unsupported subagent backend type: ${String(obj.type)}`,
    { field: "backend.type", value: obj.type },
  );
}

function cloneProfile(profile: SubagentRoleProfile): SubagentRoleProfile {
  return {
    ...profile,
    toolFilter: profile.toolFilter ? [...profile.toolFilter] : null,
    builtinFilter: profile.builtinFilter ? [...profile.builtinFilter] : null,
    backend:
      profile.backend.type === "builtin"
        ? profile.backend.model
          ? { type: "builtin", model: profile.backend.model }
          : { type: "builtin" }
        : { type: "cli", driverId: profile.backend.driverId },
  };
}

export function getBuiltinSubagentRoleProfiles(): SubagentRoleProfile[] {
  return BUILTIN_ROLE_DEFINITIONS.map(cloneProfile);
}

export function normalizeSubagentRoleProfile(
  input: SubagentRoleProfileInput | Record<string, unknown>,
): SubagentRoleProfile {
  if (!input || typeof input !== "object") {
    throw new SubagentRoleError(
      SUBAGENT_ROLE_ERRORS.INVALID_PROFILE,
      "Subagent role profile must be an object.",
    );
  }
  const raw = input as Record<string, unknown>;
  const id = nonEmpty(raw.id);
  if (!id || !VALID_ROLE_ID_RE.test(id) || FORBIDDEN_ROLE_IDS.has(id)) {
    throw new SubagentRoleError(
      SUBAGENT_ROLE_ERRORS.INVALID_PROFILE,
      `Invalid subagent role id: "${String(raw.id ?? "")}".`,
      { field: "id" },
    );
  }

  const name = nonEmpty(raw.name);
  if (!name) {
    throw new SubagentRoleError(
      SUBAGENT_ROLE_ERRORS.INVALID_PROFILE,
      "Subagent role name must be a non-empty string.",
      { field: "name" },
    );
  }

  const description = typeof raw.description === "string" ? raw.description.trim() : "";
  const systemPrompt = nonEmpty(raw.systemPrompt);
  if (!systemPrompt) {
    throw new SubagentRoleError(
      SUBAGENT_ROLE_ERRORS.INVALID_PROFILE,
      "Subagent role systemPrompt must be a non-empty string.",
      { field: "systemPrompt" },
    );
  }

  const access = raw.access as SubagentRoleAccess;
  if (!VALID_ACCESS_MODES.has(access)) {
    throw new SubagentRoleError(
      SUBAGENT_ROLE_ERRORS.INVALID_PROFILE,
      `Invalid access mode: "${String(raw.access ?? "")}". Expected "read" or "write".`,
      { field: "access" },
    );
  }

  const anchorStrategy = raw.anchorStrategy as AnchorStrategy;
  if (!VALID_ANCHOR_STRATEGIES.has(anchorStrategy)) {
    throw new SubagentRoleError(
      SUBAGENT_ROLE_ERRORS.INVALID_PROFILE,
      `Invalid anchorStrategy: "${String(raw.anchorStrategy ?? "")}".`,
      { field: "anchorStrategy" },
    );
  }

  const toolFilter = normalizeStringArrayOrNull(raw.toolFilter, "toolFilter");
  const builtinFilter = normalizeStringArrayOrNull(raw.builtinFilter, "builtinFilter");
  const backend = normalizeBackend(raw.backend);
  const enabled = raw.enabled === undefined ? true : Boolean(raw.enabled);
  const singletonKey = nonEmpty(raw.singletonKey);
  const profileId = nonEmpty(raw.profileId);
  const maxConcurrency = normalizePositiveIntOrNull(raw.maxConcurrency, "maxConcurrency");
  const timeoutMs = normalizePositiveIntOrNull(raw.timeoutMs, "timeoutMs");

  return {
    id,
    name,
    description,
    systemPrompt,
    access,
    toolFilter,
    builtinFilter,
    anchorStrategy,
    backend,
    builtin: BUILTIN_ROLE_MAP.has(id),
    enabled,
    singletonKey,
    profileId,
    maxConcurrency,
    timeoutMs,
  };
}

export interface SubagentRoleRegistryOptions {
  customizations?: Record<string, unknown> | null;
}

/**
 * Registry managing built-in default subagent role profiles merged with
 * persisted user customizations.
 */
export class SubagentRoleRegistry {
  private readonly _customizations = new Map<string, SubagentRoleProfile>();

  constructor(options: SubagentRoleRegistryOptions = {}) {
    if (options.customizations) {
      this.loadCustomizations(options.customizations);
    }
  }

  list(): SubagentRoleProfile[] {
    const result: SubagentRoleProfile[] = [];
    for (const builtin of BUILTIN_ROLE_DEFINITIONS) {
      const override = this._customizations.get(builtin.id);
      result.push(cloneProfile(override ?? builtin));
    }
    for (const [id, custom] of this._customizations.entries()) {
      if (BUILTIN_ROLE_MAP.has(id)) continue;
      result.push(cloneProfile(custom));
    }
    return result;
  }

  get(id: string): SubagentRoleProfile | null {
    const trimmed = nonEmpty(id);
    if (!trimmed) return null;
    const custom = this._customizations.get(trimmed);
    if (custom) return cloneProfile(custom);
    const builtin = BUILTIN_ROLE_MAP.get(trimmed);
    return builtin ? cloneProfile(builtin) : null;
  }

  has(id: string): boolean {
    const trimmed = nonEmpty(id);
    if (!trimmed) return false;
    return this._customizations.has(trimmed) || BUILTIN_ROLE_MAP.has(trimmed);
  }

  isCustomized(id: string): boolean {
    const trimmed = nonEmpty(id);
    if (!trimmed) return false;
    return this._customizations.has(trimmed);
  }

  upsert(input: SubagentRoleProfileInput | Record<string, unknown>): SubagentRoleProfile {
    const normalized = normalizeSubagentRoleProfile(input);
    this._customizations.set(normalized.id, normalized);
    return cloneProfile(normalized);
  }

  delete(id: string): { deleted: boolean; restoredBuiltin: boolean } {
    const trimmed = nonEmpty(id);
    if (!trimmed) {
      return { deleted: false, restoredBuiltin: false };
    }
    const isBuiltin = BUILTIN_ROLE_MAP.has(trimmed);
    const hadCustom = this._customizations.has(trimmed);
    if (isBuiltin) {
      if (!hadCustom) {
        throw new SubagentRoleError(
          SUBAGENT_ROLE_ERRORS.CANNOT_DELETE_BUILTIN,
          `Built-in role "${trimmed}" cannot be deleted.`,
          { id: trimmed },
        );
      }
      this._customizations.delete(trimmed);
      return { deleted: true, restoredBuiltin: true };
    }
    if (!hadCustom) {
      return { deleted: false, restoredBuiltin: false };
    }
    this._customizations.delete(trimmed);
    return { deleted: true, restoredBuiltin: false };
  }

  reset(id?: string | null): SubagentRoleProfile[] {
    const trimmed = nonEmpty(id);
    if (trimmed) {
      if (!BUILTIN_ROLE_MAP.has(trimmed)) {
        throw new SubagentRoleError(
          SUBAGENT_ROLE_ERRORS.ROLE_NOT_FOUND,
          `Built-in role "${trimmed}" does not exist.`,
          { id: trimmed },
        );
      }
      this._customizations.delete(trimmed);
      return this.list();
    }
    this._customizations.clear();
    return this.list();
  }

  loadCustomizations(raw: unknown): void {
    this._customizations.clear();
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
      if (!value || typeof value !== "object") continue;
      try {
        const candidate = { ...(value as Record<string, unknown>), id: (value as Record<string, unknown>).id ?? key };
        const normalized = normalizeSubagentRoleProfile(candidate);
        this._customizations.set(normalized.id, normalized);
      } catch {
        // Ignore malformed persisted entries so startup remains resilient.
      }
    }
  }

  exportCustomizations(): Record<string, SubagentRoleProfile> {
    const out: Record<string, SubagentRoleProfile> = Object.create(null);
    for (const [id, profile] of this._customizations.entries()) {
      Object.defineProperty(out, id, {
        value: cloneProfile(profile),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return out;
  }
}
