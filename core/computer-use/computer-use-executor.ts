import path from "node:path";
import { COMPUTER_USE_ERRORS, computerUseError } from "./errors.ts";
import { assertComputerUseModelSupported } from "./model-policy.ts";
import { isReadOnlyPermissionMode, normalizeSessionPermissionMode } from "../session-permission-mode.ts";

export const COMPUTER_USE_EXECUTOR_ID = "computer-use-executor";
export const COMPUTER_USE_EXECUTOR_THREAD_ID = "computer-use-executor";
export const COMPUTER_USE_EXECUTOR_LABEL = "Computer Use";

const DEFAULT_EXECUTOR_TASK_TIMEOUT_MS = 15 * 60 * 1000;

export interface ComputerUseExecutorTaskSnapshot {
  taskId: string;
  executorId: string;
  threadId: string;
  parentSessionId: string | null;
  parentSessionPath: string;
  agentId: string | null;
  summary: string;
  appId: string | null;
  appName: string | null;
  windowId: string | null;
  enqueuedAt: string;
  startedAt: string | null;
  status: "queued" | "running";
}

export interface ComputerUseExecutorStatusSnapshot {
  executorId: string;
  threadId: string;
  busy: boolean;
  activeTask: ComputerUseExecutorTaskSnapshot | null;
  queueLength: number;
  queue: Array<ComputerUseExecutorTaskSnapshot & { position: number; waitMs: number }>;
}

interface InternalExecutorTask {
  taskId: string;
  parentSessionId: string | null;
  parentSessionPath: string;
  agentId: string | null;
  summary: string;
  appId: string | null;
  appName: string | null;
  windowId: string | null;
  enqueuedAt: string;
  enqueuedMs: number;
  startedAt: string | null;
  status: "queued" | "running";
  controller: AbortController;
}

export interface ComputerUseExecutorParentContext {
  sessionId?: string | null;
  sessionPath?: string | null;
  agentId?: string | null;
  model?: unknown;
  permissionMode?: string | null;
  approvalPolicy?: string | null;
  allowHumanApproval?: boolean;
  cwd?: string | null;
  userIntentSummary?: string | null;
  explicitUserAuthorization?: string | null;
}

export interface ComputerUseExecutorDispatchParams {
  task?: string;
  appId?: string;
  appName?: string;
  windowId?: string;
  providerId?: string;
}

export interface ComputerUseExecutorDispatchResult {
  taskId: string;
  executorId: string;
  threadId: string;
  queued: boolean;
  queuePosition: number;
  status: "queued" | "running";
}

interface StoreLike {
  defer?: (taskId: string, sessionInput: unknown, meta: Record<string, unknown>) => void;
  query?: (taskId: string) => { meta?: Record<string, unknown> } | null | undefined;
  resolve?: (taskId: string, text: string) => void;
  fail?: (taskId: string, reason: string) => void;
  abort?: (taskId: string, reason: string) => void;
  _save?: () => void;
}

interface RunStoreLike {
  register?: (taskId: string, record: Record<string, unknown>) => void;
  attachSession?: (taskId: string, sessionPath: string, extra?: Record<string, unknown>) => void;
  resolve?: (taskId: string, text: string) => void;
  fail?: (taskId: string, reason: string) => void;
  abort?: (taskId: string, reason: string) => void;
}

interface HubLike {
  upsert?: (entry: Record<string, unknown>) => void;
}

interface TaskRegistryLike {
  register?: (taskId: string, record: Record<string, unknown>) => void;
  query?: (taskId: string) => { aborted?: boolean } | null | undefined;
  remove?: (taskId: string) => void;
}

