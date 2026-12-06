import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  AnchorQueueScheduler,
  BuiltinSubagentExecutionBackend,
  SubagentBackendRegistry,
  SubagentRoleRegistry,
} from "../core/subagent/index.ts";
import { SubagentThreadStore } from "../lib/subagent-thread-store.ts";
import { createSubagentReplyTool, createSubagentTool } from "../lib/tools/subagent-tool.ts";
import { wrapWithSessionPermission } from "../lib/tools/session-permission-wrapper.ts";
import { SESSION_PERMISSION_MODES } from "../core/session-permission-mode.ts";

vi.mock("../lib/i18n.ts", () => ({
  t: (key: string) => key,
  getLocale: () => "en",
}));

function makeDeferredStore() {
  const tasks = new Map<string, { meta: Record<string, unknown>; status: string; result?: string }>();
  return {
    tasks,
    defer: vi.fn((taskId: string, _session: unknown, meta: Record<string, unknown>) => {
      tasks.set(taskId, { meta: { ...meta }, status: "pending" });
    }),
    query: vi.fn((taskId: string) => tasks.get(taskId) || null),
    resolve: vi.fn((taskId: string, text: string) => {
      const entry = tasks.get(taskId);
      if (entry) {
        entry.status = "resolved";
        entry.result = text;
      }
    }),
    fail: vi.fn((taskId: string, reason: string) => {
      const entry = tasks.get(taskId);
      if (entry) {
        entry.status = "failed";
        entry.result = reason;
      }
    }),
    abort: vi.fn((taskId: string, reason: string) => {
      const entry = tasks.get(taskId);
      if (entry) {
        entry.status = "aborted";
        entry.result = reason;
      }
    }),
    _save: vi.fn(),
  };
}

function makeCtx(sessionPath = "/test/parent-session.jsonl", cwd = "/repos/openkatsura") {
  return {
    sessionManager: {
      getSessionFile: () => sessionPath,
      getCwd: () => cwd,
    },
  };
}

interface DeferredPromise<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
}

