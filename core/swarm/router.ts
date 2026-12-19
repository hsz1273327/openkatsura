import { SwarmBoard, type AppendSwarmMessageInput } from "./board.ts";
import { resolveMentionTargets, SWARM_COORDINATOR_NAME } from "./mention-parser.ts";
import { SwarmRoster } from "./roster.ts";
import {
  DEFAULT_SWARM_GUARDRAILS,
  type SwarmBlockedWakeup,
  type SwarmGuardrailsConfig,
  type SwarmMessage,
  type SwarmRouteOutcome,
  type SwarmWakeupDispatch,
} from "./types.ts";

export interface SwarmWakeupRouterOptions {
  board: SwarmBoard;
  roster: SwarmRoster;
  guardrails?: Partial<SwarmGuardrailsConfig>;
  onWakeup?: (dispatch: SwarmWakeupDispatch) => void | Promise<void>;
  onGuardrailBlocked?: (blocked: SwarmBlockedWakeup) => void;
  now?: () => Date;
}

const LOOP_RESET_AUTHORS = new Set(["user", "system", SWARM_COORDINATOR_NAME]);

/**
 * Reactive `@mention` wakeup router with loop-prevention, turn-budget,
 * coalescing, and idle-sleep guardrails (zero polling loops).
 */
export class SwarmWakeupRouter {
  readonly board: SwarmBoard;
  readonly roster: SwarmRoster;
  readonly guardrails: SwarmGuardrailsConfig;

  private readonly onWakeup?: (dispatch: SwarmWakeupDispatch) => void | Promise<void>;
  private readonly onGuardrailBlocked?: (blocked: SwarmBlockedWakeup) => void;
  private readonly now: () => Date;
  private readonly unsubscribeBoard: () => void;

  private pendingByTarget = new Map<string, SwarmMessage[]>();
  private lastDispatchedMs = new Map<string, number>();
  private automatedHopDepth = 0;
  private lastRouteOutcomeBySeq = new Map<number, SwarmRouteOutcome>();
  private disposed = false;

  constructor(options: SwarmWakeupRouterOptions) {
    this.board = options.board;
    this.roster = options.roster;
    this.guardrails = {
      ...DEFAULT_SWARM_GUARDRAILS,
      ...(options.guardrails || {}),
    };
    this.onWakeup = options.onWakeup;
    this.onGuardrailBlocked = options.onGuardrailBlocked;
    this.now = options.now || (() => new Date());

    this.unsubscribeBoard = this.board.subscribe((message) => {
      if (this.disposed) return;
      const outcome = this.routeMessage(message);
      this.lastRouteOutcomeBySeq.set(message.seq, outcome);
      // Keep bounded memory for cached outcomes
      if (this.lastRouteOutcomeBySeq.size > 64) {
        const oldestKey = this.lastRouteOutcomeBySeq.keys().next().value;
        if (oldestKey !== undefined) this.lastRouteOutcomeBySeq.delete(oldestKey);
      }
    });
  }

  /**
   * Append a message to the board and return its reactive routing outcome.
   */
  postAndRoute(input: AppendSwarmMessageInput): SwarmRouteOutcome {
    const message = this.board.append(input);
    const cached = this.lastRouteOutcomeBySeq.get(message.seq);
    if (cached) {
      this.lastRouteOutcomeBySeq.delete(message.seq);
      return cached;
    }
    return this.routeMessage(message);
  }

  /**
   * Called when a worker finishes its current turn and returns to `waiting`.
   * Flushes any coalesced pending mentions queued while the worker was `working`.
   */
  onWorkerIdle(workerName: string): SwarmWakeupDispatch | null {
    if (this.disposed) return null;
    const normalized = String(workerName || "").trim().toLowerCase();
    const member = this.roster.get(normalized);
    if (!member || member.state === "killed") {
      this.pendingByTarget.delete(normalized);
      return null;
    }
    if (member.state === "working") {
      this.roster.setState(normalized, "waiting");
    }

    const queued = this.pendingByTarget.get(normalized);
    if (!queued || queued.length === 0) {
      return null;
    }
    this.pendingByTarget.delete(normalized);

    const latestSeq = queued[queued.length - 1].seq;
    const block = this.checkGuardrails(normalized, latestSeq, { isWorkerToWorker: false });
    if (block) {
      this.onGuardrailBlocked?.(block);
      return null;
    }

    const refreshed = this.roster.get(normalized);
    if (!refreshed || refreshed.state === "killed") return null;

    const revivedFromStopped = refreshed.state === "stopped";
    const workingMember = this.roster.setState(normalized, "working");
    const nowMs = this.now().getTime();
    this.lastDispatchedMs.set(normalized, nowMs);

    const dispatch: SwarmWakeupDispatch = {
      swarmId: this.board.swarmId,
      targetName: normalized,
      targetMember: workingMember,
      triggerMessages: queued,
      revivedFromStopped,
      hopDepth: this.automatedHopDepth,
      dispatchedAt: new Date(nowMs).toISOString(),
    };
    this.invokeWakeup(dispatch);
    return dispatch;
  }

  /**
   * Idle-sleep guardrail sweep: returns stalled `working` workers to `waiting`.
   */
  sweepIdleWorkers(nowMs = this.now().getTime()): { slept: string[]; flushed: SwarmWakeupDispatch[] } {
    if (this.disposed) return { slept: [], flushed: [] };
    const sleptMembers = this.roster.markIdleWorkersAsWaiting(nowMs, this.guardrails.idleSleepTimeoutMs);
    const slept = sleptMembers.map((m) => m.name);
    const flushed: SwarmWakeupDispatch[] = [];
    for (const name of slept) {
      const dispatch = this.onWorkerIdle(name);
      if (dispatch) flushed.push(dispatch);
    }
    return { slept, flushed };
  }