export interface ComputerUseExecutorDeps {
  isSupported?: () => boolean;
  getSettings?: () => { enabled?: boolean } | null | undefined;
  getPrimaryAgentId?: () => string | null;
  getAgent?: () => { id?: string; agentDir?: string; name?: string; agentName?: string } | null;
  executeIsolated: (prompt: string, opts: Record<string, unknown>) => Promise<Record<string, unknown>>;
  getComputerHost?: () => { abortSession?: (ref: unknown) => void } | null;
  getDeferredStore?: () => StoreLike | null;
  getSubagentRunStore?: () => RunStoreLike | null;
  getActivityHub?: () => HubLike | null;
  getTaskRegistry?: () => TaskRegistryLike | null;
  setSubagentController?: (id: string, controller: AbortController) => void;
  removeSubagentController?: (id: string) => void;
  getSessionIdForPath?: (sessionPath: string) => string | null;
  getSessionPermissionMode?: (sessionPath: string) => string | null;
  emitEvent?: (event: Record<string, unknown>, sessionPath?: string | null) => void;
  now?: () => number;
  taskTimeoutMs?: number;
}

function nonEmptyText(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function summarizeTask(task: string): string {
  const firstLine = task
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean) || task.trim();
  return firstLine.length > 80 ? `${firstLine.slice(0, 80)}…` : firstLine;
}

export function buildComputerUseExecutorSystemPrompt(): string {
  return [
    "You are the dedicated single-instance Computer Use executor subagent.",
    "You alone directly drive desktop applications through the `computer` tool.",
    "Protocol:",
    "1. Call `computer` with `action: \"list_apps\"` if target identifiers are missing, then `action: \"start\"` on the target app/window.",
    "2. Call `computer` with `action: \"get_app_state\"` to inspect the live screenshot and UI elements.",
    "3. Perform targeted semantic actions (`click_element`, `type_text`, `press_key`, `scroll`, `perform_secondary_action`) with the latest `snapshotId`, then call `get_app_state` again to verify results.",
    "4. Always call `computer` with `action: \"stop\"` when finished (or before reporting failure) so the computer lease is cleanly released for the next queued task.",
    "5. Reply to the caller with a concise factual summary of what happened and any extracted information. Do not dump raw accessibility trees or base64 data.",
  ].join("\n");
}

function buildExecutorTaskPrompt(params: ComputerUseExecutorDispatchParams, parentCtx: ComputerUseExecutorParentContext): string {
  const lines = ["Execute this desktop Computer Use task using the `computer` tool:"];
  lines.push(`Task: ${String(params.task || "").trim()}`);
  if (nonEmptyText(params.appName)) lines.push(`Target App Name: ${params.appName!.trim()}`);
  if (nonEmptyText(params.appId)) lines.push(`Target App ID: ${params.appId!.trim()}`);
  if (nonEmptyText(params.windowId)) lines.push(`Target Window ID: ${params.windowId!.trim()}`);
  if (nonEmptyText(params.providerId)) lines.push(`Provider ID: ${params.providerId!.trim()}`);
  if (nonEmptyText(parentCtx.userIntentSummary)) {
    lines.push(`Parent User Intent: ${parentCtx.userIntentSummary!.trim()}`);
  }
  lines.push("Remember to release the lease with action=\"stop\" once the task finishes.");
  return lines.join("\n");
}

function matchesSessionRef(task: InternalExecutorTask, sessionRef: unknown): boolean {
  if (typeof sessionRef === "string") {
    return Boolean(sessionRef && task.parentSessionPath === sessionRef);
  }
  if (!sessionRef || typeof sessionRef !== "object") return false;
  const obj = sessionRef as Record<string, unknown>;
  const refId = nonEmptyText(obj.sessionId);
  const refPath = nonEmptyText(obj.sessionPath);
  if (refId && task.parentSessionId) return task.parentSessionId === refId;
  return Boolean(refPath && task.parentSessionPath === refPath);
}

/**
 * Dedicated fixed single-instance queued executor for desktop Computer Use tasks.
 * Main/parent sessions enqueue automation instructions via FIFO queue instead of
 * polluting the main context with screenshots or contending over desktop focus.
 */
export class ComputerUseExecutor {
  private readonly _deps: ComputerUseExecutorDeps;
  private readonly _now: () => number;
  private readonly _taskTimeoutMs: number;
  private readonly _pendingTasks: InternalExecutorTask[] = [];
  private _activeTask: InternalExecutorTask | null = null;
  private _executionTail: Promise<void> = Promise.resolve();
  private _disposed = false;

