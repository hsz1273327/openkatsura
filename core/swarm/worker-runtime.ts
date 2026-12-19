/**
 * Swarm Worker Lifecycle Runtime (`core/swarm/worker-runtime.ts`)
 *
 * Bridges Milestone #6's `SwarmBoard`, `SwarmRoster`, and `SwarmWakeupRouter`
 * with Milestone #3's `SubagentRoleRegistry` + `AnchorQueueScheduler`,
 * Milestone #4's `SubagentBackendRegistry` (built-in Pi & external CLI drivers),
 * and Milestone #5's `GitWorktreeService` (`inherit` / `share` / `branch`).
 */
import crypto from "node:crypto";
import type { CreatedWorktree, GitWorktreeService } from "../git/worktree-service.ts";
import {
  resolveAnchorKey,
  type AnchorQueueScheduler,
  type SubagentBackendRegistry,
  type SubagentExecutionResult,
  type SubagentProgressEvent,
  type SubagentRoleProfile,
  type SubagentRoleRegistry,
} from "../subagent/index.ts";
import { SwarmBoard, type AppendSwarmMessageInput } from "./board.ts";
import { SWARM_COORDINATOR_NAME } from "./mention-parser.ts";
import { SwarmRoster } from "./roster.ts";
import { SwarmWakeupRouter } from "./router.ts";
import type {
  SwarmBlockedWakeup,
  SwarmGuardrailsConfig,
  SwarmMember,
  SwarmMessage,
  SwarmRouteOutcome,
  SwarmWakeupDispatch,
  SwarmWorkspaceMode,
} from "./types.ts";

export interface ManagedSwarmWorktree {
  workerName: string;
  repoRoot: string;
  path: string;
  branch: string;
  anchorKey: string;
  createdAt: string;
}

export interface SpawnSwarmWorkerInput {
  name: string;
  brief: string;
  roleProfileId?: string | null;
  model?: string | null;
  workspaceMode?: SwarmWorkspaceMode;
  workspacePath?: string | null;
  repoPath?: string | null;
  branchName?: string;
  baseRef?: string;
  ownerName?: string;
  maxTurns?: number;
  anchorOverride?: string | null;
  autoWake?: boolean;
  metadata?: Record<string, unknown>;
}

export interface SpawnSwarmWorkerResult {
  member: SwarmMember;
  role: SubagentRoleProfile;
  backendId: string;
  worktree: ManagedSwarmWorktree | null;
  briefMessage: SwarmMessage | null;
  routeOutcome: SwarmRouteOutcome | null;
}

export interface KillSwarmWorkerOptions {
  forceWorktree?: boolean;
  deleteBranch?: boolean;
  reason?: string;
}

export interface KillSwarmWorkerResult {
  member: SwarmMember;
  worktreeRemoved: boolean;
  deletedBranch: string | null;
  worktreeError?: string | null;
}

export type SwarmRuntimeEvent =
  | {
      type: "worker_spawned";
      swarmId: string;
      workerName: string;
      roleProfileId: string;
      backendId: string;
      workspaceMode: SwarmWorkspaceMode;
      workspacePath: string | null;
      timestamp: string;
    }
  | {
      type: "worker_turn_started";
      swarmId: string;
      workerName: string;
      taskId: string;
      roleProfileId: string;
      backendId: string;
      anchorKey: string;
      triggerSeqs: number[];
      revivedFromStopped: boolean;
      timestamp: string;
    }
  | {
      type: "worker_turn_completed";
      swarmId: string;
      workerName: string;
      taskId: string;
      status: SubagentExecutionResult["status"];
      anchorKey: string;
      messageSeq: number | null;
      durationMs: number;
      timestamp: string;
    }
  | {
      type: "worker_stopped";
      swarmId: string;
      workerName: string;
      reason?: string;
      timestamp: string;
    }
  | {
      type: "worker_killed";
      swarmId: string;
      workerName: string;
      worktreeRemoved: boolean;
      deletedBranch: string | null;
      reason?: string;
      timestamp: string;
    }
  | {
      type: "coordinator_wakeup";
      swarmId: string;
      dispatch: SwarmWakeupDispatch;
      timestamp: string;
    }
  | {
      type: "guardrail_blocked";
      swarmId: string;
      blocked: SwarmBlockedWakeup;
      timestamp: string;
    };