function createDeferred<T>(): DeferredPromise<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("Issue #39: role-based anchored subagent dispatch and parent approval forwarding", () => {
  it("lists enabled roles via role='?' and rejects unknown or disabled roles", async () => {
    const roleRegistry = new SubagentRoleRegistry();
    roleRegistry.upsert({
      id: "disabled-role",
      name: "Disabled Role",
      description: "Should not run",
      systemPrompt: "Disabled",
      access: "read",
      toolFilter: null,
      builtinFilter: null,
      anchorStrategy: "parallel",
      backend: { type: "builtin" },
      enabled: false,
    });

    const tool = createSubagentTool({
      agentDir: "/tmp/agent",
      currentAgentId: "hana",
      executeIsolated: vi.fn(),
      getDeferredStore: () => makeDeferredStore(),
      getSubagentThreadStore: () => new SubagentThreadStore(),
      getSubagentRoleRegistry: () => roleRegistry,
    });

    const listRes = await tool.execute("c1", { task: "", role: "?" }, null, null, makeCtx());
    expect(listRes.content[0].text).toContain("research");
    expect(listRes.content[0].text).toContain("coding");
    expect(listRes.content[0].text).not.toContain("disabled-role");

    const unknownRes = await tool.execute("c2", { task: "x", role: "nonexistent" }, null, null, makeCtx());
    expect((unknownRes.details as Record<string, unknown>).errorCode).toBe("SUBAGENT_ROLE_NOT_FOUND");

    const disabledRes = await tool.execute("c3", { task: "x", role: "disabled-role" }, null, null, makeCtx());
    expect((disabledRes.details as Record<string, unknown>).errorCode).toBe("SUBAGENT_ROLE_DISABLED");
  });

  it("dispatches multiple research role tasks in parallel with read-only defaults and role prompt/tool filters", async () => {
    const store = makeDeferredStore();
    const threadStore = new SubagentThreadStore();
    const scheduler = new AnchorQueueScheduler();
    const roleRegistry = new SubagentRoleRegistry();
    const gates: Array<DeferredPromise<{ replyText: string }>> = [];
    const capturedOpts: Array<Record<string, unknown>> = [];

    const executeIsolated = vi.fn(async (_prompt: string, opts: Record<string, unknown>) => {
      capturedOpts.push(opts);
      const gate = createDeferred<{ replyText: string }>();
      gates.push(gate);
      return await gate.promise;
    });

    const backendRegistry = new SubagentBackendRegistry();
    backendRegistry.register(new BuiltinSubagentExecutionBackend({ executeIsolated }));

    const tool = createSubagentTool({
      agentDir: "/tmp/agent",
      currentAgentId: "hana",
      executeIsolated,
      getDeferredStore: () => store,
      getSubagentThreadStore: () => threadStore,
      getSubagentRoleRegistry: () => roleRegistry,
      getAnchorQueueScheduler: () => scheduler,
      getSubagentBackendRegistry: () => backendRegistry,
      getSessionPermissionMode: () => "operate",
    });

    const res1 = await tool.execute("c1", { task: "Research A", role: "research" }, null, null, makeCtx());
    const res2 = await tool.execute("c2", { task: "Research B", role: "research" }, null, null, makeCtx());

    // Both start concurrently without waiting for the other
    await vi.waitFor(() => expect(executeIsolated).toHaveBeenCalledTimes(2));

    expect((res1.details as Record<string, unknown>).roleId).toBe("research");
    expect((res1.details as Record<string, unknown>).anchorPolicy).toBe("parallel");
    expect((res2.details as Record<string, unknown>).queued).toBeUndefined();

    expect(capturedOpts[0].permissionMode).toBe("read_only");
    expect(typeof capturedOpts[0].systemPromptOverride).toBe("string");
    expect(Array.isArray(capturedOpts[0].builtinFilter)).toBe(true);
    expect(capturedOpts[0].approvalPolicy).toBe("deny_on_prompt");
    expect(capturedOpts[0].allowHumanApproval).toBe(false);

    gates[0].resolve({ replyText: "Findings A" });
    gates[1].resolve({ replyText: "Findings B" });
    await vi.waitFor(() => expect(store.resolve).toHaveBeenCalledTimes(2));
  });

  it("serializes same-repo coding tasks FIFO via AnchorQueueScheduler while running cross-repo coding tasks in parallel", async () => {
    const store = makeDeferredStore();
    const threadStore = new SubagentThreadStore();
    const scheduler = new AnchorQueueScheduler();
    const roleRegistry = new SubagentRoleRegistry();

    const startedOrder: string[] = [];
    const gates = new Map<string, DeferredPromise<{ replyText: string }>>();

    const executeIsolated = vi.fn(async (prompt: string) => {
      startedOrder.push(prompt);
      const gate = createDeferred<{ replyText: string }>();
      gates.set(prompt, gate);
      return await gate.promise;
    });

    const backendRegistry = new SubagentBackendRegistry();
    backendRegistry.register(new BuiltinSubagentExecutionBackend({ executeIsolated }));

    const repoA = path.resolve("/repos/repo-a");
    const repoB = path.resolve("/repos/repo-b");
    const gitExec = vi.fn(async (cwd: string) => {
      if (cwd.startsWith(repoA)) return repoA;
      if (cwd.startsWith(repoB)) return repoB;
      return null;
    });

    const tool = createSubagentTool({
      agentDir: "/tmp/agent",
      currentAgentId: "hana",
      executeIsolated,
      gitExec,
      getDeferredStore: () => store,
      getSubagentThreadStore: () => threadStore,
      getSubagentRoleRegistry: () => roleRegistry,
      getAnchorQueueScheduler: () => scheduler,
      getSubagentBackendRegistry: () => backendRegistry,
      getSessionPermissionMode: () => "operate",
    });

    // 1. Two coding tasks in different subdirectories of the SAME repo (repoA)
    const r1 = await tool.execute(
      "c1",
      { task: "repo-a-task-1", role: "coding", cwd: path.join(repoA, "pkg1") },
      null,
      null,
      makeCtx(),
    );
    await vi.waitFor(() => expect(startedOrder).toEqual(["repo-a-task-1"]));

    const r2 = await tool.execute(
      "c2",
      { task: "repo-a-task-2", role: "coding", cwd: path.join(repoA, "pkg2") },
      null,
      null,
      makeCtx(),
    );

    // 2. Third coding task in a DIFFERENT repo (repoB)
    const r3 = await tool.execute(
      "c3",
      { task: "repo-b-task-1", role: "coding", cwd: path.join(repoB, "src") },
      null,
      null,
      makeCtx(),
    );

    // repo-b starts immediately in parallel, while repo-a-task-2 waits behind repo-a-task-1
    await vi.waitFor(() => expect(startedOrder).toEqual(["repo-a-task-1", "repo-b-task-1"]));
    expect((r1.details as Record<string, unknown>).anchorKey).toBe(`git:${repoA}`);
    expect((r2.details as Record<string, unknown>).anchorKey).toBe(`git:${repoA}`);
    expect((r2.details as Record<string, unknown>).queued).toBe(true);
    expect((r3.details as Record<string, unknown>).anchorKey).toBe(`git:${repoB}`);
    expect((r3.details as Record<string, unknown>).queued).toBeUndefined();

    // Release repo-a-task-1 -> repo-a-task-2 now runs FIFO
    gates.get("repo-a-task-1")!.resolve({ replyText: "done a1" });
    await vi.waitFor(() =>
      expect(startedOrder).toEqual(["repo-a-task-1", "repo-b-task-1", "repo-a-task-2"]),
    );

    gates.get("repo-b-task-1")!.resolve({ replyText: "done b1" });
    gates.get("repo-a-task-2")!.resolve({ replyText: "done a2" });
    await vi.waitFor(() => expect(store.resolve).toHaveBeenCalledTimes(3));
  });

  it("forwards approvalSessionPath and enables human approval for writable coding subagents under ask mode", async () => {
    const store = makeDeferredStore();
    const threadStore = new SubagentThreadStore();
    const scheduler = new AnchorQueueScheduler();
    const roleRegistry = new SubagentRoleRegistry();

    const capturedOpts: Array<Record<string, unknown>> = [];
    const executeIsolated = vi.fn(async (_prompt: string, opts: Record<string, unknown>) => {
      capturedOpts.push(opts);
      return { replyText: "patched" };
    });

    const backendRegistry = new SubagentBackendRegistry();
    backendRegistry.register(new BuiltinSubagentExecutionBackend({ executeIsolated }));

    const tool = createSubagentTool({
      agentDir: "/tmp/agent",
      currentAgentId: "hana",
      executeIsolated,
      gitExec: async () => "/repos/openkatsura",
      getDeferredStore: () => store,
      getSubagentThreadStore: () => threadStore,
      getSubagentRoleRegistry: () => roleRegistry,
      getAnchorQueueScheduler: () => scheduler,
      getSubagentBackendRegistry: () => backendRegistry,
      getSessionPermissionMode: () => SESSION_PERMISSION_MODES.ASK,
    });

    await tool.execute("c1", { task: "Fix bug", role: "coding" }, null, null, makeCtx("/test/parent-ask.jsonl"));
    await vi.waitFor(() => expect(capturedOpts).toHaveLength(1));

    expect(capturedOpts[0].permissionMode).toBe(SESSION_PERMISSION_MODES.ASK);
    expect(capturedOpts[0].allowHumanApproval).toBe(true);
    expect(capturedOpts[0].approvalSessionPath).toBe("/test/parent-ask.jsonl");
    expect(capturedOpts[0].approvalPolicy).toBeUndefined();
  });

  it("rejects writable role dispatch when parent session is read_only (attenuation)", async () => {
    const store = makeDeferredStore();
    const threadStore = new SubagentThreadStore();
    const executeIsolated = vi.fn();

    const tool = createSubagentTool({
      agentDir: "/tmp/agent",
      currentAgentId: "hana",
      executeIsolated,
      getDeferredStore: () => store,
      getSubagentThreadStore: () => threadStore,
      getSessionPermissionMode: () => SESSION_PERMISSION_MODES.READ_ONLY,
    });

    const res = await tool.execute("c1", { task: "Edit files", role: "coding" }, null, null, makeCtx());
    expect((res.details as Record<string, unknown>).errorCode).toBe("SUBAGENT_WRITE_DENIED_BY_PARENT_READ_ONLY");
    expect(executeIsolated).not.toHaveBeenCalled();
  });

  it("bubbles session_confirmation approval cards to approvalSessionPath in wrapWithSessionPermission", async () => {
    const emittedEvents: Array<{ event: Record<string, unknown>; sessionPath: string }> = [];
    const confirmCalls: Array<{ kind: string; sessionPath: string }> = [];
    const confirmGate = createDeferred<{ action: string }>();

    const confirmStore = {
      create: vi.fn((kind: string, _payload: unknown, sessionPath: string) => {
        confirmCalls.push({ kind, sessionPath });
        return { confirmId: "confirm-parent-1", promise: confirmGate.promise };
      }),
    };

    const innerExecute = vi.fn(async () => ({
      content: [{ type: "text", text: "wrote file" }],
      details: { ok: true },
    }));

    const [wrappedWrite] = wrapWithSessionPermission(
      [
        {
          name: "write",
          execute: innerExecute,
        },
      ],
      {
        getPermissionMode: () => SESSION_PERMISSION_MODES.ASK,
        allowHumanApproval: true,
        approvalSessionPath: "/test/parent-session.jsonl",
        confirmStore,
        emitEvent: (event: Record<string, unknown>, sessionPath: string) => {
          emittedEvents.push({ event, sessionPath });
        },
        permissionContext: {
          isSubagent: true,
          parentSessionPath: "/test/parent-session.jsonl",
        },
      },
    );

    const childCtx = {
      sessionManager: {
        getSessionFile: () => "/test/child-subagent.jsonl",
      },
    };

    const execPromise = wrappedWrite.execute("tc-1", { path: "foo.ts", content: "hi" }, null, null, childCtx);

    await vi.waitFor(() => expect(emittedEvents).toHaveLength(1));
    // Confirmation card and ConfirmStore entry target the PARENT session, not the child subagent session
    expect(confirmCalls).toEqual([{ kind: "tool_action_approval", sessionPath: "/test/parent-session.jsonl" }]);
    expect(emittedEvents[0].sessionPath).toBe("/test/parent-session.jsonl");
    expect(emittedEvents[0].event.type).toBe("session_confirmation");

    // Parent user approves -> child tool runs
    confirmGate.resolve({ action: "confirmed" });
    const result = await execPromise;
    expect(innerExecute).toHaveBeenCalledTimes(1);
    expect(result.content[0].text).toBe("wrote file");
  });

  it("reuses persisted roleId and anchorKey on subagent_reply continuations", async () => {
    const store = makeDeferredStore();
    const threadStore = new SubagentThreadStore();
    const scheduler = new AnchorQueueScheduler();
    const roleRegistry = new SubagentRoleRegistry();
    const capturedOpts: Array<Record<string, unknown>> = [];

    const executeIsolated = vi.fn(async (_prompt: string, opts: Record<string, unknown>) => {
      capturedOpts.push(opts);
      const onSessionReady = opts.onSessionReady as ((sp: string) => void) | undefined;
      onSessionReady?.("/test/child-coding.jsonl");
      return { replyText: "ok" };
    });

    const backendRegistry = new SubagentBackendRegistry();
    backendRegistry.register(new BuiltinSubagentExecutionBackend({ executeIsolated }));

    const repoRoot = path.resolve("/repos/openkatsura");
    const sharedDeps = {
      agentDir: "/tmp/agent",
      currentAgentId: "hana",
      executeIsolated,
      gitExec: async () => repoRoot,
      getDeferredStore: () => store,
      getSubagentThreadStore: () => threadStore,
      getSubagentRoleRegistry: () => roleRegistry,
      getAnchorQueueScheduler: () => scheduler,
      getSubagentBackendRegistry: () => backendRegistry,
      getSessionPermissionMode: () => SESSION_PERMISSION_MODES.ASK,
    };

    const launchTool = createSubagentTool(sharedDeps);
    const replyTool = createSubagentReplyTool(sharedDeps);

    const launchRes = await launchTool.execute(
      "c1",
      { task: "Initial fix", role: "coding", cwd: repoRoot },
      null,
      null,
      makeCtx("/test/parent.jsonl"),
    );
    const threadId = (launchRes.details as Record<string, unknown>).threadId as string;
    await vi.waitFor(() => expect(store.resolve).toHaveBeenCalledTimes(1));

    const replyRes = await replyTool.execute(
      "c2",
      { threadId, task: "Follow-up test fix" },
      null,
      null,
      makeCtx("/test/parent.jsonl"),
    );
    await vi.waitFor(() => expect(store.resolve).toHaveBeenCalledTimes(2));

    expect((replyRes.details as Record<string, unknown>).roleId).toBe("coding");
    expect((replyRes.details as Record<string, unknown>).anchorKey).toBe(`git:${repoRoot}`);
    expect(capturedOpts[1].approvalSessionPath).toBe("/test/parent.jsonl");
    expect(capturedOpts[1].allowHumanApproval).toBe(true);
    expect(capturedOpts[1].cwd).toBe(repoRoot);
  });

  it("does not escalate access on subagent_reply when a writable role thread was launched with access='read'", async () => {
    const store = makeDeferredStore();
    const threadStore = new SubagentThreadStore();
    const scheduler = new AnchorQueueScheduler();
    const roleRegistry = new SubagentRoleRegistry();
    const capturedOpts: Array<Record<string, unknown>> = [];

    const executeIsolated = vi.fn(async (_prompt: string, opts: Record<string, unknown>) => {
      capturedOpts.push(opts);
      const onSessionReady = opts.onSessionReady as ((sp: string) => void) | undefined;
      onSessionReady?.("/test/child-coding-ro.jsonl");
      return { replyText: "reviewed" };
    });

    const backendRegistry = new SubagentBackendRegistry();
    backendRegistry.register(new BuiltinSubagentExecutionBackend({ executeIsolated }));

    const sharedDeps = {
      agentDir: "/tmp/agent",
      currentAgentId: "hana",
      executeIsolated,
      gitExec: async () => "/repos/openkatsura",
      getDeferredStore: () => store,
      getSubagentThreadStore: () => threadStore,
      getSubagentRoleRegistry: () => roleRegistry,
      getAnchorQueueScheduler: () => scheduler,
      getSubagentBackendRegistry: () => backendRegistry,
      getSessionPermissionMode: () => SESSION_PERMISSION_MODES.OPERATE,
    };

    const launchTool = createSubagentTool(sharedDeps);
    const replyTool = createSubagentReplyTool(sharedDeps);

    const launchRes = await launchTool.execute(
      "c1",
      { task: "Audit code only", role: "coding", access: "read", cwd: "/repos/openkatsura" },
      null,
      null,
      makeCtx("/test/parent.jsonl"),
    );
    const threadId = (launchRes.details as Record<string, unknown>).threadId as string;
    await vi.waitFor(() => expect(store.resolve).toHaveBeenCalledTimes(1));

    await replyTool.execute(
      "c2",
      { threadId, task: "Continue read-only audit" },
      null,
      null,
      makeCtx("/test/parent.jsonl"),
    );
    await vi.waitFor(() => expect(store.resolve).toHaveBeenCalledTimes(2));

    expect(capturedOpts[0].permissionMode).toBe(SESSION_PERMISSION_MODES.READ_ONLY);
    expect(capturedOpts[1].permissionMode).toBe(SESSION_PERMISSION_MODES.READ_ONLY);
    expect(capturedOpts[1].allowHumanApproval).toBe(false);
    expect(capturedOpts[1].approvalPolicy).toBe("deny_on_prompt");
  });
});
