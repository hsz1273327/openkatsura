/**
 * Event-Driven Issue-to-Subagent Dispatcher (`core/tracker/dispatcher.ts`)
 *
 * Watches bound WorkTrackers (local, GitHub, Gitea, or any plugin adapter) via
 * polling or webhook events, maps issue labels (`agent:ready`, `role:*`) to
 * Milestone #3's `SubagentRoleRegistry` + `AnchorQueueScheduler` + Milestone #4's
 * `SubagentBackendRegistry`, and writes structured summaries, diagnostics, and
 * preview artifacts back to the originating issue with label transitions:
 *   agent:ready -> agent:in-progress -> agent:needs-review (or agent:failed)
 */
import crypto from "node:crypto";
import { createModuleLogger } from "../../lib/debug-log.ts";
import {
  resolveAnchorKey,
  type AnchorQueueScheduler,
  type SubagentBackendRegistry,
  type SubagentExecutionArtifact,
  type SubagentExecutionResult,
  type SubagentRoleProfile,
  type SubagentRoleRegistry,
} from "../subagent/index.ts";
import type { WorkTrackerRegistry } from "./registry.ts";
import type {
  WorkTrackerBinding,
  WorkTrackerChangeEvent,
  WorkTrackerIssue,
} from "./types.ts";

const log = createModuleLogger("tracker-dispatcher");

export const DEFAULT_DISPATCHER_LABELS = Object.freeze({
  ready: "agent:ready",
  inProgress: "agent:in-progress",
  needsReview: "agent:needs-review",
  failed: "agent:failed",
  rolePrefix: "role:",
});

export interface WorkTrackerDispatcherLabels {
  ready: string;
  inProgress: string;
  needsReview: string;
  failed: string;
  rolePrefix: string;
}

export interface WorkTrackerDispatchRun {
  runId: string;
  bindingId: string;
  adapterId: string;
  issueId: string;
  issueNumber: number;
  issueTitle: string;
  roleId: string;
  backendId: string;
  anchorKey: string;
  trigger: "poll" | "webhook" | "manual" | "human_reply";
  status: "queued" | "running" | "completed" | "failed";
  attempts: number;
  startedAt: string;
  finishedAt?: string;
  durationMs?: number;
  summary?: string;
  error?: string;
  artifactsCount: number;
}

export interface WorkTrackerDispatcherOptions {
  registry: WorkTrackerRegistry;
  roleRegistry: SubagentRoleRegistry;
  backendRegistry: SubagentBackendRegistry;
  anchorQueueScheduler: AnchorQueueScheduler;
  labels?: Partial<WorkTrackerDispatcherLabels>;
  maxRetries?: number;
  baseBackoffMs?: number;
  maxRunsHistory?: number;
  botAuthors?: string[];
  /** Optional hook for Milestone #49 worktree isolation: returns a working directory & anchor override. */
  prepareWorkspace?: (input: {
    binding: WorkTrackerBinding;
    issue: WorkTrackerIssue;
    role: SubagentRoleProfile;
  }) => Promise<{ cwd?: string | null; anchorKey?: string | null; cleanup?: () => Promise<void> | void } | null>;
  sleep?: (ms: number) => Promise<void>;
}

export interface ManualDispatchOptions {
  bindingId: string;
  issueId: string;
  roleId?: string;
  trigger?: "poll" | "webhook" | "manual" | "human_reply";
  triggerComment?: string;
  force?: boolean;
}

export class WorkTrackerDispatcher {
  private readonly _registry: WorkTrackerRegistry;
  private readonly _roleRegistry: SubagentRoleRegistry;
  private readonly _backendRegistry: SubagentBackendRegistry;
  private readonly _scheduler: AnchorQueueScheduler;
  private readonly _labels: WorkTrackerDispatcherLabels;
  private readonly _maxRetries: number;
  private readonly _baseBackoffMs: number;
  private readonly _maxRunsHistory: number;
  private readonly _botAuthors: Set<string>;
  private readonly _prepareWorkspace?: WorkTrackerDispatcherOptions["prepareWorkspace"];
  private readonly _sleep: (ms: number) => Promise<void>;

