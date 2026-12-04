import { describe, expect, it, vi } from "vitest";
import {
  ANCHOR_QUEUE_ERRORS,
  AnchorQueueScheduler,
} from "../core/subagent/anchor-queue-scheduler.ts";

interface Deferred<T = void> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
}

function createDeferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("AnchorQueueScheduler", () => {
  it("supports bounded parallel fan-out and queues excess tasks in FIFO order", async () => {
    const scheduler = new AnchorQueueScheduler({ defaultParallelConcurrency: 2 });
    const started: string[] = [];
    const gates = [createDeferred(), createDeferred(), createDeferred(), createDeferred()];

    const tasks = gates.map((gate, idx) =>
      scheduler.schedule(
        {
          policy: "parallel",
          taskId: `p-${idx + 1}`,
          role: "research",
          owner: { sessionPath: "/tmp/s1.jsonl" },
        },
        async () => {
          started.push(`p-${idx + 1}`);
          await gate.promise;
          return idx + 1;
        },
      ),
    );

    await vi.waitFor(() => expect(started).toEqual(["p-1", "p-2"]));
    const snap = scheduler.getSnapshot();
    expect(snap.totalActive).toBe(2);
    expect(snap.totalQueued).toBe(2);
    expect(snap.anchors.parallel?.waiters.map((w) => w.taskId)).toEqual(["p-3", "p-4"]);
    expect(snap.anchors.parallel?.waiters.map((w) => w.position)).toEqual([1, 2]);

    gates[0].resolve();
    await vi.waitFor(() => expect(started).toEqual(["p-1", "p-2", "p-3"]));

    gates[1].resolve();
    await vi.waitFor(() => expect(started).toEqual(["p-1", "p-2", "p-3", "p-4"]));

    gates[2].resolve();
    gates[3].resolve();

    await expect(Promise.all(tasks)).resolves.toEqual([1, 2, 3, 4]);
    expect(scheduler.getSnapshot()).toMatchObject({ totalActive: 0, totalQueued: 0 });
  });

  it("serializes same-anchor keyed tasks in strict FIFO order while running distinct anchors in parallel", async () => {
    const scheduler = new AnchorQueueScheduler();
    const events: string[] = [];
    const gateA1 = createDeferred();
    const gateA2 = createDeferred();
    const gateB1 = createDeferred();

    const taskA1 = scheduler.schedule(
      { policy: "keyed", anchorKey: "git:/repo/alpha", taskId: "a-1", role: "coding" },
      async () => {
        events.push("start:a-1");
        await gateA1.promise;
        events.push("end:a-1");
        return "a-1";
      },
    );
    const taskA2 = scheduler.schedule(
      { policy: "keyed", anchorKey: "git:/repo/alpha", taskId: "a-2", role: "coding" },
      async () => {
        events.push("start:a-2");
        await gateA2.promise;
        events.push("end:a-2");
        return "a-2";
      },
    );
    const taskB1 = scheduler.schedule(
      { policy: "keyed", anchorKey: "git:/repo/beta", taskId: "b-1", role: "coding" },
      async () => {
        events.push("start:b-1");
        await gateB1.promise;
        events.push("end:b-1");
        return "b-1";
      },
    );

    // Alpha #1 and Beta #1 run concurrently; Alpha #2 waits behind Alpha #1.
    await vi.waitFor(() => expect(events).toContain("start:a-1"));
    await vi.waitFor(() => expect(events).toContain("start:b-1"));
    expect(events).not.toContain("start:a-2");

    const alphaSnap = scheduler.getAnchorSnapshot("git:/repo/alpha");
    expect(alphaSnap?.activeCount).toBe(1);
    expect(alphaSnap?.queueLength).toBe(1);
    expect(alphaSnap?.holders[0]?.taskId).toBe("a-1");
    expect(alphaSnap?.waiters[0]?.taskId).toBe("a-2");

    gateB1.resolve();
    await expect(taskB1).resolves.toBe("b-1");
    expect(events).not.toContain("start:a-2");

    gateA1.resolve();
    await vi.waitFor(() => expect(events).toContain("start:a-2"));
    gateA2.resolve();

    await expect(taskA1).resolves.toBe("a-1");
    await expect(taskA2).resolves.toBe("a-2");
    expect(events.indexOf("end:a-1")).toBeLessThan(events.indexOf("start:a-2"));
  });

  it("prevents a newly arriving task from barging ahead of a promoted FIFO waiter", async () => {
    const scheduler = new AnchorQueueScheduler();
    const order: string[] = [];
    const gate1 = createDeferred();
    const gate2 = createDeferred();

    const t1 = scheduler.schedule(
      { policy: "keyed", anchorKey: "git:/repo/barge", taskId: "t-1" },
      async () => {
        order.push("start:t-1");
        await gate1.promise;
        order.push("end:t-1");
      },
    );
    const t2 = scheduler.schedule(
      { policy: "keyed", anchorKey: "git:/repo/barge", taskId: "t-2" },
      async () => {
        order.push("start:t-2");
        await gate2.promise;
        order.push("end:t-2");
      },
    );

    await vi.waitFor(() => expect(order).toEqual(["start:t-1"]));
    // Complete t-1 and immediately schedule t-3 in the same turn to test slot reservation.
    gate1.resolve();
    await t1;
    const t3 = scheduler.schedule(
      { policy: "keyed", anchorKey: "git:/repo/barge", taskId: "t-3" },
      async () => {
        order.push("start:t-3");
        order.push("end:t-3");
      },
    );

    await vi.waitFor(() => expect(order).toContain("start:t-2"));
    expect(order).not.toContain("start:t-3");

    gate2.resolve();
    await Promise.all([t2, t3]);
    expect(order).toEqual([
      "start:t-1",
      "end:t-1",
      "start:t-2",
      "end:t-2",
      "start:t-3",
      "end:t-3",
    ]);
  });

  it("serializes singleton policy tasks globally (e.g. global:desktop)", async () => {
    const scheduler = new AnchorQueueScheduler();
    const order: string[] = [];
    const gate1 = createDeferred();

    const t1 = scheduler.schedule(
      { policy: "singleton", anchorKey: "global:desktop", taskId: "cu-1", role: "computer_use" },
      async () => {
        order.push("start:cu-1");
        await gate1.promise;
        order.push("end:cu-1");
        return "done-1";
      },
    );
    const t2 = scheduler.schedule(
      { policy: "singleton", taskId: "cu-2", role: "computer_use" },
      async () => {
        order.push("start:cu-2");
        order.push("end:cu-2");
        return "done-2";
      },
    );

    await vi.waitFor(() => expect(order).toEqual(["start:cu-1"]));
    expect(scheduler.getAnchorSnapshot("global:desktop")?.queueLength).toBe(1);

    gate1.resolve();
    await expect(Promise.all([t1, t2])).resolves.toEqual(["done-1", "done-2"]);
    expect(order).toEqual(["start:cu-1", "end:cu-1", "start:cu-2", "end:cu-2"]);
  });

  it("handles pre-aborted, queued-aborted, and in-flight AbortSignal cancellation cleanly", async () => {
    const scheduler = new AnchorQueueScheduler();

    // Pre-aborted signal rejects before invoking runner.
    const preAborted = new AbortController();
    preAborted.abort();
    const preRunner = vi.fn(async () => "never");
    await expect(
      scheduler.schedule(
        { policy: "keyed", anchorKey: "git:/repo/x", signal: preAborted.signal },
        preRunner,
      ),
    ).rejects.toMatchObject({ code: ANCHOR_QUEUE_ERRORS.QUEUE_ABORTED });
    expect(preRunner).not.toHaveBeenCalled();

    // Active task + aborted waiter + surviving waiter.
    const activeController = new AbortController();
    const queuedController = new AbortController();
    const activeStarted = createDeferred();
    let activeSignalAborted = false;

    const activeTask = scheduler.schedule(
      {
        policy: "keyed",
        anchorKey: "git:/repo/x",
        taskId: "active",
        signal: activeController.signal,
      },
      async ({ signal }) => {
        activeStarted.resolve();
        await new Promise<void>((_res, rej) => {
          signal.addEventListener("abort", () => {
            activeSignalAborted = true;
            rej(new Error("aborted-in-runner"));
          }, { once: true });
        });
      },
    );

    await activeStarted.promise;

    const queuedRunner = vi.fn(async () => "should-not-run");
    const queuedTask = scheduler.schedule(
      {
        policy: "keyed",
        anchorKey: "git:/repo/x",
        taskId: "queued-aborted",
        signal: queuedController.signal,
      },
      queuedRunner,
    );
    const survivorTask = scheduler.schedule(
      {
        policy: "keyed",
        anchorKey: "git:/repo/x",
        taskId: "survivor",
      },
      async () => "survived",
    );

    queuedController.abort();
    await expect(queuedTask).rejects.toMatchObject({ code: ANCHOR_QUEUE_ERRORS.QUEUE_ABORTED });
    expect(queuedRunner).not.toHaveBeenCalled();

    // Aborting active task propagates signal and lets survivor proceed.
    activeController.abort();
    await expect(activeTask).rejects.toMatchObject({ code: ANCHOR_QUEUE_ERRORS.QUEUE_ABORTED });
    expect(activeSignalAborted).toBe(true);
    await expect(survivorTask).resolves.toBe("survived");
  });

  it("releases the anchor slot after abortGraceMs if an aborted runner ignores AbortSignal", async () => {
    const scheduler = new AnchorQueueScheduler({ defaultAbortGraceMs: 25 });
    const controller = new AbortController();
    const started = createDeferred();

    const hungTask = scheduler.schedule(
      {
        policy: "keyed",
        anchorKey: "git:/repo/abort-grace",
        taskId: "hung-aborted",
        signal: controller.signal,
      },
      () => {
        started.resolve();
        return new Promise<string>(() => {
          // Deliberately ignores AbortSignal and never settles.
        });
      },
    );
    await started.promise;

    const nextTask = scheduler.schedule(
      {
        policy: "keyed",
        anchorKey: "git:/repo/abort-grace",
        taskId: "next-after-grace",
      },
      async () => "unblocked",
    );

    controller.abort();
    await expect(hungTask).rejects.toMatchObject({
      code: ANCHOR_QUEUE_ERRORS.QUEUE_ABORTED,
      details: expect.objectContaining({ forcedRelease: true }),
    });
    await expect(nextTask).resolves.toBe("unblocked");
    expect(scheduler.getSnapshot()).toMatchObject({ totalActive: 0, totalQueued: 0 });
  });

  it("immediately releases the anchor slot on abort when abortGraceMs is 0", async () => {
    const scheduler = new AnchorQueueScheduler();
    const controller = new AbortController();
    const started = createDeferred();

    const hungTask = scheduler.schedule(
      {
        policy: "keyed",
        anchorKey: "git:/repo/abort-grace-zero",
        taskId: "hung-zero-grace",
        signal: controller.signal,
        abortGraceMs: 0,
      },
      () => {
        started.resolve();
        return new Promise<string>(() => {
          // Deliberately ignores AbortSignal and never settles.
        });
      },
    );
    await started.promise;

    const nextTask = scheduler.schedule(
      {
        policy: "keyed",
        anchorKey: "git:/repo/abort-grace-zero",
        taskId: "next-immediate",
      },
      async () => "immediate-next",
    );

    controller.abort();
    await expect(hungTask).rejects.toMatchObject({
      code: ANCHOR_QUEUE_ERRORS.QUEUE_ABORTED,
      details: expect.objectContaining({ forcedRelease: true, abortGraceMs: 0 }),
    });
    await expect(nextTask).resolves.toBe("immediate-next");
  });

  it("releases the anchor slot after abortGraceMs when abortSession() aborts an uncooperative runner", async () => {
    const scheduler = new AnchorQueueScheduler();
    const started = createDeferred();

    const hungSessionTask = scheduler.schedule(
      {
        policy: "keyed",
        anchorKey: "git:/repo/session-grace",
        taskId: "hung-sess-a",
        owner: { sessionId: "sess-a", sessionPath: "/tmp/a.jsonl" },
        abortGraceMs: 25,
      },
      () => {
        started.resolve();
        return new Promise<string>(() => {
          // Deliberately ignores AbortSignal and never settles.
        });
      },
    );
    await started.promise;

    const otherSessionTask = scheduler.schedule(
      {
        policy: "keyed",
        anchorKey: "git:/repo/session-grace",
        taskId: "sess-b-next",
        owner: { sessionId: "sess-b", sessionPath: "/tmp/b.jsonl" },
      },
      async () => "sess-b-ran",
    );

    expect(scheduler.abortSession({ sessionId: "sess-a" })).toBe(1);
    await expect(hungSessionTask).rejects.toMatchObject({
      code: ANCHOR_QUEUE_ERRORS.QUEUE_ABORTED,
      details: expect.objectContaining({ forcedRelease: true, abortGraceMs: 25 }),
    });
    await expect(otherSessionTask).resolves.toBe("sess-b-ran");
  });

  it("does not leave a stale waiter in the queue if AbortSignal fires synchronously during listener registration", async () => {
    const scheduler = new AnchorQueueScheduler();
    const holderGate = createDeferred();

    const holder = scheduler.schedule(
      { policy: "keyed", anchorKey: "git:/repo/sync-abort", taskId: "holder" },
      async () => {
        await holderGate.promise;
        return "holder-ok";
      },
    );

    const syntheticSignal = {
      aborted: false,
      addEventListener(_event: string, listener: () => void) {
        this.aborted = true;
        listener();
      },
      removeEventListener() {},
    } as unknown as AbortSignal;

    await expect(
      scheduler.schedule(
        {
          policy: "keyed",
          anchorKey: "git:/repo/sync-abort",
          taskId: "sync-aborted-waiter",
          signal: syntheticSignal,
        },
        async () => "never",
      ),
    ).rejects.toMatchObject({ code: ANCHOR_QUEUE_ERRORS.QUEUE_ABORTED });

    expect(scheduler.getAnchorSnapshot("git:/repo/sync-abort")?.queueLength).toBe(0);
    holderGate.resolve();
    await expect(holder).resolves.toBe("holder-ok");
  });

  it("recovers cleanly from waitTimeoutMs and runTimeoutMs without stalling subsequent FIFO waiters", async () => {
    const scheduler = new AnchorQueueScheduler();
    const holderGate = createDeferred();
    let timedOutSignalAborted = false;

    const holder = scheduler.schedule(
      { policy: "keyed", anchorKey: "dir:/tmp/work", taskId: "holder" },
      async () => {
        await holderGate.promise;
        return "holder-ok";
      },
    );

    const waitTimeoutTask = scheduler.schedule(
      {
        policy: "keyed",
        anchorKey: "dir:/tmp/work",
        taskId: "wait-timeout",
        waitTimeoutMs: 25,
      },
      async () => "never",
    );

    const runTimeoutTask = scheduler.schedule(
      {
        policy: "keyed",
        anchorKey: "dir:/tmp/work",
        taskId: "run-timeout",
        runTimeoutMs: 30,
      },
      async ({ signal }) => {
        await new Promise<void>((resolve) => {
          signal.addEventListener("abort", () => {
            timedOutSignalAborted = true;
            resolve();
          }, { once: true });
        });
        return "late";
      },
    );

    const nextAfterTimeout = scheduler.schedule(
      { policy: "keyed", anchorKey: "dir:/tmp/work", taskId: "after-timeout" },
      async () => "recovered",
    );

    await expect(waitTimeoutTask).rejects.toMatchObject({ code: ANCHOR_QUEUE_ERRORS.QUEUE_TIMEOUT });

    holderGate.resolve();
    await expect(holder).resolves.toBe("holder-ok");
    await expect(runTimeoutTask).rejects.toMatchObject({ code: ANCHOR_QUEUE_ERRORS.RUN_TIMEOUT });
    expect(timedOutSignalAborted).toBe(true);
    await expect(nextAfterTimeout).resolves.toBe("recovered");
  });

  it("resolves donePromise and cleans up listeners when runTimeoutMs fires on a non-cooperative runner", async () => {
    const scheduler = new AnchorQueueScheduler();
    const callerController = new AbortController();
    const removeSpy = vi.spyOn(callerController.signal, "removeEventListener");

    const hungTask = scheduler.schedule(
      {
        policy: "keyed",
        anchorKey: "dir:/tmp/hung",
        taskId: "hung-task",
        signal: callerController.signal,
        runTimeoutMs: 25,
      },
      () => new Promise<string>(() => {
        // Deliberately ignores AbortSignal and never settles.
      }),
    );

    await expect(hungTask).rejects.toMatchObject({ code: ANCHOR_QUEUE_ERRORS.RUN_TIMEOUT });
    expect(removeSpy).toHaveBeenCalledWith("abort", expect.any(Function));

    // dispose() must complete promptly without hanging on the uncooperative timed-out runner.
    await expect(scheduler.dispose()).resolves.toBeUndefined();
  });

  it("bounds dispose() drain wait even when an active runner ignores AbortSignal and has no runTimeoutMs", async () => {
    const scheduler = new AnchorQueueScheduler({ defaultDisposeDrainTimeoutMs: 30 });
    const started = createDeferred();

    const hungTask = scheduler.schedule(
      {
        policy: "singleton",
        taskId: "uncooperative-no-timeout",
      },
      () => {
        started.resolve();
        return new Promise<string>(() => {
          // Deliberately ignores AbortSignal and never settles.
        });
      },
    );
    await started.promise;

    await expect(scheduler.dispose("forced shutdown")).resolves.toBeUndefined();
    await expect(hungTask).rejects.toMatchObject({ code: ANCHOR_QUEUE_ERRORS.QUEUE_ABORTED });
    expect(scheduler.getSnapshot()).toMatchObject({ disposed: true, totalActive: 0, totalQueued: 0 });
  });

  it("force-settles immediately without hanging when dispose() is called with drainTimeoutMs = 0", async () => {
    const scheduler = new AnchorQueueScheduler({ defaultDisposeDrainTimeoutMs: 0 });
    const started = createDeferred();

    const hungTask = scheduler.schedule(
      {
        policy: "singleton",
        taskId: "uncooperative-drain-zero",
      },
      () => {
        started.resolve();
        return new Promise<string>(() => {
          // Deliberately ignores AbortSignal and never settles.
        });
      },
    );
    await started.promise;

    await expect(scheduler.dispose("immediate shutdown", { drainTimeoutMs: 0 })).resolves.toBeUndefined();
    await expect(hungTask).rejects.toMatchObject({
      code: ANCHOR_QUEUE_ERRORS.QUEUE_ABORTED,
      details: expect.objectContaining({ forcedRelease: true }),
    });
    expect(scheduler.getSnapshot()).toMatchObject({ disposed: true, totalActive: 0, totalQueued: 0 });
  });

  it("safely exposes prototype-sensitive anchor keys in getSnapshot() without prototype pollution", async () => {
    const scheduler = new AnchorQueueScheduler();
    const gate = createDeferred();

    const task = scheduler.schedule(
      { policy: "keyed", anchorKey: "__proto__", taskId: "proto-task" },
      async () => {
        await gate.promise;
        return "ok";
      },
    );

    const snap = scheduler.getSnapshot();
    expect(Object.getPrototypeOf(snap.anchors)).toBeNull();
    expect(Object.prototype.hasOwnProperty.call(snap.anchors, "__proto__")).toBe(true);
    expect(snap.anchors["__proto__"]?.activeCount).toBe(1);
    expect(snap.anchors["__proto__"]?.holders[0]?.taskId).toBe("proto-task");
    expect(({} as Record<string, unknown>).activeCount).toBeUndefined();

    gate.resolve();
    await expect(task).resolves.toBe("ok");
  });

  it("rejects conflicting policies on the same active anchor and honors parallel maxConcurrency overrides", async () => {
    const scheduler = new AnchorQueueScheduler({ defaultParallelConcurrency: 1 });
    const gate1 = createDeferred();
    const gate2 = createDeferred();
    const started: string[] = [];

    const p1 = scheduler.schedule(
      { policy: "parallel", anchorKey: "shared-pool", taskId: "p-1", maxConcurrency: 1 },
      async () => {
        started.push("p-1");
        await gate1.promise;
        return "p-1";
      },
    );

    await vi.waitFor(() => expect(started).toEqual(["p-1"]));

    // Scheduling a conflicting policy on the same active anchorKey must fail fast.
    await expect(
      scheduler.schedule(
        { policy: "keyed", anchorKey: "shared-pool", taskId: "conflict" },
        async () => "nope",
      ),
    ).rejects.toMatchObject({ code: ANCHOR_QUEUE_ERRORS.INVALID_POLICY });

    // Increasing maxConcurrency via a subsequent parallel schedule wakes waiting work.
    const p2 = scheduler.schedule(
      { policy: "parallel", anchorKey: "shared-pool", taskId: "p-2", maxConcurrency: 2 },
      async () => {
        started.push("p-2");
        await gate2.promise;
        return "p-2";
      },
    );

    await vi.waitFor(() => expect(started).toEqual(["p-1", "p-2"]));
    gate1.resolve();
    gate2.resolve();
    await expect(Promise.all([p1, p2])).resolves.toEqual(["p-1", "p-2"]);
  });

  it("cancels both queued and active tasks for a matching session via abortSession(sessionRef)", async () => {
    const scheduler = new AnchorQueueScheduler();
    const gateA = createDeferred();

    const taskA = scheduler.schedule(
      {
        policy: "keyed",
        anchorKey: "git:/repo/shared",
        taskId: "sess-a-active",
        owner: { sessionId: "sess-a", sessionPath: "/tmp/a.jsonl", agentId: "hana" },
      },
      async ({ signal }) => {
        await new Promise<void>((_res, rej) => {
          gateA.resolve();
          signal.addEventListener("abort", () => rej(new Error("session-aborted")), { once: true });
        });
      },
    );
    await gateA.promise;

    const taskAQueued = scheduler.schedule(
      {
        policy: "keyed",
        anchorKey: "git:/repo/shared",
        taskId: "sess-a-queued",
        owner: { sessionId: "sess-a", sessionPath: "/tmp/a.jsonl", agentId: "hana" },
      },
      async () => "never",
    );

    const taskBOther = scheduler.schedule(
      {
        policy: "keyed",
        anchorKey: "git:/repo/shared",
        taskId: "sess-b-queued",
        owner: { sessionId: "sess-b", sessionPath: "/tmp/b.jsonl", agentId: "hana" },
      },
      async () => "sess-b-ok",
    );

    const abortedCount = scheduler.abortSession({ sessionId: "sess-a", sessionPath: "/tmp/a.jsonl" });
    expect(abortedCount).toBe(2);

    await expect(taskA).rejects.toMatchObject({ code: ANCHOR_QUEUE_ERRORS.QUEUE_ABORTED });
    await expect(taskAQueued).rejects.toMatchObject({ code: ANCHOR_QUEUE_ERRORS.QUEUE_ABORTED });
    await expect(taskBOther).resolves.toBe("sess-b-ok");
  });

  it("disposes gracefully, cancels waiters, aborts active tasks, and rejects future dispatches", async () => {
    const scheduler = new AnchorQueueScheduler();
    const started = createDeferred();
    let drained = false;

    const active = scheduler.schedule(
      { policy: "singleton", taskId: "active-before-dispose" },
      async ({ signal }) => {
        started.resolve();
        await new Promise<void>((resolve) => {
          signal.addEventListener("abort", () => {
            drained = true;
            resolve();
          }, { once: true });
        });
      },
    );
    await started.promise;

    const waiter = scheduler.schedule(
      { policy: "singleton", taskId: "waiter-before-dispose" },
      async () => "never",
    );

    await scheduler.dispose("shutting down");
    expect(drained).toBe(true);
    await expect(waiter).rejects.toMatchObject({ code: ANCHOR_QUEUE_ERRORS.QUEUE_ABORTED });
    await expect(active).rejects.toMatchObject({ code: ANCHOR_QUEUE_ERRORS.QUEUE_ABORTED });

    await expect(
      scheduler.schedule({ policy: "parallel" }, async () => "never"),
    ).rejects.toMatchObject({ code: ANCHOR_QUEUE_ERRORS.QUEUE_ABORTED });
  });

  it("rejects keyed policy without a non-empty anchorKey", async () => {
    const scheduler = new AnchorQueueScheduler();
    await expect(
      scheduler.schedule({ policy: "keyed", anchorKey: "   " }, async () => "nope"),
    ).rejects.toMatchObject({ code: ANCHOR_QUEUE_ERRORS.INVALID_POLICY });
  });
});
