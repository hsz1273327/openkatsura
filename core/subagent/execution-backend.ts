import type { HeadlessCliDriverSpec } from "./headless-cli-driver.ts";
import type { SubagentRoleProfile } from "./role-profiles.ts";

export const SUBAGENT_BACKEND_ERRORS = Object.freeze({
  BACKEND_NOT_FOUND: "BACKEND_NOT_FOUND",
  DUPLICATE_BACKEND: "DUPLICATE_BACKEND",
  INVALID_BACKEND: "INVALID_BACKEND",
} as const);

export type SubagentBackendErrorCode =
  (typeof SUBAGENT_BACKEND_ERRORS)[keyof typeof SUBAGENT_BACKEND_ERRORS];

export class SubagentBackendError extends Error {
  readonly code: SubagentBackendErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(
    code: SubagentBackendErrorCode,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "SubagentBackendError";
    this.code = code;
    if (details) this.details = details;
  }
}

export interface SubagentExecutionInput {
  taskId?: string;
  role: SubagentRoleProfile;
  prompt: string;
  cwd?: string | null;
  anchorKey: string;
  signal?: AbortSignal | null;
  timeoutMs?: number;
  approvalSessionPath?: string | null;
  parentSessionId?: string | null;
  parentSessionPath?: string | null;
  agentId?: string | null;
  metadata?: Record<string, unknown>;
}

export type SubagentArtifactKind = "file" | "diff" | "log" | "json" | "text" | "url";

export interface SubagentExecutionArtifact {
  kind: SubagentArtifactKind;
  label: string;
  path?: string | null;
  content?: string | null;
  mimeType?: string | null;
  metadata?: Record<string, unknown>;
}

export type SubagentProgressEvent =
  | {
      type: "started";
      taskId: string;
      roleId: string;
      anchorKey: string;
      timestamp: string;
    }
  | {
      type: "status";
      taskId: string;
      message: string;
      timestamp: string;
    }
  | {
      type: "tool_call";
      taskId: string;
      toolName: string;
      summary?: string;
      timestamp: string;
    }
  | {
      type: "tool_result";
      taskId: string;
      toolName: string;
      ok: boolean;
      summary?: string;
      timestamp: string;
    }
  | {
      type: "delta";
      taskId: string;
      text: string;
      timestamp: string;
    }
  | {
      type: "artifact";
      taskId: string;
      artifact: SubagentExecutionArtifact;
      timestamp: string;
    }
  | {
      type: "warning";
      taskId: string;
      message: string;
      timestamp: string;
    }
  | {
      type: "completed";
      taskId: string;
      summary: string;
      timestamp: string;
    }
  | {
      type: "failed" | "aborted";
      taskId: string;
      reason: string;
      timestamp: string;
    };

export interface SubagentExecutionUsage {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
}

export type SubagentExecutionStatus = "completed" | "failed" | "aborted" | "timeout";

export interface SubagentExecutionResult {
  status: SubagentExecutionStatus;
  summary: string;
  artifacts: SubagentExecutionArtifact[];
  error?: string | null;
  durationMs?: number;
  usage?: SubagentExecutionUsage;
  metadata?: Record<string, unknown>;
}

export type SubagentProgressListener = (event: SubagentProgressEvent) => void;

export interface SubagentBackendDescriptor {
  id: string;
  type: "builtin" | "cli";
  driverId: string | null;
  name: string;
  description?: string;
  pluginId: string | null;
  command?: string;
  outputParser?: string;
  hasHealthCheck?: boolean;
}

/**
 * Decoupled execution backend contract shared by built-in isolated LLM subagent runs
 * and external headless CLI drivers (Milestone #4).
 */
export interface SubagentExecutionBackend {
  readonly id: string;
  readonly type: "builtin" | "cli";
  readonly driverId?: string;
  readonly name?: string;
  readonly description?: string;
  readonly pluginId?: string | null;
  readonly driver?: HeadlessCliDriverSpec | null;
  supports(role: SubagentRoleProfile): boolean;
  execute(
    input: SubagentExecutionInput,
    onProgress?: SubagentProgressListener,
  ): Promise<SubagentExecutionResult>;
}

/**
 * Registry resolving role profiles to their matching SubagentExecutionBackend.
 */
export class SubagentBackendRegistry {
  private readonly _backends = new Map<string, SubagentExecutionBackend>();

