import type { ProviderRuntimePolicy } from "./provider-types.ts";

export const LOCAL_RUNTIME_QUEUE_ERRORS = Object.freeze({
  QUEUE_ABORTED: "LOCAL_RUNTIME_QUEUE_ABORTED",
  QUEUE_TIMEOUT: "LOCAL_RUNTIME_QUEUE_TIMEOUT",
  BACKGROUND_DISABLED: "LOCAL_RUNTIME_BACKGROUND_DISABLED",
} as const);

export type LocalRuntimeQueueErrorCode =
  (typeof LOCAL_RUNTIME_QUEUE_ERRORS)[keyof typeof LOCAL_RUNTIME_QUEUE_ERRORS];

export class LocalRuntimeQueueError extends Error {
  readonly code: LocalRuntimeQueueErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(
    code: LocalRuntimeQueueErrorCode,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "LocalRuntimeQueueError";
    this.code = code;
    if (details) this.details = details;
  }
}

export type LocalRuntimePriority = "foreground" | "background";

export interface LocalRuntimeAnchorInput {
  id: string;
  baseUrl?: string | null;
  runtimePolicy?: Partial<ProviderRuntimePolicy> | null;
}

export interface LocalRuntimeScheduleOptions {
  anchorKey: string;
  maxConcurrentRequests?: number;
  allowBackgroundTasks?: boolean;
  priority?: LocalRuntimePriority;
  workload?: "chat" | "judge" | "speechRecognition" | "speechGeneration" | "other";
  signal?: AbortSignal | null;
  queueTimeoutMs?: number;
}

export interface LocalRuntimeAnchorSnapshot {
  anchorKey: string;
  maxConcurrentRequests: number;
  activeCount: number;
  foregroundQueued: number;
  backgroundQueued: number;
}

export interface LocalRuntimeSchedulerSnapshot {
  totalActive: number;
  totalQueued: number;
  anchors: Record<string, LocalRuntimeAnchorSnapshot>;
}

interface QueuedWaiter {
  priority: LocalRuntimePriority;
  workload: string;
  grant: () => void;
  reject: (err: Error) => void;
  cleanup: () => void;
}

interface AnchorBucket {
  anchorKey: string;
  maxConcurrentRequests: number;
  activeCount: number;
  foregroundQueue: QueuedWaiter[];
  backgroundQueue: QueuedWaiter[];
}

/**
 * Resolve the shared hardware/endpoint concurrency anchor key for a `local-runtime` provider.
 * Providers sharing the same local endpoint origin or explicit `hardwareAnchorKey` share one queue
 * across chat, judge, STT, and TTS workloads so local GPUs/VRAM are never overloaded concurrently.
 */
export function resolveLocalRuntimeAnchorKey(provider: LocalRuntimeAnchorInput): string {
  const explicit = provider.runtimePolicy?.hardwareAnchorKey;
  if (typeof explicit === "string" && explicit.trim()) {
    return explicit.trim();
  }
  if (typeof provider.baseUrl === "string" && provider.baseUrl.trim()) {
    try {
      const parsed = new URL(provider.baseUrl.trim());
      return `local-runtime:${parsed.origin}`;
    } catch {
      // fall through to provider id
    }
  }
  return `local-runtime:${provider.id}`;
}

function normalizeConcurrency(value: number | null | undefined, fallback = 1): number {
  if (typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 128) {
    return value;
  }
  return fallback;
}

/**
 * Priority-aware hardware-anchor concurrency scheduler for `local-runtime` providers.
 * Enforces slot limits per hardware anchor and prioritizes interactive foreground turns
 * ahead of background/subagent/judge/media workloads.
 */
export class LocalRuntimeScheduler {
  private readonly _buckets = new Map<string, AnchorBucket>();

  private _getOrCreateBucket(anchorKey: string, maxConcurrentRequests?: number): AnchorBucket {
    let bucket = this._buckets.get(anchorKey);
    if (!bucket) {
      bucket = {
        anchorKey,
        maxConcurrentRequests: normalizeConcurrency(maxConcurrentRequests, 1),
        activeCount: 0,
        foregroundQueue: [],
        backgroundQueue: [],
      };
      this._buckets.set(anchorKey, bucket);
    } else if (typeof maxConcurrentRequests === "number") {
      bucket.maxConcurrentRequests = normalizeConcurrency(maxConcurrentRequests, bucket.maxConcurrentRequests);
    }
    return bucket;
  }

  /**
   * Dynamically adapt the concurrency cap for an anchor (e.g. after probing `/slots` on llama-server).
   */
  updateSlotLimit(anchorKey: string, maxConcurrentRequests: number): void {
    const bucket = this._getOrCreateBucket(anchorKey, maxConcurrentRequests);
    bucket.maxConcurrentRequests = normalizeConcurrency(maxConcurrentRequests, bucket.maxConcurrentRequests);
    this._drain(bucket);
  }

