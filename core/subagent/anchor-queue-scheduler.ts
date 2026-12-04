import crypto from "node:crypto";

export const ANCHOR_QUEUE_ERRORS = Object.freeze({
  QUEUE_ABORTED: "QUEUE_ABORTED",
  QUEUE_TIMEOUT: "QUEUE_TIMEOUT",
  RUN_TIMEOUT: "RUN_TIMEOUT",
  INVALID_POLICY: "INVALID_POLICY",
} as const);

export type AnchorQueueErrorCode =
  (typeof ANCHOR_QUEUE_ERRORS)[keyof typeof ANCHOR_QUEUE_ERRORS];

export class AnchorQueueError extends Error {
  readonly code: AnchorQueueErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(
    code: AnchorQueueErrorCode,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "AnchorQueueError";
    this.code = code;
    if (details) this.details = details;
  }
}

export type AnchorQueuePolicy = "parallel" | "keyed" | "singleton";

export interface AnchorQueueOwnerRef {
  sessionId?: string | null;
  sessionPath?: string | null;
  agentId?: string | null;
}

export interface AnchorQueueTaskMeta {
  taskId: string;
  label: string | null;
  role: string | null;
  sessionId: string | null;
  sessionPath: string | null;
  agentId: string | null;
}

export interface AnchorQueueScheduleOptions {
  policy: AnchorQueuePolicy;
  anchorKey?: string | null;
  taskId?: string | null;
  label?: string | null;
  role?: string | null;
  owner?: AnchorQueueOwnerRef | string | null;
  signal?: AbortSignal | null;
  waitTimeoutMs?: number;
  runTimeoutMs?: number;
  abortGraceMs?: number;
  maxConcurrency?: number;
}

export interface AnchorQueueRunContext {
  taskId: string;
  anchorKey: string;
  policy: AnchorQueuePolicy;
  signal: AbortSignal;
}

export interface AnchorQueueHolderSnapshot extends AnchorQueueTaskMeta {
  anchorKey: string;
  policy: AnchorQueuePolicy;
  enqueuedAt: string;
  startedAt: string;
  runMs: number;
}

export interface AnchorQueueWaiterSnapshot extends AnchorQueueTaskMeta {
  anchorKey: string;
  policy: AnchorQueuePolicy;
  position: number;
  waitMs: number;
  enqueuedAt: string;
}

export interface AnchorQueueBucketSnapshot {
  anchorKey: string;
  policy: AnchorQueuePolicy;
  maxConcurrency: number;
  activeCount: number;
  queueLength: number;
  holders: AnchorQueueHolderSnapshot[];
  waiters: AnchorQueueWaiterSnapshot[];
}

export interface AnchorQueueSnapshot {
  disposed: boolean;
  totalActive: number;
  totalQueued: number;
  anchors: Record<string, AnchorQueueBucketSnapshot>;
}

export interface AnchorQueueSchedulerOptions {
  now?: () => number;
  defaultParallelConcurrency?: number;
  defaultWaitTimeoutMs?: number;
  defaultRunTimeoutMs?: number;
  defaultAbortGraceMs?: number;
  defaultDisposeDrainTimeoutMs?: number;
  defaultSingletonKey?: string;
}

export interface AnchorQueueDisposeOptions {
  drainTimeoutMs?: number;
}

interface NormalizedOwner {
  sessionId: string | null;
  sessionPath: string | null;
  agentId: string | null;
}

interface InternalWaiter {
  meta: AnchorQueueTaskMeta;
  anchorKey: string;
  policy: AnchorQueuePolicy;
  enqueuedAt: string;
  enqueuedMs: number;
  settled: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  signal: AbortSignal | null;
  abortHandler: (() => void) | null;
  resolve: () => void;
  reject: (err: Error) => void;
}

interface InternalActiveTask {
  entryId: string;
  meta: AnchorQueueTaskMeta;
  anchorKey: string;
  policy: AnchorQueuePolicy;
  enqueuedAt: string;
  startedAt: string;
  startedMs: number;
  controller: AbortController;
  abortedReason: string | null;
  abortMessage: string | null;
  donePromise: Promise<void>;
  onAborted: () => void;
  forceSettleDispose: () => void;
}

