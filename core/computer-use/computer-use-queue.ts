import crypto from "crypto";
import { COMPUTER_USE_ERRORS, computerUseError } from "./errors.ts";

export interface ComputerUseQueueWaiterMeta {
  agentId: string | null;
  sessionId: string | null;
  sessionPath: string | null;
  providerId: string | null;
  appId: string | null;
}

export interface ComputerUseQueueWaitOptions {
  owner?: {
    agentId?: string | null;
    sessionId?: string | null;
    sessionPath?: string | null;
  };
  providerId?: string | null;
  appId?: string | null;
  signal?: AbortSignal | null;
  timeoutMs?: number;
}

export interface ComputerUseQueueWaiterSnapshot extends ComputerUseQueueWaiterMeta {
  position: number;
  waitMs: number;
  enqueuedAt: string;
}

export interface ComputerUseQueueSnapshot {
  length: number;
  waiters: ComputerUseQueueWaiterSnapshot[];
}

interface InternalQueueWaiter {
  id: string;
  meta: ComputerUseQueueWaiterMeta;
  enqueuedAt: string;
  enqueuedMs: number;
  settled: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  signal: AbortSignal | null;
  abortHandler: (() => void) | null;
  resolve: () => void;
  reject: (err: Error) => void;
}

function normalizeOwnerRef(ref: unknown): {
  sessionId: string | null;
  sessionPath: string | null;
  agentId: string | null;
} {
  if (typeof ref === "string") {
    return { sessionId: null, sessionPath: ref || null, agentId: null };
  }
  const obj = (ref && typeof ref === "object" ? ref : {}) as Record<string, unknown>;
  return {
    sessionId: typeof obj.sessionId === "string" && obj.sessionId ? obj.sessionId : null,
    sessionPath: typeof obj.sessionPath === "string" && obj.sessionPath ? obj.sessionPath : null,
    agentId: typeof obj.agentId === "string" && obj.agentId ? obj.agentId : null,
  };
}

function matchesSessionRef(meta: ComputerUseQueueWaiterMeta, sessionRef: unknown): boolean {
  const target = normalizeOwnerRef(sessionRef);
  if (target.agentId && meta.agentId !== target.agentId) return false;
  if (target.sessionId && meta.sessionId) return meta.sessionId === target.sessionId;
  if (target.sessionId && !meta.sessionId && target.sessionPath) {
    return meta.sessionPath === target.sessionPath;
  }
  return Boolean(target.sessionPath && meta.sessionPath === target.sessionPath);
}

/**
 * FIFO lease waiter queue and serialized command runner for ComputerHost.
 * Ensures concurrent sessions wait in arrival order instead of preempting an active lease.
 */
export class ComputerUseQueue {
  private readonly _now: () => number;
  private readonly _defaultTimeoutMs: number;
  private readonly _waiters: InternalQueueWaiter[] = [];
  private _commandTail: Promise<void> = Promise.resolve();

  constructor({
    now = () => Date.now(),
    defaultTimeoutMs = 5 * 60 * 1000,
  }: {
    now?: () => number;
    defaultTimeoutMs?: number;
  } = {}) {
    this._now = now;
    this._defaultTimeoutMs = defaultTimeoutMs;
  }

  hasWaiters(): boolean {
    return this._waiters.length > 0;
  }

  get length(): number {
    return this._waiters.length;
  }