export interface SwarmWorkerRuntimeOptions {
  board: SwarmBoard;
  roster: SwarmRoster;
  roleRegistry: SubagentRoleRegistry;
  backendRegistry: SubagentBackendRegistry;
  scheduler: AnchorQueueScheduler;
  worktreeService?: GitWorktreeService | null;
  defaultCwd?: string | null;
  defaultRoleId?: string;
  guardrails?: Partial<SwarmGuardrailsConfig>;
  boardContextLimit?: number;
  parentSessionId?: string | null;
  parentSessionPath?: string | null;
  approvalSessionPath?: string | null;
  agentId?: string | null;
  onEvent?: (event: SwarmRuntimeEvent) => void;
  onProgress?: (workerName: string, event: SubagentProgressEvent) => void;
  now?: () => Date;
}

function nonEmpty(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function formatTriggerMessages(messages: SwarmMessage[]): string {
  return messages
    .map((m) => `[#${m.seq}] ${m.author} (${m.kind}): ${m.content}`)
    .join("\n");
}

function formatBoardHistory(messages: SwarmMessage[]): string {
  if (messages.length === 0) return "(no prior board messages)";
  return messages
    .map((m) => `[#${m.seq}] ${m.author} (${m.kind}): ${m.content}`)
    .join("\n");
}

export class SwarmWorkerRuntime {
  readonly swarmId: string;
  readonly board: SwarmBoard;
  readonly roster: SwarmRoster;
  readonly router: SwarmWakeupRouter;

  private readonly roleRegistry: SubagentRoleRegistry;
  private readonly backendRegistry: SubagentBackendRegistry;
  private readonly scheduler: AnchorQueueScheduler;
  private readonly worktreeService: GitWorktreeService | null;
  private readonly defaultCwd: string | null;
  private readonly defaultRoleId: string;
  private readonly boardContextLimit: number;
  private readonly parentSessionId: string | null;
  private readonly parentSessionPath: string | null;
  private readonly approvalSessionPath: string | null;
  private readonly agentId: string | null;
  private readonly onEvent?: (event: SwarmRuntimeEvent) => void;
  private readonly onProgress?: (workerName: string, event: SubagentProgressEvent) => void;
  private readonly now: () => Date;

  private readonly managedWorktrees = new Map<string, ManagedSwarmWorktree>();
  private readonly activeControllers = new Map<string, AbortController>();
  private readonly activeTurns = new Map<string, Promise<void>>();
  private readonly idleWaiters = new Set<() => void>();
  private disposed = false;

  constructor(options: SwarmWorkerRuntimeOptions) {
    if (options.board.swarmId !== options.roster.swarmId) {
      throw new Error(
        `SwarmWorkerRuntime requires matching board ("${options.board.swarmId}") and roster ("${options.roster.swarmId}") swarmId.`,
      );
    }
    this.swarmId = options.board.swarmId;
    this.board = options.board;
    this.roster = options.roster;
    this.roleRegistry = options.roleRegistry;
    this.backendRegistry = options.backendRegistry;
    this.scheduler = options.scheduler;
    this.worktreeService = options.worktreeService ?? null;
    this.defaultCwd = nonEmpty(options.defaultCwd);
    this.defaultRoleId = nonEmpty(options.defaultRoleId) || "coding";
    this.boardContextLimit = Math.max(1, options.boardContextLimit ?? 20);
    this.parentSessionId = nonEmpty(options.parentSessionId);
    this.parentSessionPath = nonEmpty(options.parentSessionPath);
    this.approvalSessionPath = nonEmpty(options.approvalSessionPath);
    this.agentId = nonEmpty(options.agentId);
    this.onEvent = options.onEvent;
    this.onProgress = options.onProgress;
    this.now = options.now || (() => new Date());

    this.router = new SwarmWakeupRouter({
      board: this.board,
      roster: this.roster,
      guardrails: options.guardrails,
      now: this.now,
      onWakeup: (dispatch) => {
        this.handleWakeup(dispatch);
      },
      onGuardrailBlocked: (blocked) => {
        this.emit({
          type: "guardrail_blocked",
          swarmId: this.swarmId,
          blocked,
          timestamp: this.now().toISOString(),
        });
      },
    });
  }

  /**
   * Spawn a named worker backed by a Role Profile, Execution Backend, and
   * optional Git Worktree (`share` / `branch`), then optionally post its
   * initial brief to the board to trigger reactive wakeup.
   */
  async spawnWorker(input: SpawnSwarmWorkerInput): Promise<SpawnSwarmWorkerResult> {
    if (this.disposed) {
      throw new Error(`SwarmWorkerRuntime "${this.swarmId}" is disposed.`);
    }

    const roleId = nonEmpty(input.roleProfileId) || this.defaultRoleId;
    const baseRole = this.roleRegistry.get(roleId);
    if (!baseRole) {
      throw new Error(`Unknown subagent role profile "${roleId}".`);
    }
    if (!baseRole.enabled) {
      throw new Error(`Subagent role profile "${roleId}" is disabled.`);
    }

    const modelOverride = nonEmpty(input.model);
    const effectiveRole = this.applyModelOverride(baseRole, modelOverride);
    const backend = this.backendRegistry.resolveForRole(effectiveRole);

    const workspaceMode: SwarmWorkspaceMode = input.workspaceMode || "inherit";
    let workspacePath = nonEmpty(input.workspacePath) || this.defaultCwd;
    let managedWorktree: ManagedSwarmWorktree | null = null;

    if (workspaceMode === "share" || workspaceMode === "branch") {
      if (this.worktreeService) {
        const repoPath = nonEmpty(input.repoPath) || workspacePath;
        if (!repoPath) {
          throw new Error(
            `Worker "${input.name}" requested workspaceMode "${workspaceMode}" without a repoPath or defaultCwd.`,
          );
        }
        const safeWorkerSegment = String(input.name || "").trim().toLowerCase();
        const created: CreatedWorktree = await this.worktreeService.createWorktree({
          repoPath,
          taskId: `${this.swarmId}-${safeWorkerSegment}`,
          branchName: nonEmpty(input.branchName) || `swarm/${this.swarmId}/${safeWorkerSegment}`,
          baseRef: nonEmpty(input.baseRef) || undefined,
        });
        workspacePath = created.path;
        managedWorktree = {
          workerName: safeWorkerSegment,
          repoRoot: created.repoRoot,
          path: created.path,
          branch: created.branch,
          anchorKey: created.anchorKey,
          createdAt: this.now().toISOString(),
        };
      } else if (!nonEmpty(input.workspacePath)) {
        throw new Error(
          `Worker "${input.name}" requested workspaceMode "${workspaceMode}" but GitWorktreeService is not configured.`,
        );
      }
    }

    const metadata: Record<string, unknown> = {
      ...(input.metadata || {}),
      ...(nonEmpty(input.anchorOverride) ? { anchorOverride: nonEmpty(input.anchorOverride) } : {}),
      ...(managedWorktree
        ? {
            worktreeBranch: managedWorktree.branch,
            worktreeRepoRoot: managedWorktree.repoRoot,
            worktreeAnchorKey: managedWorktree.anchorKey,
          }
        : {}),
    };

    let member: SwarmMember;
    try {
      member = this.roster.addWorker({
        name: input.name,
        brief: input.brief,
        roleProfileId: effectiveRole.id,
        model: modelOverride ?? (effectiveRole.backend.type === "builtin" ? effectiveRole.backend.model ?? null : null),
        backendId: backend.id,
        workspaceMode,
        workspacePath,
        ownerName: input.ownerName,
        maxTurns: input.maxTurns,
        initialState: "waiting",
        metadata: Object.keys(metadata).length > 0 ? metadata : undefined,
      });
    } catch (err) {
      // Clean up freshly created worktree if roster registration failed (e.g. duplicate/invalid name)
      if (managedWorktree && this.worktreeService) {
        await this.worktreeService
          .removeWorktree({
            repoPath: managedWorktree.repoRoot,
            worktreePath: managedWorktree.path,
            force: true,
            deleteBranch: true,
          })
          .catch(() => undefined);
      }
      throw err;
    }

    if (managedWorktree) {
      this.managedWorktrees.set(member.name, { ...managedWorktree, workerName: member.name });
    }

    this.emit({
      type: "worker_spawned",
      swarmId: this.swarmId,
      workerName: member.name,
      roleProfileId: effectiveRole.id,
      backendId: backend.id,
      workspaceMode,
      workspacePath,
      timestamp: this.now().toISOString(),
    });

    let briefMessage: SwarmMessage | null = null;
    let routeOutcome: SwarmRouteOutcome | null = null;
    if (input.autoWake !== false) {
      const mentionPrefix = `@${member.name}`;
      const content = input.brief.toLowerCase().includes(mentionPrefix)
        ? input.brief
        : `${mentionPrefix} ${input.brief}`;
      routeOutcome = this.router.postAndRoute({
        author: member.ownerName || SWARM_COORDINATOR_NAME,
        kind: "brief",
        content,
        metadata: {
          roleProfileId: effectiveRole.id,
          backendId: backend.id,
          workspaceMode,
          ...(workspacePath ? { workspacePath } : {}),
        },
      });
      briefMessage = routeOutcome.message;
    }

    return {
      member: this.roster.get(member.name) || member,
      role: effectiveRole,
      backendId: backend.id,
      worktree: managedWorktree ? { ...managedWorktree, workerName: member.name } : null,
      briefMessage,
      routeOutcome,
    };
  }

  /**
   * Post a message onto the SwarmBoard and trigger reactive `@mention` routing.
   */
  postMessage(input: AppendSwarmMessageInput): SwarmRouteOutcome {
    if (this.disposed) {
      throw new Error(`SwarmWorkerRuntime "${this.swarmId}" is disposed.`);
    }
    return this.router.postAndRoute(input);
  }

  /**
   * Stop a worker (reversible — a future `@mention` revives it), aborting any
   * in-flight turn so its `AnchorQueueScheduler` slot is released promptly.
   */
  async stopWorker(name: string, reason?: string): Promise<SwarmMember> {
    const normalized = String(name || "").trim().toLowerCase();
    const existing = this.roster.get(normalized);
    if (!existing) {
      throw new Error(`Swarm member "${name}" not found.`);
    }
    if (existing.state === "killed") {
      return existing;
    }

    const stopped = this.roster.setState(normalized, "stopped");
    const controller = this.activeControllers.get(normalized);
    if (controller && !controller.signal.aborted) {
      controller.abort(new Error(reason || `Worker "${normalized}" stopped.`));
    }

    const activeTurn = this.activeTurns.get(normalized);
    if (activeTurn) {
      await activeTurn.catch(() => undefined);
    }

    this.emit({
      type: "worker_stopped",
      swarmId: this.swarmId,
      workerName: normalized,
      ...(reason ? { reason } : {}),
      timestamp: this.now().toISOString(),
    });
    return this.roster.get(normalized) || stopped;
  }

  /**
   * Permanently kill a worker, aborting any active turn to release its anchor
   * lock and removing its managed Git worktree if one was created.
   */
  async killWorker(name: string, options: KillSwarmWorkerOptions = {}): Promise<KillSwarmWorkerResult> {
    const normalized = String(name || "").trim().toLowerCase();
    const existing = this.roster.get(normalized);
    if (!existing) {
      throw new Error(`Swarm member "${name}" not found.`);
    }

    const killed = this.roster.kill(normalized);

    const controller = this.activeControllers.get(normalized);
    if (controller && !controller.signal.aborted) {
      controller.abort(new Error(options.reason || `Worker "${normalized}" killed.`));
    }

    const activeTurn = this.activeTurns.get(normalized);
    if (activeTurn) {
      await activeTurn.catch(() => undefined);
    }

    let worktreeRemoved = false;
    let deletedBranch: string | null = null;
    let worktreeError: string | null = null;

    const managed = this.managedWorktrees.get(normalized);
    if (managed && this.worktreeService) {
      try {
        const res = await this.worktreeService.removeWorktree({
          repoPath: managed.repoRoot,
          worktreePath: managed.path,
          force: options.forceWorktree ?? true,
          deleteBranch: options.deleteBranch ?? false,
        });
        worktreeRemoved = res.removed;
        deletedBranch = res.deletedBranch ?? null;
        this.managedWorktrees.delete(normalized);
      } catch (err: unknown) {
        worktreeError = err instanceof Error ? err.message : String(err);
      }
    }

    this.emit({
      type: "worker_killed",
      swarmId: this.swarmId,
      workerName: normalized,
      worktreeRemoved,
      deletedBranch,
      ...(options.reason ? { reason: options.reason } : {}),
      timestamp: this.now().toISOString(),
    });

    return {
      member: this.roster.get(normalized) || killed,
      worktreeRemoved,
      deletedBranch,
      ...(worktreeError ? { worktreeError } : {}),
    };
  }

  getManagedWorktree(workerName: string): ManagedSwarmWorktree | null {
    const entry = this.managedWorktrees.get(String(workerName || "").trim().toLowerCase());
    return entry ? { ...entry } : null;
  }

  listManagedWorktrees(): ManagedSwarmWorktree[] {
    return [...this.managedWorktrees.values()].map((w) => ({ ...w }));
  }

  getActiveWorkerNames(): string[] {
    return [...this.activeTurns.keys()];
  }

  /**
   * Resolves once all currently active worker turns finish and no pending
   * queued wakeups remain.
   */
  async waitForIdle(timeoutMs = 30_000): Promise<void> {
    if (this.isIdle()) return;
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        this.idleWaiters.delete(check);
        reject(new Error(`Timed out waiting for SwarmWorkerRuntime "${this.swarmId}" to become idle.`));
      }, Math.max(10, timeoutMs));

      const check = () => {
        if (settled || !this.isIdle()) return;
        settled = true;
        clearTimeout(timer);
        this.idleWaiters.delete(check);
        resolve();
      };

      this.idleWaiters.add(check);
      check();
    });
  }

  /**
   * Gracefully shut down the runtime: stop routing, abort active worker runs
   * so all `AnchorQueueScheduler` slots are released, and optionally remove
   * all managed Git worktrees.
   */
  async dispose(options: { cleanupWorktrees?: boolean; deleteBranches?: boolean } = {}): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.router.dispose();

    for (const [workerName, controller] of this.activeControllers.entries()) {
      if (!controller.signal.aborted) {
        controller.abort(new Error(`Swarm "${this.swarmId}" disposed while "${workerName}" was running.`));
      }
    }

    const inflight = [...this.activeTurns.values()];
    if (inflight.length > 0) {
      await Promise.allSettled(inflight);
    }

    if (options.cleanupWorktrees && this.worktreeService) {
      for (const [workerName, wt] of [...this.managedWorktrees.entries()]) {
        await this.worktreeService
          .removeWorktree({
            repoPath: wt.repoRoot,
            worktreePath: wt.path,
            force: true,
            deleteBranch: options.deleteBranches ?? false,
          })
          .catch(() => undefined);
        this.managedWorktrees.delete(workerName);
      }
    }

    this.notifyIdleWaiters();
  }

  private isIdle(): boolean {
    return this.activeTurns.size === 0 && this.router.getPendingCount() === 0;
  }

  private notifyIdleWaiters(): void {
    if (!this.isIdle()) return;
    for (const waiter of [...this.idleWaiters]) {
      waiter();
    }
  }

  private handleWakeup(dispatch: SwarmWakeupDispatch): void {
    if (this.disposed) return;

    if (dispatch.targetMember.role === "coordinator") {
      this.emit({
        type: "coordinator_wakeup",
        swarmId: this.swarmId,
        dispatch,
        timestamp: this.now().toISOString(),
      });
      // Coordinator is not executed as an autonomous worker loop; return it to waiting
      this.router.onWorkerIdle(SWARM_COORDINATOR_NAME);
      this.notifyIdleWaiters();
      return;
    }

    const workerName = dispatch.targetName.toLowerCase();
    const turnPromise = this.runWorkerTurn(dispatch)
      .catch(() => {
        // Errors are already handled & posted as status inside runWorkerTurn
      })
      .finally(() => {
        if (this.activeTurns.get(workerName) === turnPromise) {
          this.activeTurns.delete(workerName);
        }
        this.notifyIdleWaiters();
      });

    this.activeTurns.set(workerName, turnPromise);
  }

  private async runWorkerTurn(dispatch: SwarmWakeupDispatch): Promise<void> {
    const workerName = dispatch.targetName.toLowerCase();
    const taskId = `swarm_${this.swarmId}_${workerName}_${crypto.randomBytes(4).toString("hex")}`;
    const startedMs = this.now().getTime();
    const controller = new AbortController();
    this.activeControllers.set(workerName, controller);

    let anchorKey = "parallel";
    let postedMessageSeq: number | null = null;
    let execStatus: SubagentExecutionResult["status"] = "failed";

    try {
      const current = this.roster.get(workerName);
      if (!current || current.state === "killed" || current.state === "stopped") {
        return;
      }

      const roleId = nonEmpty(current.roleProfileId) || this.defaultRoleId;
      const baseRole = this.roleRegistry.get(roleId);
      if (!baseRole || !baseRole.enabled) {
        throw new Error(`Role profile "${roleId}" is missing or disabled for worker "${workerName}".`);
      }

      const effectiveRole = this.applyModelOverride(baseRole, current.model);
      const backend = this.backendRegistry.resolveForRole(effectiveRole);

      const managedWt = this.managedWorktrees.get(workerName);
      const effectiveCwd = current.workspacePath || managedWt?.path || this.defaultCwd;
      const anchorOverride =
        typeof current.metadata?.anchorOverride === "string" && current.metadata.anchorOverride.trim()
          ? current.metadata.anchorOverride.trim()
          : null;

      // When a worker runs in an isolated git worktree, narrow git-repo serialization to that worktree
      // so workers in different worktrees can execute concurrently while sharing safety within each worktree.
      const effectiveStrategy =
        managedWt && effectiveRole.anchorStrategy === "git-repo"
          ? "git-worktree"
          : effectiveRole.anchorStrategy;

      const resolvedAnchor = await resolveAnchorKey({
        strategy: effectiveStrategy,
        cwd: effectiveCwd,
        worktreePath: managedWt?.path || (current.workspaceMode !== "inherit" ? effectiveCwd : null),
        anchor: anchorOverride,
        singletonKey: effectiveRole.singletonKey,
        profileId: effectiveRole.profileId,
      });
      anchorKey = resolvedAnchor.anchorKey;

      this.emit({
        type: "worker_turn_started",
        swarmId: this.swarmId,
        workerName,
        taskId,
        roleProfileId: effectiveRole.id,
        backendId: backend.id,
        anchorKey,
        triggerSeqs: dispatch.triggerMessages.map((m) => m.seq),
        revivedFromStopped: dispatch.revivedFromStopped,
        timestamp: this.now().toISOString(),
      });

      const prompt = this.buildWorkerPrompt(current, effectiveRole, effectiveCwd, dispatch);

      const result = await this.scheduler.schedule(
        {
          policy: resolvedAnchor.policy,
          anchorKey,
          taskId,
          label: `swarm:${this.swarmId}/${workerName}`,
          role: effectiveRole.id,
          owner: {
            sessionId: this.parentSessionId,
            sessionPath: this.parentSessionPath,
            agentId: workerName,
          },
          signal: controller.signal,
          runTimeoutMs: effectiveRole.timeoutMs ?? undefined,
          maxConcurrency: effectiveRole.maxConcurrency ?? undefined,
        },
        async ({ signal }) => {
          return await backend.execute(
            {
              taskId,
              role: effectiveRole,
              prompt,
              cwd: effectiveCwd,
              anchorKey,
              signal,
              timeoutMs: effectiveRole.timeoutMs ?? undefined,
              approvalSessionPath: this.approvalSessionPath,
              parentSessionId: this.parentSessionId,
              parentSessionPath: this.parentSessionPath,
              agentId: this.agentId || workerName,
              metadata: {
                swarmId: this.swarmId,
                workerName,
                workspaceMode: current.workspaceMode,
                triggerSeqs: dispatch.triggerMessages.map((m) => m.seq),
                hopDepth: dispatch.hopDepth,
              },
            },
            this.onProgress ? (ev) => this.onProgress?.(workerName, ev) : undefined,
          );
        },
      );

      execStatus = result.status;

      // Re-check member state after async execution in case worker was stopped/killed mid-turn
      const latest = this.roster.get(workerName);
      if (this.disposed || !latest || latest.state === "killed" || latest.state === "stopped") {
        return;
      }

      this.roster.recordTurn(workerName);
      const lastTrigger = dispatch.triggerMessages[dispatch.triggerMessages.length - 1];
      const summary = nonEmpty(result.summary);
      const content =
        result.status === "completed"
          ? summary || `Completed turn (${taskId}).`
          : summary || `Turn ${result.status}: ${result.error || "Unknown error"}`;

      const posted = this.board.append({
        author: workerName,
        kind: result.status === "completed" ? "post" : "status",
        content,
        replyToSeq: lastTrigger?.seq ?? null,
        metadata: {
          taskId,
          status: result.status,
          backendId: backend.id,
          anchorKey,
          durationMs: result.durationMs ?? Math.max(0, this.now().getTime() - startedMs),
          artifactsCount: Array.isArray(result.artifacts) ? result.artifacts.length : 0,
          ...(result.artifacts?.length ? { artifacts: result.artifacts } : {}),
          ...(result.error ? { error: result.error } : {}),
        },
      });
      postedMessageSeq = posted.seq;
    } catch (err: unknown) {
      const latest = this.roster.get(workerName);
      const aborted = controller.signal.aborted;
      execStatus = aborted ? "aborted" : "failed";

      if (!this.disposed && latest && latest.state !== "killed" && latest.state !== "stopped" && !aborted) {
        const message = err instanceof Error ? err.message : String(err);
        this.roster.recordTurn(workerName);
        const lastTrigger = dispatch.triggerMessages[dispatch.triggerMessages.length - 1];
        const posted = this.board.append({
          author: workerName,
          kind: "status",
          content: `Worker "${workerName}" failed: ${message}`,
          replyToSeq: lastTrigger?.seq ?? null,
          metadata: {
            taskId,
            status: "failed",
            anchorKey,
            error: message,
          },
        });
        postedMessageSeq = posted.seq;
      }
    } finally {
      if (this.activeControllers.get(workerName) === controller) {
        this.activeControllers.delete(workerName);
      }

      this.emit({
        type: "worker_turn_completed",
        swarmId: this.swarmId,
        workerName,
        taskId,
        status: execStatus,
        anchorKey,
        messageSeq: postedMessageSeq,
        durationMs: Math.max(0, this.now().getTime() - startedMs),
        timestamp: this.now().toISOString(),
      });

      const latest = this.roster.get(workerName);
      if (!this.disposed && latest && latest.state === "working") {
        this.router.onWorkerIdle(workerName);
      }
    }
  }

  private applyModelOverride(
    role: SubagentRoleProfile,
    modelOverride: string | null,
  ): SubagentRoleProfile {
    if (!modelOverride || role.backend.type !== "builtin") {
      return role;
    }
    return {
      ...role,
      backend: {
        type: "builtin",
        model: modelOverride,
      },
    };
  }

  private buildWorkerPrompt(
    member: SwarmMember,
    role: SubagentRoleProfile,
    cwd: string | null,
    dispatch: SwarmWakeupDispatch,
  ): string {
    const peers = this.roster
      .list({ excludeKilled: true })
      .map((m) => `@${m.name} (${m.role}, ${m.roleProfileId || "default"}, ${m.state})`)
      .join(", ");
    const recentBoard = this.board.list({ limit: this.boardContextLimit });

    return [
      `You are Swarm worker "@${member.name}" in swarm "${this.swarmId}".`,
      `Role profile: ${role.id} (${role.name})`,
      cwd ? `Workspace path: ${cwd} (mode: ${member.workspaceMode})` : `Workspace mode: ${member.workspaceMode}`,
      `Assigned brief: ${member.brief}`,
      `Active roster: ${peers}`,
      "",
      "## Recent Swarm Board",
      formatBoardHistory(recentBoard),
      "",
      "## Triggering Wakeup Message(s)",
      formatTriggerMessages(dispatch.triggerMessages),
      "",
      "## Collaboration Instructions",
      "- Execute your assigned work cleanly and concisely.",
      "- Your final response will be posted publicly to the Swarm Board.",
      "- Mention another member with `@<name>` (e.g., `@reviewer`, `@tester`, `@coordinator`) to hand off work or report completion.",
    ].join("\n");
  }

  private emit(event: SwarmRuntimeEvent): void {
    try {
      this.onEvent?.(event);
    } catch {
      // Event observers must not break worker lifecycle execution
    }
  }
}
