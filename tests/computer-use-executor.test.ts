import { describe, expect, it, vi } from "vitest";
import {
  COMPUTER_USE_EXECUTOR_ID,
  COMPUTER_USE_EXECUTOR_THREAD_ID,
  ComputerUseExecutor,
} from "../core/computer-use/computer-use-executor.ts";
import { COMPUTER_USE_ERRORS } from "../core/computer-use/errors.ts";

function makeDeferredStore() {
  const records = new Map<string, { meta: Record<string, unknown>; status: string; output?: string }>();
  return {
    records,
    defer: vi.fn((taskId: string, _sessionInput: unknown, meta: Record<string, unknown>) => {
      records.set(taskId, { meta, status: "pending" });
    }),
    query: vi.fn((taskId: string) => records.get(taskId) || null),
    resolve: vi.fn((taskId: string, text: string) => {
      const rec = records.get(taskId);
      if (rec) {
        rec.status = "resolved";
        rec.output = text;
      }
    }),
    fail: vi.fn((taskId: string, reason: string) => {
      const rec = records.get(taskId);
      if (rec) {
        rec.status = "failed";
        rec.output = reason;
      }
    }),
    abort: vi.fn((taskId: string, reason: string) => {
      const rec = records.get(taskId);
      if (rec) {
        rec.status = "aborted";
        rec.output = reason;
      }
    }),
    _save: vi.fn(),
  };
}

function makeExecutorHarness() {
  const deferredStore = makeDeferredStore();
  const runStore = {
    register: vi.fn(),
    attachSession: vi.fn(),
    resolve: vi.fn(),
    fail: vi.fn(),
    abort: vi.fn(),
  };
  const hub = { upsert: vi.fn() };
  const abortedTasks = new Set<string>();
  const registry = {
    register: vi.fn(),
    query: vi.fn((taskId: string) => (abortedTasks.has(taskId) ? { aborted: true } : null)),
    remove: vi.fn(),
  };
  const controllers = new Map<string, AbortController>();
  const hostAbortSession = vi.fn();
  const emitted: Array<{ event: Record<string, unknown>; sessionPath?: string | null }> = [];
  const isolatedCalls: Array<{ prompt: string; opts: Record<string, unknown> }> = [];
  let releaseFirstRun: (() => void) | null = null;
  let runCounter = 0;

  const executor = new ComputerUseExecutor({
    isSupported: () => true,
    getSettings: () => ({ enabled: true }),
    getPrimaryAgentId: () => "hana",
    getAgent: () => ({ id: "hana", agentDir: "/tmp/hana-agent", name: "Hana" }),
    getDeferredStore: () => deferredStore,
    getSubagentRunStore: () => runStore,
    getActivityHub: () => hub,
    getTaskRegistry: () => registry,
    setSubagentController: (id, ctrl) => controllers.set(id, ctrl),
    removeSubagentController: (id) => controllers.delete(id),
    getComputerHost: () => ({ abortSession: hostAbortSession }),
    getSessionIdForPath: (sp) => (sp.includes("parent-1") ? "sess-p1" : sp.includes("parent-2") ? "sess-p2" : "sess-child"),
    getSessionPermissionMode: () => "ask",
    emitEvent: (event, sessionPath) => emitted.push({ event, sessionPath }),
    executeIsolated: vi.fn(async (prompt: string, opts: Record<string, unknown>) => {
      runCounter += 1;
      isolatedCalls.push({ prompt, opts });
      const childPath = `/tmp/hana-agent/subagent-sessions/computer-use/exec-${runCounter}.jsonl`;
      (opts.onSessionReady as (sp: string, ready: { sessionId: string; sessionPath: string }) => void)?.(
        childPath,
        { sessionId: `child-${runCounter}`, sessionPath: childPath },
      );
      if (runCounter === 1) {
        await new Promise<void>((resolve) => {
          releaseFirstRun = resolve;
        });
      }
      return {
        sessionPath: childPath,
        replyText: `Completed GUI task #${runCounter}`,
        stopReason: "stop",
      };
    }),
  });

  return {
    executor,
    deferredStore,
    runStore,
    hub,
    abortedTasks,
    controllers,
    hostAbortSession,
    emitted,
    isolatedCalls,
    getReleaseFirstRun: () => releaseFirstRun,
  };
}