  /** Wait in strict FIFO order until woken by the host slot pump, aborted, or timed out. */
  enqueue(options: ComputerUseQueueWaitOptions = {}): Promise<void> {
    const owner = normalizeOwnerRef(options.owner || {});
    const meta: ComputerUseQueueWaiterMeta = {
      agentId: owner.agentId,
      sessionId: owner.sessionId,
      sessionPath: owner.sessionPath,
      providerId: options.providerId || null,
      appId: options.appId || null,
    };
    const signal = options.signal || null;
    if (signal?.aborted) {
      return Promise.reject(
        computerUseError(
          COMPUTER_USE_ERRORS.QUEUE_ABORTED,
          "Computer Use queue wait was aborted before enqueueing.",
          { reason: "signal-aborted", ...meta },
        ),
      );
    }

    const rawTimeout = options.timeoutMs;
    const timeoutMs = typeof rawTimeout === "number" && Number.isFinite(rawTimeout) && rawTimeout >= 0
      ? rawTimeout
      : this._defaultTimeoutMs;
    const enqueuedMs = this._now();
    const enqueuedAt = new Date(enqueuedMs).toISOString();

    return new Promise<void>((resolve, reject) => {
      const waiter: InternalQueueWaiter = {
        id: crypto.randomUUID(),
        meta,
        enqueuedAt,
        enqueuedMs,
        settled: false,
        timer: null,
        signal,
        abortHandler: null,
        resolve,
        reject,
      };

      if (signal) {
        const onAbort = () => {
          const position = this._indexOf(waiter) + 1;
          this._rejectWaiter(
            waiter,
            computerUseError(
              COMPUTER_USE_ERRORS.QUEUE_ABORTED,
              "Computer Use queue wait was aborted.",
              { reason: "signal-aborted", queuePosition: position, ...meta },
            ),
          );
        };
        waiter.abortHandler = onAbort;
        signal.addEventListener("abort", onAbort, { once: true });
      }

      if (timeoutMs > 0 && Number.isFinite(timeoutMs)) {
        waiter.timer = setTimeout(() => {
          const position = this._indexOf(waiter) + 1;
          this._rejectWaiter(
            waiter,
            computerUseError(
              COMPUTER_USE_ERRORS.QUEUE_TIMEOUT,
              `Timed out after ${timeoutMs}ms waiting in the Computer Use queue.`,
              { reason: "queue-timeout", timeoutMs, queuePosition: position, ...meta },
            ),
          );
        }, timeoutMs);
        waiter.timer.unref?.();
      }

      this._waiters.push(waiter);
    });
  }

  /** Promote the next FIFO waiter when the active computer slot becomes idle. */
  popNext(): boolean {
    while (this._waiters.length > 0) {
      const waiter = this._waiters.shift()!;
      if (waiter.settled) continue;
      waiter.settled = true;
      this._cleanupWaiter(waiter);
      waiter.resolve();
      return true;
    }
    return false;
  }

  /** Cancel any queued waiters owned by the given session/agent reference. */
  cancelMatching(sessionRef: unknown, message = "Computer Use queue wait was cancelled because the session ended."): number {
    let cancelled = 0;
    const snapshot = [...this._waiters];
    for (const waiter of snapshot) {
      if (!matchesSessionRef(waiter.meta, sessionRef)) continue;
      if (this._rejectWaiter(
        waiter,
        computerUseError(COMPUTER_USE_ERRORS.QUEUE_ABORTED, message, {
          reason: "session-aborted",
          ...waiter.meta,
        }),
      )) {
        cancelled += 1;
      }
    }
    return cancelled;
  }

  /** Reject all queued waiters cleanly when ComputerHost is disposed. */
  cancelAll(message = "Computer Use queue cleared because ComputerHost is shutting down."): number {
    let cancelled = 0;
    const snapshot = [...this._waiters];
    for (const waiter of snapshot) {
      if (this._rejectWaiter(
        waiter,
        computerUseError(COMPUTER_USE_ERRORS.QUEUE_ABORTED, message, {
          reason: "host-disposed",
          ...waiter.meta,
        }),
      )) {
        cancelled += 1;
      }
    }
    return cancelled;
  }

  /** Serialize active-lease commands in FIFO order so actions and stops never interleave. */
  serializeCommand<T>(fn: () => Promise<T>): Promise<T> {
    const run = this._commandTail.then(fn, fn);
    this._commandTail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  getSnapshot(now = this._now()): ComputerUseQueueSnapshot {
    return {
      length: this._waiters.length,
      waiters: this._waiters.map((waiter, idx) => ({
        position: idx + 1,
        waitMs: Math.max(0, now - waiter.enqueuedMs),
        enqueuedAt: waiter.enqueuedAt,
        ...waiter.meta,
      })),
    };
  }

  private _indexOf(waiter: InternalQueueWaiter): number {
    return this._waiters.indexOf(waiter);
  }

  private _cleanupWaiter(waiter: InternalQueueWaiter): void {
    if (waiter.timer) {
      clearTimeout(waiter.timer);
      waiter.timer = null;
    }
    if (waiter.signal && waiter.abortHandler) {
      waiter.signal.removeEventListener("abort", waiter.abortHandler);
      waiter.abortHandler = null;
    }
  }

  private _rejectWaiter(waiter: InternalQueueWaiter, err: Error): boolean {
    if (waiter.settled) return false;
    waiter.settled = true;
    const idx = this._waiters.indexOf(waiter);
    if (idx !== -1) this._waiters.splice(idx, 1);
    this._cleanupWaiter(waiter);
    waiter.reject(err);
    return true;
  }
}