  getPendingCount(targetName?: string): number {
    if (targetName) {
      return this.pendingByTarget.get(targetName.trim().toLowerCase())?.length || 0;
    }
    let total = 0;
    for (const list of this.pendingByTarget.values()) total += list.length;
    return total;
  }

  getAutomatedHopDepth(): number {
    return this.automatedHopDepth;
  }

  resetLoopCounter(): void {
    this.automatedHopDepth = 0;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.unsubscribeBoard();
    this.pendingByTarget.clear();
    this.lastRouteOutcomeBySeq.clear();
  }

  private routeMessage(message: SwarmMessage): SwarmRouteOutcome {
    const author = message.author.toLowerCase();
    const isHumanOrCoordinator = LOOP_RESET_AUTHORS.has(author) || message.kind === "intervention";
    if (isHumanOrCoordinator) {
      this.automatedHopDepth = 0;
    } else {
      this.automatedHopDepth += 1;
    }

    const resolved = resolveMentionTargets(message.mentions, this.roster.list(), author);
    const dispatched: SwarmWakeupDispatch[] = [];
    const queued: string[] = [];
    const blocked: SwarmBlockedWakeup[] = [];

    for (const target of resolved.targets) {
      const targetName = target.name.toLowerCase();
      const isWorkerToWorker = !isHumanOrCoordinator && target.role === "worker";

      const violation = this.checkGuardrails(targetName, message.seq, { isWorkerToWorker });
      if (violation) {
        blocked.push(violation);
        this.onGuardrailBlocked?.(violation);
        continue;
      }

      if (target.state === "working") {
        const list = this.pendingByTarget.get(targetName) || [];
        list.push(message);
        this.pendingByTarget.set(targetName, list);
        queued.push(target.name);
        continue;
      }

      const revivedFromStopped = target.state === "stopped";
      const workingMember = this.roster.setState(target.name, "working");
      const nowMs = this.now().getTime();
      this.lastDispatchedMs.set(targetName, nowMs);

      const dispatch: SwarmWakeupDispatch = {
        swarmId: this.board.swarmId,
        targetName: target.name,
        targetMember: workingMember,
        triggerMessages: [message],
        revivedFromStopped,
        hopDepth: this.automatedHopDepth,
        dispatchedAt: new Date(nowMs).toISOString(),
      };
      dispatched.push(dispatch);
      this.invokeWakeup(dispatch);
    }

    return {
      message,
      dispatched,
      queued,
      blocked,
      skippedKilled: resolved.skippedKilled,
      skippedSelf: resolved.skippedSelf,
      unknownMentions: resolved.unknownMentions,
      broadcast: resolved.broadcast,
    };
  }

  private checkGuardrails(
    targetName: string,
    messageSeq: number,
    context: { isWorkerToWorker: boolean },
  ): SwarmBlockedWakeup | null {
    const member = this.roster.get(targetName);
    if (!member) return null;

    // 1. Global swarm turn budget (never blocks coordinator supervision/intervention)
    if (
      member.role === "worker"
      && this.roster.getTotalTurnsUsed() >= this.guardrails.maxTotalTurns
    ) {
      return {
        targetName: member.name,
        reason: "swarm_turn_budget_exceeded",
        detail: `Swarm "${this.board.swarmId}" reached global turn budget (${this.guardrails.maxTotalTurns}).`,
        messageSeq,
      };
    }

    // 2. Per-worker turn budget
    if (member.role === "worker" && member.turnsUsed >= member.maxTurns) {
      return {
        targetName: member.name,
        reason: "worker_turn_budget_exceeded",
        detail: `Worker "${member.name}" reached turn budget (${member.turnsUsed}/${member.maxTurns}).`,
        messageSeq,
      };
    }

    // 3. Ping-pong loop prevention on consecutive automated worker-to-worker hops
    if (context.isWorkerToWorker && this.automatedHopDepth > this.guardrails.maxPingPongDepth) {
      return {
        targetName: member.name,
        reason: "ping_pong_loop_detected",
        detail: `Automated worker-to-worker hop depth (${this.automatedHopDepth}) exceeded limit (${this.guardrails.maxPingPongDepth}); coordinator or user intervention required.`,
        messageSeq,
      };
    }

    // 4. Wakeup cooldown (prevents rapid-fire wakeup storms when worker flips waiting immediately)
    if (this.guardrails.minWakeupCooldownMs > 0) {
      const lastMs = this.lastDispatchedMs.get(targetName);
      const nowMs = this.now().getTime();
      if (lastMs !== undefined && nowMs - lastMs < this.guardrails.minWakeupCooldownMs) {
        return {
          targetName: member.name,
          reason: "wakeup_cooldown_active",
          detail: `Target "${member.name}" is within wakeup cooldown (${nowMs - lastMs}ms < ${this.guardrails.minWakeupCooldownMs}ms).`,
          messageSeq,
        };
      }
    }

    return null;
  }

  private invokeWakeup(dispatch: SwarmWakeupDispatch): void {
    if (!this.onWakeup) return;
    try {
      const maybePromise = this.onWakeup(dispatch);
      if (maybePromise && typeof (maybePromise as Promise<void>).catch === "function") {
        (maybePromise as Promise<void>).catch(() => {
          // Caller-provided wakeup handlers own error reporting; keep router non-throwing.
        });
      }
    } catch {
      // Non-fatal in synchronous listener chain
    }
  }
}