describe("ComputerUseExecutor", () => {
  it("serializes dispatches from multiple sessions through a single dedicated executor instance in FIFO order", async () => {
    const h = makeExecutorHarness();
    const model = { id: "gpt-5.5", provider: "openai", input: ["text", "image"] };

    const first = h.executor.dispatchTask(
      { sessionPath: "/tmp/parent-1.jsonl", sessionId: "sess-p1", model, userIntentSummary: "Calculate 2+2" },
      { task: "Open Calculator and click 2 + 2 =", appName: "Calculator" },
    );
    const second = h.executor.dispatchTask(
      { sessionPath: "/tmp/parent-2.jsonl", sessionId: "sess-p2", model },
      { task: "Open Notes and read the first note", appId: "org.gnome.Notes" },
    );

    expect(first).toMatchObject({
      executorId: COMPUTER_USE_EXECUTOR_ID,
      threadId: COMPUTER_USE_EXECUTOR_THREAD_ID,
      queued: false,
      queuePosition: 0,
      status: "running",
    });
    expect(second).toMatchObject({
      executorId: COMPUTER_USE_EXECUTOR_ID,
      threadId: COMPUTER_USE_EXECUTOR_THREAD_ID,
      queued: true,
      queuePosition: 1,
      status: "queued",
    });

    await vi.waitFor(() => expect(h.isolatedCalls).toHaveLength(1));
    expect(h.isolatedCalls[0].opts).toMatchObject({
      isComputerUseExecutor: true,
      subagentContext: true,
      toolFilter: ["computer"],
      builtinFilter: [],
      parentSessionPath: "/tmp/parent-1.jsonl",
      allowHumanApproval: true,
    });

    const statusDuringFirst = h.executor.getStatus();
    expect(statusDuringFirst.busy).toBe(true);
    expect(statusDuringFirst.activeTask?.taskId).toBe(first.taskId);
    expect(statusDuringFirst.queueLength).toBe(1);
    expect(statusDuringFirst.queue[0]?.taskId).toBe(second.taskId);

    h.getReleaseFirstRun()?.();

    await vi.waitFor(() => expect(h.isolatedCalls).toHaveLength(2));
    await vi.waitFor(() => expect(h.deferredStore.resolve).toHaveBeenCalledTimes(2));

    expect(h.deferredStore.resolve).toHaveBeenNthCalledWith(1, first.taskId, "Completed GUI task #1");
    expect(h.deferredStore.resolve).toHaveBeenNthCalledWith(2, second.taskId, "Completed GUI task #2");
    expect(h.hostAbortSession).toHaveBeenCalledTimes(2);
    expect(h.executor.getStatus()).toMatchObject({
      busy: false,
      activeTask: null,
      queueLength: 0,
    });
  });

  it("skips execution for queued tasks whose parent session aborts before their turn begins", async () => {
    const h = makeExecutorHarness();
    const model = { id: "gpt-5.5", provider: "openai", input: ["text", "image"] };

    h.executor.dispatchTask(
      { sessionPath: "/tmp/parent-1.jsonl", sessionId: "sess-p1", model },
      { task: "Task 1" },
    );
    const second = h.executor.dispatchTask(
      { sessionPath: "/tmp/parent-2.jsonl", sessionId: "sess-p2", model },
      { task: "Task 2 (should cancel in queue)" },
    );

    await vi.waitFor(() => expect(h.isolatedCalls).toHaveLength(1));
    expect(h.executor.abortSession("/tmp/parent-2.jsonl")).toBe(1);

    h.getReleaseFirstRun()?.();

    await vi.waitFor(() => expect(h.deferredStore.abort).toHaveBeenCalledWith(
      second.taskId,
      "Computer Use queued task was aborted before starting.",
    ));
    expect(h.isolatedCalls).toHaveLength(1);
  });

  it("rejects invalid dispatches when disabled, read-only, text-only, or missing task", () => {
    const h = makeExecutorHarness();
    const visionModel = { id: "gpt-5.5", provider: "openai", input: ["text", "image"] };

    expect(() => h.executor.dispatchTask(
      { sessionPath: "/tmp/parent-1.jsonl", model: visionModel },
      { task: "   " },
    )).toThrowError(expect.objectContaining({ code: COMPUTER_USE_ERRORS.ACTION_BLOCKED_BY_POLICY }));

    expect(() => h.executor.dispatchTask(
      { sessionPath: "/tmp/parent-1.jsonl", model: { id: "deepseek-v4", input: ["text"] } },
      { task: "Open Calculator" },
    )).toThrowError(expect.objectContaining({ code: COMPUTER_USE_ERRORS.REQUIRES_VISION_MODEL }));

    expect(() => h.executor.dispatchTask(
      { sessionPath: "/tmp/parent-1.jsonl", model: visionModel, permissionMode: "read_only" },
      { task: "Open Calculator" },
    )).toThrowError(expect.objectContaining({ code: COMPUTER_USE_ERRORS.DISABLED }));
  });
});