  constructor(deps: ComputerUseExecutorDeps) {
    if (!deps || typeof deps.executeIsolated !== "function") {
      throw new Error("ComputerUseExecutor requires executeIsolated");
    }
    this._deps = deps;
    this._now = deps.now || (() => Date.now());
    this._taskTimeoutMs = typeof deps.taskTimeoutMs === "number" && deps.taskTimeoutMs > 0
      ? deps.taskTimeoutMs
      : DEFAULT_EXECUTOR_TASK_TIMEOUT_MS;
  }

  getStatus(): ComputerUseExecutorStatusSnapshot {
    const now = this._now();
    return {
      executorId: COMPUTER_USE_EXECUTOR_ID,
      threadId: COMPUTER_USE_EXECUTOR_THREAD_ID,
      busy: Boolean(this._activeTask || this._pendingTasks.length > 0),
      activeTask: this._activeTask ? this._toSnapshot(this._activeTask) : null,
      queueLength: this._pendingTasks.length,
      queue: this._pendingTasks.map((task, idx) => ({
        ...this._toSnapshot(task),
        position: idx + 1,
        waitMs: Math.max(0, now - task.enqueuedMs),
      })),
    };
  }

  dispatchTask(
    parentCtx: ComputerUseExecutorParentContext = {},
    params: ComputerUseExecutorDispatchParams = {},
  ): ComputerUseExecutorDispatchResult {
    if (this._disposed) {
      throw computerUseError(COMPUTER_USE_ERRORS.QUEUE_ABORTED, "Computer Use executor is shutting down.");
    }
    if (this._deps.isSupported && this._deps.isSupported() === false) {
      throw computerUseError(COMPUTER_USE_ERRORS.DISABLED, "Computer Use is not supported on this platform.", {
        reason: "unsupported-platform",
      });
    }
    const settings = this._deps.getSettings?.() || {};
    if (settings.enabled !== true) {
      throw computerUseError(COMPUTER_USE_ERRORS.DISABLED, "Computer Use is turned off in global settings.", {
        reason: "global-disabled",
      });
    }
    const taskText = nonEmptyText(params.task);
    if (!taskText) {
      throw computerUseError(
        COMPUTER_USE_ERRORS.ACTION_BLOCKED_BY_POLICY,
        'computer({ action: "run_task" }) requires a non-empty task description.',
        { action: "run_task" },
      );
    }
    assertComputerUseModelSupported(parentCtx.model);

    const parentSessionPath = nonEmptyText(parentCtx.sessionPath);
    if (!parentSessionPath) {
      throw computerUseError(
        COMPUTER_USE_ERRORS.ACTION_BLOCKED_BY_POLICY,
        "Computer Use run_task requires an active parent session.",
        { action: "run_task" },
      );
    }
    const rawMode = parentCtx.permissionMode
      || this._deps.getSessionPermissionMode?.(parentSessionPath)
      || "operate";
    const permissionMode = normalizeSessionPermissionMode(rawMode);
    if (isReadOnlyPermissionMode(permissionMode)) {
      throw computerUseError(
        COMPUTER_USE_ERRORS.DISABLED,
        "Computer Use is unavailable in read-only sessions.",
        { reason: "read-only-session", permissionMode },
      );
    }

    const parentSessionId = nonEmptyText(parentCtx.sessionId)
      || nonEmptyText(this._deps.getSessionIdForPath?.(parentSessionPath));
    const targetAgent = this._deps.getAgent?.() || null;
    const primaryAgentId = this._deps.getPrimaryAgentId?.() || targetAgent?.id || nonEmptyText(parentCtx.agentId);
    const taskId = `computer-use-${this._now()}-${Math.random().toString(36).slice(2, 8)}`;
    const enqueuedMs = this._now();
    const enqueuedAt = new Date(enqueuedMs).toISOString();
    const taskSummary = summarizeTask(taskText);
    const controller = new AbortController();

    const task: InternalExecutorTask = {
      taskId,
      parentSessionId,
      parentSessionPath,
      agentId: primaryAgentId || null,
      summary: taskSummary,
      appId: nonEmptyText(params.appId),
      appName: nonEmptyText(params.appName),
      windowId: nonEmptyText(params.windowId),
      enqueuedAt,
      enqueuedMs,
      startedAt: null,
      status: "queued",
      controller,
    };

    const wasBusy = Boolean(this._activeTask || this._pendingTasks.length > 0);
    this._pendingTasks.push(task);
    const waitingAhead = this._pendingTasks.length - (this._activeTask ? 0 : 1);
    const queuePosition = wasBusy ? Math.max(1, waitingAhead) : 0;

    const deferredStore = this._deps.getDeferredStore?.();
    const runStore = this._deps.getSubagentRunStore?.();
    const hub = this._deps.getActivityHub?.();
    const registry = this._deps.getTaskRegistry?.();
    const parentSessionRef = parentSessionId
      ? { sessionId: parentSessionId, sessionPath: parentSessionPath }
      : parentSessionPath;

    deferredStore?.defer?.(taskId, parentSessionRef, {
      type: "subagent",
      interlude: true,
      deliveryIntent: "trigger_parent_turn",
      threadId: COMPUTER_USE_EXECUTOR_THREAD_ID,
      threadKind: "direct",
      label: COMPUTER_USE_EXECUTOR_LABEL,
      summary: taskSummary,
      requestedAgentId: primaryAgentId || null,
      requestedAgentNameSnapshot: COMPUTER_USE_EXECUTOR_LABEL,
      executorAgentId: COMPUTER_USE_EXECUTOR_ID,
      executorAgentNameSnapshot: COMPUTER_USE_EXECUTOR_LABEL,
      executorMetaVersion: 1,
    });
    runStore?.register?.(taskId, {
      parentSessionId,
      parentSessionPath,
      threadId: COMPUTER_USE_EXECUTOR_THREAD_ID,
      threadKind: "direct",
      label: COMPUTER_USE_EXECUTOR_LABEL,
      summary: taskSummary,
      requestedAgentId: primaryAgentId || null,
      requestedAgentNameSnapshot: COMPUTER_USE_EXECUTOR_LABEL,
      executorAgentId: COMPUTER_USE_EXECUTOR_ID,
      executorAgentNameSnapshot: COMPUTER_USE_EXECUTOR_LABEL,
      executorMetaVersion: 1,
    });
    hub?.upsert?.({
      id: taskId,
      kind: "subagent",
      status: wasBusy ? "queued" : "running",
      sessionId: parentSessionId,
      sessionPath: parentSessionPath,
      threadId: COMPUTER_USE_EXECUTOR_THREAD_ID,
      threadKind: "direct",
      agentId: COMPUTER_USE_EXECUTOR_ID,
      agentName: COMPUTER_USE_EXECUTOR_LABEL,
      label: COMPUTER_USE_EXECUTOR_LABEL,
      summary: taskSummary,
      startedAt: enqueuedMs,
    });
    registry?.register?.(taskId, {
      type: "subagent",
      parentSessionId,
      parentSessionPath,
      parentSessionRef: typeof parentSessionRef === "object" ? parentSessionRef : null,
      meta: {
        summary: taskSummary,
        executorAgentId: COMPUTER_USE_EXECUTOR_ID,
        executorAgentNameSnapshot: COMPUTER_USE_EXECUTOR_LABEL,
      },
    });
    this._deps.setSubagentController?.(taskId, controller);

    const runQueuedTask = async () => {
      this._removePendingTask(taskId);
      const preAborted = this._disposed || controller.signal.aborted || Boolean(registry?.query?.(taskId)?.aborted);
      if (preAborted) {
        const abortReason = "Computer Use queued task was aborted before starting.";
        deferredStore?.abort?.(taskId, abortReason);
        runStore?.abort?.(taskId, abortReason);
        hub?.upsert?.({ id: taskId, status: "aborted", finishedAt: this._now() });
        this._deps.emitEvent?.({
          type: "block_update",
          taskId,
          patch: { streamStatus: "aborted", summary: abortReason },
        }, parentSessionPath);
        this._deps.removeSubagentController?.(taskId);
        registry?.remove?.(taskId);
        return;
      }

      task.status = "running";
      task.startedAt = new Date(this._now()).toISOString();
      this._activeTask = task;
      hub?.upsert?.({ id: taskId, status: "running", startedAt: this._now() });

      const timeoutTimer = setTimeout(() => controller.abort(), this._taskTimeoutMs);
      timeoutTimer.unref?.();

      let childSessionPath: string | null = null;
      let childSessionId: string | null = null;
      const persistDir = targetAgent?.agentDir
        ? path.join(targetAgent.agentDir, "subagent-sessions", "computer-use")
        : undefined;

      try {
        const result = await this._deps.executeIsolated(buildExecutorTaskPrompt(params, parentCtx), {
          ...(primaryAgentId ? { agentId: primaryAgentId } : {}),
          ...(nonEmptyText(parentCtx.cwd) ? { cwd: parentCtx.cwd } : {}),
          parentSessionId,
          parentSessionPath,
          emitEvents: true,
          ...(persistDir ? { persist: persistDir } : {}),
          model: parentCtx.model,
          toolFilter: ["computer"],
          builtinFilter: [],
          permissionMode,
          ...(parentCtx.approvalPolicy ? { approvalPolicy: parentCtx.approvalPolicy } : {}),
          allowHumanApproval: parentCtx.allowHumanApproval !== false,
          subagentContext: true,
          isComputerUseExecutor: true,
          subagentTaskId: taskId,
          subagentThreadId: COMPUTER_USE_EXECUTOR_THREAD_ID,
          subagentThreadKind: "direct",
          systemPromptOverride: buildComputerUseExecutorSystemPrompt(),
          fileReadSessionPaths: [parentSessionPath],
          signal: controller.signal,
          onSessionReady: (sp: string, ready?: { sessionId?: string; sessionPath?: string } | null) => {
            childSessionPath = nonEmptyText(ready?.sessionPath) || nonEmptyText(sp);
            childSessionId = nonEmptyText(ready?.sessionId)
              || (childSessionPath ? nonEmptyText(this._deps.getSessionIdForPath?.(childSessionPath)) : null);
            const taskEntry = deferredStore?.query?.(taskId);
            if (taskEntry?.meta) {
              if (childSessionId) taskEntry.meta.sessionId = childSessionId;
              if (childSessionPath) taskEntry.meta.sessionPath = childSessionPath;
            }
            deferredStore?._save?.();
            if (childSessionPath) {
              runStore?.attachSession?.(taskId, childSessionPath, {
                childSessionId,
                threadId: COMPUTER_USE_EXECUTOR_THREAD_ID,
                threadKind: "direct",
                label: COMPUTER_USE_EXECUTOR_LABEL,
              });
            }
            hub?.upsert?.({
              id: taskId,
              childSessionId,
              childSessionPath,
              threadId: COMPUTER_USE_EXECUTOR_THREAD_ID,
              threadKind: "direct",
              agentId: COMPUTER_USE_EXECUTOR_ID,
              agentName: COMPUTER_USE_EXECUTOR_LABEL,
            });
            this._deps.emitEvent?.({
              type: "block_update",
              taskId,
              patch: {
                ...(childSessionId ? { sessionId: childSessionId } : {}),
                ...(childSessionPath ? { streamKey: childSessionPath } : {}),
                threadId: COMPUTER_USE_EXECUTOR_THREAD_ID,
                threadKind: "direct",
                executorAgentId: COMPUTER_USE_EXECUTOR_ID,
                executorAgentNameSnapshot: COMPUTER_USE_EXECUTOR_LABEL,
              },
            }, parentSessionPath);
          },
        });

        const wasUserAborted = Boolean(registry?.query?.(taskId)?.aborted) || result?.error === "aborted";
        if (wasUserAborted) {
          const reason = "Computer Use task aborted.";
          deferredStore?.abort?.(taskId, reason);
          runStore?.abort?.(taskId, reason);
          hub?.upsert?.({ id: taskId, status: "aborted", finishedAt: this._now() });
          this._deps.emitEvent?.({
            type: "block_update",
            taskId,
            patch: { streamStatus: "aborted", summary: reason },
          }, parentSessionPath);
          return;
        }

        const errorMsg = nonEmptyText(result?.error);
        const replyText = nonEmptyText(result?.replyText);
        if (errorMsg || !replyText) {
          const reason = errorMsg || "Computer Use task finished without output.";
          deferredStore?.fail?.(taskId, reason);
          runStore?.fail?.(taskId, reason);
          hub?.upsert?.({ id: taskId, status: "failed", finishedAt: this._now() });
          this._deps.emitEvent?.({
            type: "block_update",
            taskId,
            patch: { streamStatus: "failed", summary: reason.slice(0, 200) },
          }, parentSessionPath);
          return;
        }

        deferredStore?.resolve?.(taskId, replyText);
        runStore?.resolve?.(taskId, replyText);
        hub?.upsert?.({ id: taskId, status: "done", finishedAt: this._now() });
        this._deps.emitEvent?.({
          type: "block_update",
          taskId,
          patch: { streamStatus: "done", summary: replyText.slice(0, 200) },
        }, parentSessionPath);
      } catch (err: unknown) {
        const wasUserAborted = Boolean(registry?.query?.(taskId)?.aborted);
        const message = wasUserAborted
          ? "Computer Use task aborted."
          : err instanceof Error
            ? err.message
            : String(err);
        if (wasUserAborted) {
          deferredStore?.abort?.(taskId, message);
          runStore?.abort?.(taskId, message);
        } else {
          deferredStore?.fail?.(taskId, message);
          runStore?.fail?.(taskId, message);
        }
        hub?.upsert?.({ id: taskId, status: wasUserAborted ? "aborted" : "failed", finishedAt: this._now() });
        this._deps.emitEvent?.({
          type: "block_update",
          taskId,
          patch: { streamStatus: wasUserAborted ? "aborted" : "failed", summary: message.slice(0, 200) },
        }, parentSessionPath);
      } finally {
        clearTimeout(timeoutTimer);
        if (childSessionPath) {
          try {
            this._deps.getComputerHost?.()?.abortSession?.({
              ...(childSessionId ? { sessionId: childSessionId } : {}),
              sessionPath: childSessionPath,
              agentId: primaryAgentId || null,
            });
          } catch {
            // Best-effort cleanup so the next queued executor task starts with a clean host.
          }
        }
        if (this._activeTask?.taskId === taskId) {
          this._activeTask = null;
        }
        this._deps.removeSubagentController?.(taskId);
        registry?.remove?.(taskId);
      }
    };

    this._executionTail = this._executionTail.then(runQueuedTask, runQueuedTask);

    return {
      taskId,
      executorId: COMPUTER_USE_EXECUTOR_ID,
      threadId: COMPUTER_USE_EXECUTOR_THREAD_ID,
      queued: wasBusy,
      queuePosition,
      status: wasBusy ? "queued" : "running",
    };
  }