  register(backend: SubagentExecutionBackend): void {
    if (!backend || typeof backend !== "object") {
      throw new SubagentBackendError(
        SUBAGENT_BACKEND_ERRORS.INVALID_BACKEND,
        "SubagentExecutionBackend must be an object.",
      );
    }
    const rawId = backend.id;
    const id = typeof rawId === "string" ? rawId.trim() : "";
    if (!id || rawId !== id) {
      throw new SubagentBackendError(
        SUBAGENT_BACKEND_ERRORS.INVALID_BACKEND,
        "SubagentExecutionBackend requires a normalized non-empty id without leading or trailing whitespace.",
        { id: rawId },
      );
    }
    if (backend.type !== "builtin" && backend.type !== "cli") {
      throw new SubagentBackendError(
        SUBAGENT_BACKEND_ERRORS.INVALID_BACKEND,
        `SubagentExecutionBackend "${id}" must have type "builtin" or "cli".`,
        { id, type: (backend as { type?: unknown }).type },
      );
    }
    if (backend.type === "cli") {
      const rawDriverId = backend.driverId;
      const driverId = typeof rawDriverId === "string" ? rawDriverId.trim() : "";
      if (!driverId || rawDriverId !== driverId) {
        throw new SubagentBackendError(
          SUBAGENT_BACKEND_ERRORS.INVALID_BACKEND,
          `CLI SubagentExecutionBackend "${id}" requires a normalized non-empty driverId without leading or trailing whitespace.`,
          { id, driverId: rawDriverId },
        );
      }
    }
    if (typeof backend.supports !== "function" || typeof backend.execute !== "function") {
      throw new SubagentBackendError(
        SUBAGENT_BACKEND_ERRORS.INVALID_BACKEND,
        `SubagentExecutionBackend "${id}" must implement supports() and execute() methods.`,
        { id },
      );
    }
    if (this._backends.has(id)) {
      throw new SubagentBackendError(
        SUBAGENT_BACKEND_ERRORS.DUPLICATE_BACKEND,
        `SubagentExecutionBackend "${id}" is already registered.`,
        { id },
      );
    }
    this._backends.set(id, backend);
  }

  unregister(id: string): boolean {
    return this._backends.delete(id);
  }

  unregisterByPlugin(pluginId: string): string[] {
    const normalized = typeof pluginId === "string" ? pluginId.trim() : "";
    if (!normalized) return [];
    const removed: string[] = [];
    for (const [id, backend] of this._backends.entries()) {
      if (backend.pluginId === normalized) {
        this._backends.delete(id);
        removed.push(id);
      }
    }
    return removed;
  }

  get(id: string): SubagentExecutionBackend | null {
    return this._backends.get(id) ?? null;
  }

  list(): SubagentExecutionBackend[] {
    return [...this._backends.values()];
  }

  describeAll(): SubagentBackendDescriptor[] {
    return [...this._backends.values()].map((backend) => ({
      id: backend.id,
      type: backend.type,
      driverId: backend.driverId ?? null,
      name: backend.name || backend.driver?.name || (backend.type === "builtin" ? "Built-in Pi (Server Bundled)" : backend.id),
      ...(backend.description || backend.driver?.description
        ? { description: backend.description || backend.driver?.description }
        : {}),
      pluginId: backend.pluginId ?? backend.driver?.pluginId ?? null,
      ...(backend.driver?.command ? { command: backend.driver.command } : {}),
      ...(backend.driver?.outputParser ? { outputParser: backend.driver.outputParser } : {}),
      ...(backend.driver ? { hasHealthCheck: Boolean(backend.driver.healthCheck) } : {}),
    }));
  }

  resolveForRole(role: SubagentRoleProfile): SubagentExecutionBackend {
    for (const backend of this._backends.values()) {
      if (backend.type !== role.backend.type) continue;
      if (backend.supports(role)) return backend;
    }
    throw new SubagentBackendError(
      SUBAGENT_BACKEND_ERRORS.BACKEND_NOT_FOUND,
      role.backend.type === "cli"
        ? `No CLI subagent execution backend registered for driver "${role.backend.driverId}".`
        : `No built-in subagent execution backend registered for role "${role.id}".`,
      { roleId: role.id, backend: role.backend },
    );
  }

  async execute(
    input: SubagentExecutionInput,
    onProgress?: SubagentProgressListener,
  ): Promise<SubagentExecutionResult> {
    const backend = this.resolveForRole(input.role);
    return await backend.execute(input, onProgress);
  }
}