  private _drain(bucket: AnchorBucket): void {
    while (bucket.activeCount < bucket.maxConcurrentRequests) {
      const next = bucket.foregroundQueue.shift() ?? bucket.backgroundQueue.shift();
      if (!next) break;
      next.cleanup();
      bucket.activeCount += 1;
      next.grant();
    }
    if (
      bucket.activeCount === 0
      && bucket.foregroundQueue.length === 0
      && bucket.backgroundQueue.length === 0
    ) {
      this._buckets.delete(bucket.anchorKey);
    }
  }

  async schedule<T>(
    options: LocalRuntimeScheduleOptions,
    runner: () => Promise<T> | T,
  ): Promise<T> {
    const anchorKey = options.anchorKey.trim();
    if (!anchorKey) {
      throw new Error("LocalRuntimeScheduler requires a non-empty anchorKey.");
    }
    const priority: LocalRuntimePriority = options.priority ?? "foreground";
    if (priority === "background" && options.allowBackgroundTasks === false) {
      throw new LocalRuntimeQueueError(
        LOCAL_RUNTIME_QUEUE_ERRORS.BACKGROUND_DISABLED,
        `Local runtime anchor "${anchorKey}" does not allow background tasks.`,
        { anchorKey, workload: options.workload ?? "other" },
      );
    }
    if (options.signal?.aborted) {
      throw new LocalRuntimeQueueError(
        LOCAL_RUNTIME_QUEUE_ERRORS.QUEUE_ABORTED,
        `Local runtime request on "${anchorKey}" was aborted before queuing.`,
        { anchorKey },
      );
    }

    const bucket = this._getOrCreateBucket(anchorKey, options.maxConcurrentRequests);

    if (bucket.activeCount < bucket.maxConcurrentRequests) {
      bucket.activeCount += 1;
    } else {
      await new Promise<void>((resolve, reject) => {
        const queue = priority === "foreground" ? bucket.foregroundQueue : bucket.backgroundQueue;
        let timer: ReturnType<typeof setTimeout> | null = null;
        let settled = false;

        const removeFromQueue = () => {
          const idx = queue.indexOf(waiter);
          if (idx !== -1) queue.splice(idx, 1);
        };

        const cleanup = () => {
          if (timer) {
            clearTimeout(timer);
            timer = null;
          }
          if (options.signal) {
            options.signal.removeEventListener("abort", onAbort);
          }
        };

        const onAbort = () => {
          if (settled) return;
          settled = true;
          removeFromQueue();
          cleanup();
          reject(
            new LocalRuntimeQueueError(
              LOCAL_RUNTIME_QUEUE_ERRORS.QUEUE_ABORTED,
              `Local runtime request on "${anchorKey}" was aborted while waiting in queue.`,
              { anchorKey },
            ),
          );
          this._drain(bucket);
        };

        const waiter: QueuedWaiter = {
          priority,
          workload: options.workload ?? "other",
          grant: () => {
            if (settled) return;
            settled = true;
            resolve();
          },
          reject: (err) => {
            if (settled) return;
            settled = true;
            reject(err);
          },
          cleanup,
        };

        if (options.signal) {
          options.signal.addEventListener("abort", onAbort, { once: true });
        }

        if (typeof options.queueTimeoutMs === "number" && options.queueTimeoutMs > 0) {
          timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            removeFromQueue();
            cleanup();
            reject(
              new LocalRuntimeQueueError(
                LOCAL_RUNTIME_QUEUE_ERRORS.QUEUE_TIMEOUT,
                `Local runtime request on "${anchorKey}" timed out waiting in queue after ${options.queueTimeoutMs}ms.`,
                { anchorKey, queueTimeoutMs: options.queueTimeoutMs },
              ),
            );
            this._drain(bucket);
          }, options.queueTimeoutMs);
          timer.unref?.();
        }

        queue.push(waiter);
      });
    }

    try {
      return await runner();
    } finally {
      bucket.activeCount = Math.max(0, bucket.activeCount - 1);
      this._drain(bucket);
    }
  }

  getSnapshot(): LocalRuntimeSchedulerSnapshot {
    const anchors: Record<string, LocalRuntimeAnchorSnapshot> = {};
    let totalActive = 0;
    let totalQueued = 0;
    for (const [key, bucket] of this._buckets.entries()) {
      const queued = bucket.foregroundQueue.length + bucket.backgroundQueue.length;
      totalActive += bucket.activeCount;
      totalQueued += queued;
      anchors[key] = {
        anchorKey: key,
        maxConcurrentRequests: bucket.maxConcurrentRequests,
        activeCount: bucket.activeCount,
        foregroundQueued: bucket.foregroundQueue.length,
        backgroundQueued: bucket.backgroundQueue.length,
      };
    }
    return { totalActive, totalQueued, anchors };
  }
}
