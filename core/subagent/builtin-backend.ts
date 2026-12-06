import type {
  SubagentExecutionArtifact,
  SubagentExecutionBackend,
  SubagentExecutionInput,
  SubagentExecutionResult,
  SubagentProgressListener,
} from "./execution-backend.ts";
import type { SubagentRoleProfile } from "./role-profiles.ts";

export interface BuiltinIsolatedExecutionResult {
  replyText?: string;
  error?: string | null;
  stopReason?: string | null;
  errorMessage?: string | null;
  sessionPath?: string | null;
  leafEntryId?: string | null;
  sessionFiles?: Array<Record<string, unknown>>;
  files?: Array<Record<string, unknown>>;
  toolErrors?: string[];
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
    totalTokens?: number;
  };
}

export type ExecuteIsolatedFn = (
  prompt: string,
  opts: Record<string, unknown>,
) => Promise<BuiltinIsolatedExecutionResult | undefined | null>;

export interface BuiltinSubagentBackendOptions {
  id?: string;
  executeIsolated: ExecuteIsolatedFn;
}

function nowIso(): string {
  return new Date().toISOString();
}

function extractArtifacts(result: BuiltinIsolatedExecutionResult | null | undefined): SubagentExecutionArtifact[] {
  const artifacts: SubagentExecutionArtifact[] = [];
  const rawFiles = [
    ...(Array.isArray(result?.sessionFiles) ? result.sessionFiles : []),
    ...(Array.isArray(result?.files) ? result.files : []),
  ];
  for (const item of rawFiles) {
    if (!item || typeof item !== "object") continue;
    const filePath =
      (typeof item.filePath === "string" && item.filePath)
      || (typeof item.path === "string" && item.path)
      || (typeof item.realPath === "string" && item.realPath)
      || null;
    const label =
      (typeof item.label === "string" && item.label)
      || (typeof item.displayName === "string" && item.displayName)
      || (typeof item.filename === "string" && item.filename)
      || (typeof item.name === "string" && item.name)
      || filePath
      || "artifact";
    artifacts.push({
      kind: "file",
      label,
      path: filePath,
    });
  }
  return artifacts;
}

/**
 * Built-in SubagentExecutionBackend backed by SessionCoordinator.executeIsolated().
 * Bridges the decoupled execution-backend contract to OpenKatsura's native isolated LLM runtime.
 */
export class BuiltinSubagentExecutionBackend implements SubagentExecutionBackend {
  readonly id: string;
  readonly type = "builtin" as const;
  private readonly _executeIsolated: ExecuteIsolatedFn;

  constructor(options: BuiltinSubagentBackendOptions) {
    if (!options || typeof options.executeIsolated !== "function") {
      throw new Error("BuiltinSubagentExecutionBackend requires an executeIsolated function.");
    }
    const id = typeof options.id === "string" && options.id.trim() ? options.id.trim() : "builtin";
    this.id = id;
    this._executeIsolated = options.executeIsolated;
  }

  supports(role: SubagentRoleProfile): boolean {
    return role.backend.type === "builtin";
  }

  async execute(
    input: SubagentExecutionInput,
    onProgress?: SubagentProgressListener,
  ): Promise<SubagentExecutionResult> {
    const startedAt = Date.now();
    const taskId = input.taskId || `subagent-${startedAt}`;
    onProgress?.({
      type: "started",
      taskId,
      roleId: input.role.id,
      anchorKey: input.anchorKey,
      timestamp: nowIso(),
    });

    const extraIsolatedOpts =
      input.metadata && typeof input.metadata.isolatedOpts === "object" && input.metadata.isolatedOpts !== null
        ? (input.metadata.isolatedOpts as Record<string, unknown>)
        : {};

    const mergedOpts: Record<string, unknown> = {
      ...extraIsolatedOpts,
      ...(input.agentId !== undefined ? { agentId: input.agentId || undefined } : {}),
      ...(input.cwd ? { cwd: input.cwd } : {}),
      ...(input.parentSessionPath ? { parentSessionPath: input.parentSessionPath } : {}),
      ...(input.approvalSessionPath ? { approvalSessionPath: input.approvalSessionPath } : {}),
      ...(input.signal ? { signal: input.signal } : {}),
    };

    try {
      const rawResult = await this._executeIsolated(input.prompt, mergedOpts);
      const durationMs = Date.now() - startedAt;
      const artifacts = extractArtifacts(rawResult);
      const summary =
        typeof rawResult?.replyText === "string" && rawResult.replyText.trim()
          ? rawResult.replyText.trim()
          : "";
      const hasError = Boolean(
        rawResult?.error
        || (rawResult?.stopReason && rawResult.stopReason !== "stop"),
      );

      if (input.signal?.aborted) {
        onProgress?.({
          type: "aborted",
          taskId,
          reason: "aborted",
          timestamp: nowIso(),
        });
        return {
          status: "aborted",
          summary,
          artifacts,
          error: rawResult?.error || "aborted",
          durationMs,
          usage: rawResult?.usage,
          metadata: { rawResult: rawResult ?? null },
        };
      }

      if (hasError) {
        const errorMsg =
          rawResult?.errorMessage
          || rawResult?.error
          || (rawResult?.stopReason ? `stopReason: ${rawResult.stopReason}` : "Subagent execution failed");
        onProgress?.({
          type: "failed",
          taskId,
          reason: String(errorMsg),
          timestamp: nowIso(),
        });
        return {
          status: "failed",
          summary,
          artifacts,
          error: String(errorMsg),
          durationMs,
          usage: rawResult?.usage,
          metadata: { rawResult: rawResult ?? null },
        };
      }

      onProgress?.({
        type: "completed",
        taskId,
        summary,
        timestamp: nowIso(),
      });
      return {
        status: "completed",
        summary,
        artifacts,
        durationMs,
        usage: rawResult?.usage,
        metadata: { rawResult: rawResult ?? null },
      };
    } catch (err) {
      const isAborted = input.signal?.aborted || (err instanceof Error && err.name === "AbortError");
      const reason = err instanceof Error ? err.message : String(err);
      onProgress?.({
        type: isAborted ? "aborted" : "failed",
        taskId,
        reason,
        timestamp: nowIso(),
      });
      throw err;
    }
  }
}