  abortSession(sessionRef: unknown): number {
    let abortedCount = 0;
    for (const task of [...this._pendingTasks]) {
      if (!matchesSessionRef(task, sessionRef)) continue;
      task.controller.abort();
      abortedCount += 1;
    }
    if (this._activeTask && matchesSessionRef(this._activeTask, sessionRef)) {
      this._activeTask.controller.abort();
      abortedCount += 1;
    }
    return abortedCount;
  }

  async dispose(): Promise<void> {
    this._disposed = true;
    for (const task of [...this._pendingTasks]) {
      task.controller.abort();
    }
    if (this._activeTask) {
      this._activeTask.controller.abort();
    }
    try {
      await this._executionTail;
    } catch {
      // Ignore errors during executor shutdown drain.
    }
  }

  private _removePendingTask(taskId: string): void {
    const idx = this._pendingTasks.findIndex((item) => item.taskId === taskId);
    if (idx !== -1) this._pendingTasks.splice(idx, 1);
  }

  private _toSnapshot(task: InternalExecutorTask): ComputerUseExecutorTaskSnapshot {
    return {
      taskId: task.taskId,
      executorId: COMPUTER_USE_EXECUTOR_ID,
      threadId: COMPUTER_USE_EXECUTOR_THREAD_ID,
      parentSessionId: task.parentSessionId,
      parentSessionPath: task.parentSessionPath,
      agentId: task.agentId,
      summary: task.summary,
      appId: task.appId,
      appName: task.appName,
      windowId: task.windowId,
      enqueuedAt: task.enqueuedAt,
      startedAt: task.startedAt,
      status: task.status,
    };
  }
}