interface AnchorBucket {
  anchorKey: string;
  policy: AnchorQueuePolicy;
  maxConcurrency: number;
  reservedSlots: number;
  active: Map<string, InternalActiveTask>;
  waiters: InternalWaiter[];
}

const DEFAULT_PARALLEL_CONCURRENCY = 4;
const DEFAULT_ABORT_GRACE_MS = 5000;
const DEFAULT_DISPOSE_DRAIN_TIMEOUT_MS = 5000;
const DEFAULT_SINGLETON_KEY = "global:desktop";

function nonEmpty(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function normalizeOwnerRef(ref: unknown): NormalizedOwner {
  if (typeof ref === "string") {
    return { sessionId: null, sessionPath: nonEmpty(ref), agentId: null };
  }
  const obj = (ref && typeof ref === "object" ? ref : {}) as Record<string, unknown>;
  return {
    sessionId: nonEmpty(obj.sessionId),
    sessionPath: nonEmpty(obj.sessionPath),
    agentId: nonEmpty(obj.agentId),
  };
}

/**
 * Session reference matching semantics aligned with ComputerUseQueue / ComputerHost.
 */
function matchesSessionRef(meta: AnchorQueueTaskMeta, sessionRef: unknown): boolean {
  const target = normalizeOwnerRef(sessionRef);
  if (target.agentId && meta.agentId !== target.agentId) return false;
  if (target.sessionId && meta.sessionId) return meta.sessionId === target.sessionId;
  if (target.sessionId && !meta.sessionId && target.sessionPath) {
    return meta.sessionPath === target.sessionPath;
  }
  return Boolean(target.sessionPath && meta.sessionPath === target.sessionPath);
}

function resolveNonNegativeTimeout(override: number | undefined, fallback: number): number {
  if (typeof override === "number" && Number.isFinite(override) && override >= 0) {
    return override;
  }
  return fallback;
}

/**
 * Generalized resource-anchor FIFO queue scheduler supporting three policies:
 * - parallel: bounded concurrency fan-out
 * - keyed: strict FIFO serialization per resource anchor (git:<root>, worktree:<path>, dir:<path>, profile:<id>)
 * - singleton: single global FIFO queue (e.g. global:desktop)
 */
export class AnchorQueueScheduler {
  private readonly _now: () => number;
  private readonly _defaultParallelConcurrency: number;
  private readonly _defaultWaitTimeoutMs: number;
  private readonly _defaultRunTimeoutMs: number;
  private readonly _defaultAbortGraceMs: number;
  private readonly _defaultDisposeDrainTimeoutMs: number;
  private readonly _defaultSingletonKey: string;
  private readonly _buckets = new Map<string, AnchorBucket>();
  private _disposed = false;

  constructor(options: AnchorQueueSchedulerOptions = {}) {
    this._now = options.now ?? (() => Date.now());
    this._defaultParallelConcurrency = Math.max(
      1,
      Math.floor(options.defaultParallelConcurrency ?? DEFAULT_PARALLEL_CONCURRENCY),
    );
    this._defaultWaitTimeoutMs = resolveNonNegativeTimeout(options.defaultWaitTimeoutMs, 0);
    this._defaultRunTimeoutMs = resolveNonNegativeTimeout(options.defaultRunTimeoutMs, 0);
    this._defaultAbortGraceMs = resolveNonNegativeTimeout(
      options.defaultAbortGraceMs,
      DEFAULT_ABORT_GRACE_MS,
    );
    this._defaultDisposeDrainTimeoutMs = resolveNonNegativeTimeout(
      options.defaultDisposeDrainTimeoutMs,
      DEFAULT_DISPOSE_DRAIN_TIMEOUT_MS,
    );
    this._defaultSingletonKey = nonEmpty(options.defaultSingletonKey) || DEFAULT_SINGLETON_KEY;
  }

  get disposed(): boolean {
    return this._disposed;
  }

  /**
   * Schedule a task under the requested concurrency policy and anchor key.
   */
  async schedule<T>(
    options: AnchorQueueScheduleOptions,
    runner: (ctx: AnchorQueueRunContext) => Promise<T> | T,
  ): Promise<T> {
    const owner = normalizeOwnerRef(options.owner ?? null);
    const taskId = nonEmpty(options.taskId) || crypto.randomUUID();
    const meta: AnchorQueueTaskMeta = {
      taskId,
      label: nonEmpty(options.label),
      role: nonEmpty(options.role),
      sessionId: owner.sessionId,
      sessionPath: owner.sessionPath,
      agentId: owner.agentId,
    };

    if (this._disposed) {
      throw new AnchorQueueError(
        ANCHOR_QUEUE_ERRORS.QUEUE_ABORTED,
        "AnchorQueueScheduler has been disposed.",
        { reason: "scheduler-disposed", ...meta },
      );
    }

    const { anchorKey, maxConcurrency, explicitMaxConcurrency } = this._resolveBucketSpec(options);
    const signal = options.signal ?? null;
    if (signal?.aborted) {
      throw new AnchorQueueError(
        ANCHOR_QUEUE_ERRORS.QUEUE_ABORTED,
        "Queued task was aborted before scheduling.",
        { reason: "signal-aborted", anchorKey, ...meta },
      );
    }

    const enqueuedMs = this._now();
    const enqueuedAt = new Date(enqueuedMs).toISOString();
    const bucket = this._getOrCreateBucket(
      anchorKey,
      options.policy,
      maxConcurrency,
      explicitMaxConcurrency,
    );

    let reservedByPromotion = false;
    if (
      bucket.active.size + bucket.reservedSlots >= bucket.maxConcurrency ||
      bucket.waiters.length > 0
    ) {
      const waitTimeoutMs = resolveNonNegativeTimeout(options.waitTimeoutMs, this._defaultWaitTimeoutMs);
      await this._enqueueWaiter(bucket, meta, enqueuedMs, enqueuedAt, signal, waitTimeoutMs);
      reservedByPromotion = true;
    }

    if (reservedByPromotion) {
      bucket.reservedSlots = Math.max(0, bucket.reservedSlots - 1);
    }

    if (this._disposed || signal?.aborted) {
      this._pumpBucket(bucket);
      this._pruneBucketIfEmpty(bucket);
      throw new AnchorQueueError(
        ANCHOR_QUEUE_ERRORS.QUEUE_ABORTED,
        this._disposed
          ? "AnchorQueueScheduler was disposed before task could start."
          : "Task was aborted before execution started.",
        {
          reason: this._disposed ? "scheduler-disposed" : "signal-aborted",
          anchorKey,
          ...meta,
        },
      );
    }

    return await this._runActiveTask(
      bucket,
      meta,
      enqueuedAt,
      signal,
      options.runTimeoutMs,
      options.abortGraceMs,
      runner,
    );
  }

  /**
   * Cancel all queued waiters and abort all active tasks belonging to the given session reference.
   */
  abortSession(
    sessionRef: unknown,
    message = "Anchor queue task cancelled because the session ended.",
  ): number {
    let aborted = 0;
    for (const bucket of [...this._buckets.values()]) {
      for (const waiter of [...bucket.waiters]) {
        if (!matchesSessionRef(waiter.meta, sessionRef)) continue;
        if (
          this._rejectWaiter(
            bucket,
            waiter,
            new AnchorQueueError(ANCHOR_QUEUE_ERRORS.QUEUE_ABORTED, message, {
              reason: "session-aborted",
              anchorKey: bucket.anchorKey,
              ...waiter.meta,
            }),
          )
        ) {
          aborted += 1;
        }
      }

      for (const active of [...bucket.active.values()]) {
        if (!matchesSessionRef(active.meta, sessionRef)) continue;
        if (!active.controller.signal.aborted) {
          active.abortedReason = "session-aborted";
          active.abortMessage = message;
          active.controller.abort();
          active.onAborted();
          aborted += 1;
        }
      }
      this._pruneBucketIfEmpty(bucket);
    }
    return aborted;
  }

  /**
   * Gracefully dispose the scheduler: cancel all queued waiters, abort active tasks,
   * and wait up to drainTimeoutMs (0 = force-settle immediately) for active tasks to settle.
   */
  async dispose(
    message = "AnchorQueueScheduler is shutting down.",
    options: AnchorQueueDisposeOptions = {},
  ): Promise<void> {
    this._disposed = true;
    const activeTasks: InternalActiveTask[] = [];
    const activeDonePromises: Promise<void>[] = [];

    for (const bucket of [...this._buckets.values()]) {
      for (const waiter of [...bucket.waiters]) {
        this._rejectWaiter(
          bucket,
          waiter,
          new AnchorQueueError(ANCHOR_QUEUE_ERRORS.QUEUE_ABORTED, message, {
            reason: "scheduler-disposed",
            anchorKey: bucket.anchorKey,
            ...waiter.meta,
          }),
        );
      }

      for (const active of [...bucket.active.values()]) {
        if (!active.controller.signal.aborted) {
          active.abortedReason = "scheduler-disposed";
          active.abortMessage = message;
          active.controller.abort();
        }
        activeTasks.push(active);
        activeDonePromises.push(active.donePromise);
      }
      this._pruneBucketIfEmpty(bucket);
    }

    if (activeDonePromises.length === 0) return;

    const drainTimeoutMs = resolveNonNegativeTimeout(
      options.drainTimeoutMs,
      this._defaultDisposeDrainTimeoutMs,
    );
    if (drainTimeoutMs === 0) {
      for (const active of activeTasks) {
        active.forceSettleDispose();
      }
      return;
    }

    let drainTimer: ReturnType<typeof setTimeout> | null = null;
    await Promise.race([
      Promise.allSettled(activeDonePromises),
      new Promise<void>((resolve) => {
        drainTimer = setTimeout(() => {
          for (const active of activeTasks) {
            active.forceSettleDispose();
          }
          resolve();
        }, drainTimeoutMs);
        drainTimer.unref?.();
      }),
    ]);
    if (drainTimer) {
      clearTimeout(drainTimer);
    }
  }

  getAnchorSnapshot(anchorKey: string, now = this._now()): AnchorQueueBucketSnapshot | null {
    const bucket = this._buckets.get(anchorKey);
    if (!bucket) return null;
    return this._snapshotBucket(bucket, now);
  }

  getSnapshot(now = this._now()): AnchorQueueSnapshot {
    let totalActive = 0;
    let totalQueued = 0;
    const anchors: Record<string, AnchorQueueBucketSnapshot> = Object.create(null);

    for (const [key, bucket] of this._buckets.entries()) {
      const snap = this._snapshotBucket(bucket, now);
      totalActive += snap.activeCount;
      totalQueued += snap.queueLength;
      Object.defineProperty(anchors, key, {
        value: snap,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }

    return {
      disposed: this._disposed,
      totalActive,
      totalQueued,
      anchors,
    };
  }

  private _resolveBucketSpec(options: AnchorQueueScheduleOptions): {
    anchorKey: string;
    maxConcurrency: number;
    explicitMaxConcurrency: boolean;
  } {
    switch (options.policy) {
      case "parallel": {
        const key = nonEmpty(options.anchorKey) || "parallel";
        const hasExplicitCap =
          typeof options.maxConcurrency === "number" &&
          Number.isFinite(options.maxConcurrency) &&
          options.maxConcurrency >= 1;
        const cap = hasExplicitCap
          ? Math.floor(options.maxConcurrency!)
          : this._defaultParallelConcurrency;
        return { anchorKey: key, maxConcurrency: cap, explicitMaxConcurrency: hasExplicitCap };
      }

      case "singleton": {
        const key = nonEmpty(options.anchorKey) || this._defaultSingletonKey;
        return { anchorKey: key, maxConcurrency: 1, explicitMaxConcurrency: false };
      }

      case "keyed": {
        const key = nonEmpty(options.anchorKey);
        if (!key) {
          throw new AnchorQueueError(
            ANCHOR_QUEUE_ERRORS.INVALID_POLICY,
            "Keyed anchor policy requires a non-empty anchorKey.",
            { policy: options.policy },
          );
        }
        return { anchorKey: key, maxConcurrency: 1, explicitMaxConcurrency: false };
      }

      default:
        throw new AnchorQueueError(
          ANCHOR_QUEUE_ERRORS.INVALID_POLICY,
          `Unsupported anchor queue policy: ${String(options.policy)}`,
          { policy: options.policy },
        );
    }
  }

  private _getOrCreateBucket(
    anchorKey: string,
    policy: AnchorQueuePolicy,
    maxConcurrency: number,
    explicitMaxConcurrency: boolean,
  ): AnchorBucket {
    const existing = this._buckets.get(anchorKey);
    if (existing) {
      if (existing.policy !== policy) {
        throw new AnchorQueueError(
          ANCHOR_QUEUE_ERRORS.INVALID_POLICY,
          `Anchor "${anchorKey}" is already active with policy "${existing.policy}" and cannot be scheduled with policy "${policy}".`,
          { anchorKey, existingPolicy: existing.policy, requestedPolicy: policy },
        );
      }
      if (policy === "parallel" && explicitMaxConcurrency && existing.maxConcurrency !== maxConcurrency) {
        const increased = maxConcurrency > existing.maxConcurrency;
        existing.maxConcurrency = maxConcurrency;
        if (increased) {
          this._pumpBucket(existing);
        }
      }
      return existing;
    }
    const bucket: AnchorBucket = {
      anchorKey,
      policy,
      maxConcurrency,
      reservedSlots: 0,
      active: new Map(),
      waiters: [],
    };
    this._buckets.set(anchorKey, bucket);
    return bucket;
  }

  private _enqueueWaiter(
    bucket: AnchorBucket,
    meta: AnchorQueueTaskMeta,
    enqueuedMs: number,
    enqueuedAt: string,
    signal: AbortSignal | null,
    waitTimeoutMs: number,
  ): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const waiter: InternalWaiter = {
        meta,
        anchorKey: bucket.anchorKey,
        policy: bucket.policy,
        enqueuedAt,
        enqueuedMs,
        settled: false,
        timer: null,
        signal,
        abortHandler: null,
        resolve,
        reject,
      };

      bucket.waiters.push(waiter);

      if (signal) {
        const onAbort = () => {
          const position = bucket.waiters.indexOf(waiter) + 1;
          this._rejectWaiter(
            bucket,
            waiter,
            new AnchorQueueError(
              ANCHOR_QUEUE_ERRORS.QUEUE_ABORTED,
              `Queue wait aborted for anchor "${bucket.anchorKey}".`,
              { reason: "signal-aborted", anchorKey: bucket.anchorKey, queuePosition: position, ...meta },
            ),
          );
        };
        waiter.abortHandler = onAbort;
        signal.addEventListener("abort", onAbort, { once: true });
        if (signal.aborted && !waiter.settled) {
          onAbort();
          return;
        }
      }

      if (!waiter.settled && waitTimeoutMs > 0 && Number.isFinite(waitTimeoutMs)) {
        waiter.timer = setTimeout(() => {
          const position = bucket.waiters.indexOf(waiter) + 1;
          this._rejectWaiter(
            bucket,
            waiter,
            new AnchorQueueError(
              ANCHOR_QUEUE_ERRORS.QUEUE_TIMEOUT,
              `Timed out after ${waitTimeoutMs}ms waiting for anchor "${bucket.anchorKey}".`,
              {
                reason: "queue-timeout",
                timeoutMs: waitTimeoutMs,
                anchorKey: bucket.anchorKey,
                queuePosition: position,
                ...meta,
              },
            ),
          );
        }, waitTimeoutMs);
        waiter.timer.unref?.();
      }
    });
  }

  private _runActiveTask<T>(
    bucket: AnchorBucket,
    meta: AnchorQueueTaskMeta,
    enqueuedAt: string,
    callerSignal: AbortSignal | null,
    runTimeoutOverride: number | undefined,
    abortGraceOverride: number | undefined,
    runner: (ctx: AnchorQueueRunContext) => Promise<T> | T,
  ): Promise<T> {
    const entryId = crypto.randomUUID();
    const taskController = new AbortController();
    const startedMs = this._now();
    const startedAt = new Date(startedMs).toISOString();
    const runTimeoutMs = resolveNonNegativeTimeout(runTimeoutOverride, this._defaultRunTimeoutMs);
    const abortGraceMs = resolveNonNegativeTimeout(abortGraceOverride, this._defaultAbortGraceMs);

    let resolveDone!: () => void;
    const donePromise = new Promise<void>((res) => {
      resolveDone = res;
    });

    let slotReleased = false;
    const releaseSlot = () => {
      if (slotReleased) return;
      slotReleased = true;
      bucket.active.delete(entryId);
      this._pumpBucket(bucket);
      this._pruneBucketIfEmpty(bucket);
    };

    return new Promise<T>((resolveOuter, rejectOuter) => {
      let outerSettled = false;
      let runTimer: ReturnType<typeof setTimeout> | null = null;
      let abortGraceTimer: ReturnType<typeof setTimeout> | null = null;
      let callerAbortHandler: (() => void) | null = null;

      const cleanupListeners = () => {
        if (runTimer) {
          clearTimeout(runTimer);
          runTimer = null;
        }
        if (abortGraceTimer) {
          clearTimeout(abortGraceTimer);
          abortGraceTimer = null;
        }
        if (callerSignal && callerAbortHandler) {
          callerSignal.removeEventListener("abort", callerAbortHandler);
          callerAbortHandler = null;
        }
      };

      const settleResolve = (value: T) => {
        if (outerSettled) return;
        outerSettled = true;
        resolveOuter(value);
      };

      const settleReject = (err: unknown) => {
        if (outerSettled) return;
        outerSettled = true;
        rejectOuter(err);
      };

      const forceSettleAborted = (fallbackReason: string, extraDetails?: Record<string, unknown>) => {
        cleanupListeners();
        releaseSlot();
        resolveDone();
        settleReject(
          new AnchorQueueError(
            ANCHOR_QUEUE_ERRORS.QUEUE_ABORTED,
            activeTask.abortMessage || `Task aborted on anchor "${bucket.anchorKey}".`,
            {
              reason: activeTask.abortedReason || fallbackReason,
              anchorKey: bucket.anchorKey,
              ...meta,
              ...extraDetails,
            },
          ),
        );
      };

      const startAbortGraceTimer = () => {
        if (slotReleased || outerSettled || abortGraceTimer) return;
        if (abortGraceMs === 0) {
          forceSettleAborted("abort-grace-timeout", { abortGraceMs: 0, forcedRelease: true });
          return;
        }
        abortGraceTimer = setTimeout(() => {
          forceSettleAborted("abort-grace-timeout", { abortGraceMs, forcedRelease: true });
        }, abortGraceMs);
        abortGraceTimer.unref?.();
      };

      const activeTask: InternalActiveTask = {
        entryId,
        meta,
        anchorKey: bucket.anchorKey,
        policy: bucket.policy,
        enqueuedAt,
        startedAt,
        startedMs,
        controller: taskController,
        abortedReason: null,
        abortMessage: null,
        donePromise,
        onAborted: startAbortGraceTimer,
        forceSettleDispose: () => {
          forceSettleAborted("scheduler-disposed", { forcedRelease: true });
        },
      };
      bucket.active.set(entryId, activeTask);

      if (callerSignal) {
        callerAbortHandler = () => {
          if (!taskController.signal.aborted) {
            activeTask.abortedReason = "signal-aborted";
            activeTask.abortMessage = `Task aborted while running on anchor "${bucket.anchorKey}".`;
            taskController.abort();
            startAbortGraceTimer();
          }
        };
        callerSignal.addEventListener("abort", callerAbortHandler, { once: true });
        if (callerSignal.aborted) {
          callerAbortHandler();
        }
      }

      if (runTimeoutMs > 0 && Number.isFinite(runTimeoutMs)) {
        runTimer = setTimeout(() => {
          activeTask.abortedReason = "run-timeout";
          activeTask.abortMessage = `Task timed out after ${runTimeoutMs}ms on anchor "${bucket.anchorKey}".`;
          if (!taskController.signal.aborted) {
            taskController.abort();
          }
          cleanupListeners();
          releaseSlot();
          resolveDone();
          settleReject(
            new AnchorQueueError(
              ANCHOR_QUEUE_ERRORS.RUN_TIMEOUT,
              activeTask.abortMessage,
              {
                reason: "run-timeout",
                timeoutMs: runTimeoutMs,
                anchorKey: bucket.anchorKey,
                ...meta,
              },
            ),
          );
        }, runTimeoutMs);
        runTimer.unref?.();
      }

      Promise.resolve()
        .then(() =>
          runner({
            taskId: meta.taskId,
            anchorKey: bucket.anchorKey,
            policy: bucket.policy,
            signal: taskController.signal,
          }),
        )
        .then(
          (result) => {
            cleanupListeners();
            releaseSlot();
            resolveDone();
            if (activeTask.abortedReason === "run-timeout") return;
            if (activeTask.abortedReason) {
              settleReject(
                new AnchorQueueError(
                  ANCHOR_QUEUE_ERRORS.QUEUE_ABORTED,
                  activeTask.abortMessage || `Task aborted on anchor "${bucket.anchorKey}".`,
                  {
                    reason: activeTask.abortedReason,
                    anchorKey: bucket.anchorKey,
                    ...meta,
                  },
                ),
              );
              return;
            }
            settleResolve(result);
          },
          (err) => {
            cleanupListeners();
            releaseSlot();
            resolveDone();
            if (activeTask.abortedReason === "run-timeout") return;
            if (activeTask.abortedReason) {
              settleReject(
                new AnchorQueueError(
                  ANCHOR_QUEUE_ERRORS.QUEUE_ABORTED,
                  activeTask.abortMessage || `Task aborted on anchor "${bucket.anchorKey}".`,
                  {
                    reason: activeTask.abortedReason,
                    anchorKey: bucket.anchorKey,
                    ...meta,
                  },
                ),
              );
              return;
            }
            settleReject(err);
          },
        );
    });
  }

  private _pumpBucket(bucket: AnchorBucket): void {
    if (this._disposed) return;
    while (
      bucket.active.size + bucket.reservedSlots < bucket.maxConcurrency &&
      bucket.waiters.length > 0
    ) {
      const waiter = bucket.waiters.shift();
      if (!waiter || waiter.settled) continue;
      waiter.settled = true;
      bucket.reservedSlots += 1;
      this._cleanupWaiter(waiter);
      waiter.resolve();
    }
  }

  private _cleanupWaiter(waiter: InternalWaiter): void {
    if (waiter.timer) {
      clearTimeout(waiter.timer);
      waiter.timer = null;
    }
    if (waiter.signal && waiter.abortHandler) {
      waiter.signal.removeEventListener("abort", waiter.abortHandler);
      waiter.abortHandler = null;
    }
  }

  private _rejectWaiter(bucket: AnchorBucket, waiter: InternalWaiter, err: Error): boolean {
    if (waiter.settled) return false;
    waiter.settled = true;
    const idx = bucket.waiters.indexOf(waiter);
    if (idx !== -1) bucket.waiters.splice(idx, 1);
    this._cleanupWaiter(waiter);
    waiter.reject(err);
    return true;
  }

  private _pruneBucketIfEmpty(bucket: AnchorBucket): void {
    if (bucket.active.size === 0 && bucket.waiters.length === 0 && bucket.reservedSlots === 0) {
      this._buckets.delete(bucket.anchorKey);
    }
  }

  private _snapshotBucket(bucket: AnchorBucket, now: number): AnchorQueueBucketSnapshot {
    const holders: AnchorQueueHolderSnapshot[] = [...bucket.active.values()].map((active) => ({
      ...active.meta,
      anchorKey: active.anchorKey,
      policy: active.policy,
      enqueuedAt: active.enqueuedAt,
      startedAt: active.startedAt,
      runMs: Math.max(0, now - active.startedMs),
    }));

    const waiters: AnchorQueueWaiterSnapshot[] = bucket.waiters.map((waiter, idx) => ({
      ...waiter.meta,
      anchorKey: waiter.anchorKey,
      policy: waiter.policy,
      position: idx + 1,
      waitMs: Math.max(0, now - waiter.enqueuedMs),
      enqueuedAt: waiter.enqueuedAt,
    }));

    return {
      anchorKey: bucket.anchorKey,
      policy: bucket.policy,
      maxConcurrency: bucket.maxConcurrency,
      activeCount: holders.length,
      queueLength: waiters.length,
      holders,
      waiters,
    };
  }
}