  private readonly _cursors = new Map<string, string>();
  private readonly _inFlight = new Set<string>();
  private readonly _processedSignatures = new Map<string, string>();
  private readonly _processedEventIds = new Set<string>();
  private readonly _pausedBindings = new Set<string>();
  private readonly _runs: WorkTrackerDispatchRun[] = [];
  private _globallyPaused = false;
  private _pollInProgress = false;
  private _pollTimer: ReturnType<typeof setInterval> | null = null;
  private _pollIntervalMs: number | null = null;

  constructor(opts: WorkTrackerDispatcherOptions) {
    this._registry = opts.registry;
    this._roleRegistry = opts.roleRegistry;
    this._backendRegistry = opts.backendRegistry;
    this._scheduler = opts.anchorQueueScheduler;
    this._labels = { ...DEFAULT_DISPATCHER_LABELS, ...(opts.labels || {}) };
    this._maxRetries = Math.max(0, opts.maxRetries ?? 2);
    this._baseBackoffMs = Math.max(0, opts.baseBackoffMs ?? 250);
    this._maxRunsHistory = Math.max(20, opts.maxRunsHistory ?? 200);
    this._botAuthors = new Set(
      (opts.botAuthors || ["openkatsura", "katsura-bot"]).map((a) => a.toLowerCase()),
    );
    this._prepareWorkspace = opts.prepareWorkspace;
    this._sleep = opts.sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  // ── Lifecycle & Controls ────────────────────────────────────────────────────

  startPolling(intervalMs = 30_000): void {
    this.stopPolling();
    const safeMs = Math.max(1000, Number(intervalMs) || 30_000);
    this._pollIntervalMs = safeMs;
    this._pollTimer = setInterval(() => {
      void this.pollAll().catch((err: unknown) => {
        log.warn(`pollAll failed: ${err instanceof Error ? err.message : String(err)}`);
      });
    }, safeMs);
    if (typeof this._pollTimer.unref === "function") {
      this._pollTimer.unref();
    }
  }

  stopPolling(): void {
    if (this._pollTimer) {
      clearInterval(this._pollTimer);
      this._pollTimer = null;
    }
    this._pollIntervalMs = null;
  }

  pause(bindingId?: string): void {
    if (bindingId) {
      this._pausedBindings.add(bindingId);
    } else {
      this._globallyPaused = true;
    }
  }

  resume(bindingId?: string): void {
    if (bindingId) {
      this._pausedBindings.delete(bindingId);
    } else {
      this._globallyPaused = false;
    }
  }

  isPaused(bindingId?: string): boolean {
    if (this._globallyPaused) return true;
    if (bindingId && this._pausedBindings.has(bindingId)) return true;
    return false;
  }

  getStatus(): {
    globallyPaused: boolean;
    pausedBindings: string[];
    pollingIntervalMs: number | null;
    inFlightCount: number;
    inFlightKeys: string[];
    cursors: Record<string, string>;
  } {
    const cursors: Record<string, string> = {};
    for (const [k, v] of this._cursors.entries()) cursors[k] = v;
    return {
      globallyPaused: this._globallyPaused,
      pausedBindings: [...this._pausedBindings],
      pollingIntervalMs: this._pollIntervalMs,
      inFlightCount: this._inFlight.size,
      inFlightKeys: [...this._inFlight],
      cursors,
    };
  }

  listRuns(limit = 50): WorkTrackerDispatchRun[] {
    const n = Math.max(1, Math.min(this._maxRunsHistory, Number(limit) || 50));
    return this._runs.slice(-n).reverse().map((r) => ({ ...r }));
  }

  // ── Polling & Webhook Entrypoints ───────────────────────────────────────────

  async pollAll(): Promise<WorkTrackerDispatchRun[]> {
    if (this._globallyPaused || this._pollInProgress) return [];
    this._pollInProgress = true;
    try {
      const bindings = this._registry.listBindings().filter((b) => b.enabled && !this._pausedBindings.has(b.id));
      const allRuns: WorkTrackerDispatchRun[] = [];
      for (const binding of bindings) {
        const runs = await this.pollBinding(binding.id);
        allRuns.push(...runs);
      }
      return allRuns;
    } finally {
      this._pollInProgress = false;
    }
  }

  async pollBinding(bindingId: string): Promise<WorkTrackerDispatchRun[]> {
    if (this.isPaused(bindingId)) return [];
    const { binding, adapter, context } = this._registry.resolveExecution(bindingId);
    if (!binding.enabled) return [];

    const runs: WorkTrackerDispatchRun[] = [];

    // 1. If adapter supports watchChanges, process incremental events (including human comment replies)
    if (typeof adapter.watchChanges === "function") {
      const prevCursor = this._cursors.get(binding.id) || null;
      const watched = await adapter.watchChanges(binding, prevCursor, context);
      if (watched.nextCursor) {
        this._cursors.set(binding.id, watched.nextCursor);
      }
      for (const event of watched.events || []) {
        const run = await this.handleEvent(event);
        if (run) runs.push(run);
      }
    }

    // 2. Also scan open issues carrying the ready label (catches initial backlog & adapters without watchChanges)
    const readyIssues = await adapter.listIssues(
      binding,
      { state: "open", labels: [this._labels.ready] },
      context,
    );
    for (const issue of readyIssues) {
      const run = await this._maybeDispatchIssue(binding, issue, "poll");
      if (run) runs.push(run);
    }

    return runs;
  }

  async handleEvent(event: WorkTrackerChangeEvent): Promise<WorkTrackerDispatchRun | null> {
    if (!event?.bindingId || !event.issueId) return null;
    if (this.isPaused(event.bindingId)) return null;

    if (event.id && this._processedEventIds.has(event.id)) {
      return null;
    }

    const { binding, adapter, context } = this._registry.resolveExecution(event.bindingId);
    if (!binding.enabled) return null;

    const issue = event.issue || (await adapter.getIssue(binding, event.issueId, context));
    if (!issue || issue.state !== "open") return null;

    if (event.kind === "issue_commented" && event.comment) {
      const author = String(event.comment.author || "").trim().toLowerCase();
      if (this._botAuthors.has(author)) {
        this._markEventProcessed(event.id);
        return null;
      }
      const isTrackedByAgent =
        issue.labels.includes(this._labels.needsReview)
        || issue.labels.includes(this._labels.inProgress)
        || issue.labels.includes(this._labels.ready);
      if (!isTrackedByAgent) {
        this._markEventProcessed(event.id);
        return null;
      }
      this._markEventProcessed(event.id);
      return this.dispatchIssue({
        bindingId: binding.id,
        issueId: issue.id,
        trigger: "human_reply",
        triggerComment: event.comment.body,
        force: true,
      });
    }

    if (issue.labels.includes(this._labels.ready)) {
      this._markEventProcessed(event.id);
      return this._maybeDispatchIssue(binding, issue, "webhook");
    }

    this._markEventProcessed(event.id);
    return null;
  }

  async dispatchIssue(options: ManualDispatchOptions): Promise<WorkTrackerDispatchRun | null> {
    const { binding, adapter, context } = this._registry.resolveExecution(options.bindingId);
    const issue = await adapter.getIssue(binding, options.issueId, context);
    if (!issue) {
      throw new Error(`Issue "${options.issueId}" not found in binding "${options.bindingId}".`);
    }
    return this._executeDispatch(binding, issue, options.trigger || "manual", {
      roleIdOverride: options.roleId,
      triggerComment: options.triggerComment,
      force: options.force ?? true,
    });
  }

  // ── Internal Dispatch & Write-Back ──────────────────────────────────────────

  private async _maybeDispatchIssue(
    binding: WorkTrackerBinding,
    issue: WorkTrackerIssue,
    trigger: "poll" | "webhook",
  ): Promise<WorkTrackerDispatchRun | null> {
    if (issue.state !== "open") return null;
    if (!issue.labels.includes(this._labels.ready)) return null;
    if (issue.labels.includes(this._labels.inProgress)) return null;

    const dedupeKey = `${binding.id}:${issue.id}`;
    const signature = `${issue.updatedAt}|${issue.labels.join(",")}`;
    if (this._inFlight.has(dedupeKey)) return null;
    if (this._processedSignatures.get(dedupeKey) === signature) return null;

    return this._executeDispatch(binding, issue, trigger, { force: false });
  }

  private async _executeDispatch(
    binding: WorkTrackerBinding,
    issue: WorkTrackerIssue,
    trigger: "poll" | "webhook" | "manual" | "human_reply",
    opts: { roleIdOverride?: string; triggerComment?: string; force: boolean },
  ): Promise<WorkTrackerDispatchRun | null> {
    if (issue.state !== "open") {
      throw new Error(`Cannot dispatch closed issue "${issue.id}".`);
    }
    if (!opts.force && issue.labels.includes(this._labels.inProgress)) {
      return null;
    }
    const dedupeKey = `${binding.id}:${issue.id}`;
    if (this._inFlight.has(dedupeKey)) return null;
    this._inFlight.add(dedupeKey);

    const { adapter, context } = this._registry.resolveExecution(binding.id);
    const role = this._resolveRoleForIssue(issue, opts.roleIdOverride);
    const backend = this._backendRegistry.resolveForRole(role);

    const startedAt = new Date().toISOString();
    const startMs = Date.now();
    const run: WorkTrackerDispatchRun = {
      runId: `run_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`,
      bindingId: binding.id,
      adapterId: binding.adapterId,
      issueId: issue.id,
      issueNumber: issue.number,
      issueTitle: issue.title,
      roleId: role.id,
      backendId: backend.id,
      anchorKey: "",
      trigger,
      status: "queued",
      attempts: 0,
      startedAt,
      artifactsCount: 0,
    };
    this._recordRun(run);

    let preparedWorkspace: { cwd?: string | null; anchorKey?: string | null; cleanup?: () => Promise<void> | void } | null = null;
    try {
      // Transition labels: remove ready/failed, add in-progress
      await this._safeRemoveLabels(adapter, binding, issue.id, [this._labels.ready, this._labels.failed], context);
      await this._safeAddLabels(adapter, binding, issue.id, [this._labels.inProgress], context);

      if (this._prepareWorkspace) {
        preparedWorkspace = await this._prepareWorkspace({ binding, issue, role });
      }
      const cwd = preparedWorkspace?.cwd || binding.projectKey;
      const resolvedAnchor = await resolveAnchorKey({
        strategy: role.anchorStrategy,
        cwd,
        worktreePath: preparedWorkspace?.cwd || null,
        singletonKey: role.singletonKey,
        profileId: role.profileId,
      });
      const anchorKey = preparedWorkspace?.anchorKey || resolvedAnchor.anchorKey;
      const anchorPolicy = preparedWorkspace?.anchorKey ? "keyed" : resolvedAnchor.policy;
      run.anchorKey = anchorKey;

      const prompt = buildIssuePrompt(binding, issue, role, opts.triggerComment);
      let execResult: SubagentExecutionResult | null = null;
      let lastError: Error | null = null;

      for (let attempt = 1; attempt <= this._maxRetries + 1; attempt++) {
        run.attempts = attempt;
        try {
          execResult = await this._scheduler.schedule(
            {
              policy: anchorPolicy,
              anchorKey,
              taskId: `${run.runId}-a${attempt}`,
              label: `${binding.displayName} #${issue.number}`,
              role: role.id,
              maxConcurrency: role.maxConcurrency ?? undefined,
            },
            async ({ signal }) => {
              run.status = "running";
              return await backend.execute({
                taskId: run.runId,
                role,
                prompt,
                cwd,
                anchorKey,
                signal,
                metadata: {
                  bindingId: binding.id,
                  adapterId: binding.adapterId,
                  issueId: issue.id,
                  issueNumber: issue.number,
                  trigger,
                },
              });
            },
          );
          if (execResult.status === "completed") {
            lastError = null;
            break;
          }
          lastError = new Error(execResult.error || `Subagent finished with status "${execResult.status}"`);
        } catch (err: unknown) {
          lastError = err instanceof Error ? err : new Error(String(err));
        }

        if (attempt <= this._maxRetries) {
          const backoffMs = this._baseBackoffMs * Math.pow(2, attempt - 1);
          if (backoffMs > 0) await this._sleep(backoffMs);
        }
      }

      const durationMs = Math.max(0, Date.now() - startMs);
      run.durationMs = durationMs;
      run.finishedAt = new Date().toISOString();

      if (execResult && execResult.status === "completed") {
        run.status = "completed";
        run.summary = execResult.summary;
        const artifacts = Array.isArray(execResult.artifacts) ? execResult.artifacts : [];
        run.artifactsCount = artifacts.length;

        for (const art of artifacts) {
          await this._attachSubagentArtifact(adapter, binding, issue.id, art, context);
        }

        const prUrl = typeof execResult.metadata?.prUrl === "string" ? execResult.metadata.prUrl : undefined;
        const commentBody = formatSuccessComment(run, execResult, prUrl);
        await this._safeAddComment(adapter, binding, issue.id, commentBody, context);
        await this._safeRemoveLabels(adapter, binding, issue.id, [this._labels.inProgress], context);
        await this._safeAddLabels(adapter, binding, issue.id, [this._labels.needsReview], context);
      } else {
        const errMsg = lastError?.message || "Unknown subagent execution error";
        run.status = "failed";
        run.error = errMsg;
        const commentBody = formatFailureComment(run, errMsg);
        await this._safeAddComment(adapter, binding, issue.id, commentBody, context);
        await this._safeRemoveLabels(adapter, binding, issue.id, [this._labels.inProgress], context);
        await this._safeAddLabels(adapter, binding, issue.id, [this._labels.failed], context);
      }

      const latest = await adapter.getIssue(binding, issue.id, context).catch(() => null);
      const sigSource = latest || issue;
      this._processedSignatures.set(dedupeKey, `${sigSource.updatedAt}|${sigSource.labels.join(",")}`);
      if (this._processedSignatures.size > 500) {
        const firstKey = this._processedSignatures.keys().next().value;
        if (firstKey) this._processedSignatures.delete(firstKey);
      }

      return { ...run };
    } finally {
      if (preparedWorkspace?.cleanup) {
        try {
          await preparedWorkspace.cleanup();
        } catch (cleanupErr: unknown) {
          log.warn(`workspace cleanup failed for ${dedupeKey}: ${cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr)}`);
        }
      }
      this._inFlight.delete(dedupeKey);
    }
  }

  private _resolveRoleForIssue(issue: WorkTrackerIssue, overrideRoleId?: string): SubagentRoleProfile {
    if (overrideRoleId) {
      const explicit = this._roleRegistry.get(overrideRoleId);
      if (explicit) return explicit;
    }
    for (const label of issue.labels) {
      if (label.startsWith(this._labels.rolePrefix)) {
        const candidateId = label.slice(this._labels.rolePrefix.length).trim();
        if (candidateId) {
          const matched = this._roleRegistry.get(candidateId);
          if (matched) return matched;
        }
      }
    }
    return this._roleRegistry.get("coding") || this._roleRegistry.list()[0];
  }

  private async _attachSubagentArtifact(
    adapter: ReturnType<WorkTrackerRegistry["resolveExecution"]>["adapter"],
    binding: WorkTrackerBinding,
    issueId: string,
    art: SubagentExecutionArtifact,
    context: ReturnType<WorkTrackerRegistry["resolveExecution"]>["context"],
  ): Promise<void> {
    const mimeType = art.mimeType || (art.kind === "json" ? "application/json" : "text/plain");
    const isUrl = art.kind === "url" && typeof art.content === "string";
    await adapter.attachArtifact(
      binding,
      issueId,
      {
        name: art.label || `${art.kind}-artifact`,
        mimeType,
        ...(art.path ? { filePath: art.path } : {}),
        ...(isUrl ? { url: art.content || undefined } : {}),
        ...(!art.path && !isUrl && art.content
          ? { contentBase64: Buffer.from(art.content, "utf-8").toString("base64") }
          : {}),
        summary: `Kind: ${art.kind}`,
      },
      context,
    );
  }

  private async _safeAddComment(
    adapter: ReturnType<WorkTrackerRegistry["resolveExecution"]>["adapter"],
    binding: WorkTrackerBinding,
    issueId: string,
    body: string,
    context: ReturnType<WorkTrackerRegistry["resolveExecution"]>["context"],
  ): Promise<void> {
    try {
      await adapter.addComment(binding, issueId, body, context);
    } catch (err: unknown) {
      log.warn(`addComment failed on ${binding.id}#${issueId}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private async _safeAddLabels(
    adapter: ReturnType<WorkTrackerRegistry["resolveExecution"]>["adapter"],
    binding: WorkTrackerBinding,
    issueId: string,
    labels: string[],
    context: ReturnType<WorkTrackerRegistry["resolveExecution"]>["context"],
  ): Promise<void> {
    if (labels.length === 0) return;
    try {
      await adapter.addLabels(binding, issueId, labels, context);
    } catch (err: unknown) {
      log.warn(`addLabels failed on ${binding.id}#${issueId}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private async _safeRemoveLabels(
    adapter: ReturnType<WorkTrackerRegistry["resolveExecution"]>["adapter"],
    binding: WorkTrackerBinding,
    issueId: string,
    labels: string[],
    context: ReturnType<WorkTrackerRegistry["resolveExecution"]>["context"],
  ): Promise<void> {
    if (labels.length === 0) return;
    try {
      await adapter.removeLabels(binding, issueId, labels, context);
    } catch (err: unknown) {
      log.warn(`removeLabels failed on ${binding.id}#${issueId}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private _markEventProcessed(eventId: string | undefined): void {
    if (!eventId) return;
    this._processedEventIds.add(eventId);
    if (this._processedEventIds.size > 1000) {
      const first = this._processedEventIds.values().next().value;
      if (first) this._processedEventIds.delete(first);
    }
  }

  private _recordRun(run: WorkTrackerDispatchRun): void {
    this._runs.push(run);
    if (this._runs.length > this._maxRunsHistory) {
      this._runs.splice(0, this._runs.length - this._maxRunsHistory);
    }
  }
}

function buildIssuePrompt(
  binding: WorkTrackerBinding,
  issue: WorkTrackerIssue,
  role: SubagentRoleProfile,
  triggerComment?: string,
): string {
  const lines = [
    `# Tracked Task: ${binding.displayName} #${issue.number}`,
    `**Title**: ${issue.title}`,
    `**Role**: ${role.id} (${role.name})`,
    ...(issue.milestone ? [`**Milestone**: ${issue.milestone.title}`] : []),
    ...(issue.labels.length > 0 ? [`**Labels**: ${issue.labels.join(", ")}`] : []),
    "",
    "## Description",
    issue.body || "(No description provided)",
  ];
  if (triggerComment) {
    lines.push("", "## Latest Human Reply", triggerComment);
  }
  return lines.join("\n");
}

function formatSuccessComment(
  run: WorkTrackerDispatchRun,
  result: SubagentExecutionResult,
  prUrl?: string,
): string {
  const lines = [
    `### OpenKatsura Execution Summary (\`${run.roleId}\` via \`${run.backendId}\`)`,
    `- **Run ID**: \`${run.runId}\``,
    `- **Duration**: ${run.durationMs ?? 0}ms (attempts: ${run.attempts})`,
    ...(prUrl ? [`- **Pull Request**: ${prUrl}`] : []),
    ...(run.artifactsCount > 0 ? [`- **Artifacts Attached**: ${run.artifactsCount}`] : []),
    "",
    result.summary || "(Completed without summary)",
  ];
  return lines.join("\n");
}

function formatFailureComment(run: WorkTrackerDispatchRun, errorMessage: string): string {
  return [
    `### OpenKatsura Execution Failed (\`${run.roleId}\` via \`${run.backendId}\`)`,
    `- **Run ID**: \`${run.runId}\``,
    `- **Attempts**: ${run.attempts}`,
    `- **Duration**: ${run.durationMs ?? 0}ms`,
    "",
    "```text",
    errorMessage,
    "```",
  ].join("\n");
}
