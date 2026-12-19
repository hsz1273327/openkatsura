import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { GitWorktreeService } from "../core/git/worktree-service.ts";
import {
  AnchorQueueScheduler,
  SubagentBackendRegistry,
  SubagentRoleRegistry,
  type SubagentExecutionBackend,
  type SubagentExecutionInput,
  type SubagentExecutionResult,
  type SubagentRoleProfile,
} from "../core/subagent/index.ts";
import {
  SwarmBoard,
  SwarmRoster,
  SwarmWorkerRuntime,
  type SwarmRuntimeEvent,
} from "../core/swarm/index.ts";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function initTempGitRepo(rootDir: string): string {
  const repoDir = path.join(rootDir, "repo");
  fs.mkdirSync(repoDir, { recursive: true });
  execFileSync("git", ["init"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@openkatsura.local"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "OpenKatsura Test"], { cwd: repoDir, stdio: "ignore" });
  fs.writeFileSync(path.join(repoDir, "README.md"), "# Test Repo\n", "utf8");
  execFileSync("git", ["add", "README.md"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "initial commit"], { cwd: repoDir, stdio: "ignore" });
  return repoDir;
}

function createDeferred<T = void>(): {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (err: unknown) => void;
} {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createFakeBackend(
  options: {
    id?: string;
    type?: "builtin" | "cli";
    driverId?: string;
    execute: (input: SubagentExecutionInput) => Promise<SubagentExecutionResult>;
  },
): SubagentExecutionBackend {
  const type = options.type || "builtin";
  const id = options.id || (type === "cli" ? `cli:${options.driverId}` : "builtin:pi");
  return {
    id,
    type,
    ...(type === "cli" ? { driverId: options.driverId } : {}),
    supports(role: SubagentRoleProfile): boolean {
      if (type === "builtin") return role.backend.type === "builtin";
      return role.backend.type === "cli" && role.backend.driverId === options.driverId;
    },
    execute: options.execute,
  };
}

describe("SwarmWorkerRuntime integration (Milestone #6 · #53)", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir && fs.existsSync(dir)) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it("delivers reactive multi-worker handoffs (researcher -> coder -> reviewer -> coordinator)", async () => {
    const tmp = makeTempDir("katsura-swarm-handoff-");
    tempDirs.push(tmp);

    const board = new SwarmBoard({ swarmId: "handoff-demo", baseDir: tmp });
    const roster = new SwarmRoster({ swarmId: "handoff-demo", baseDir: tmp, title: "Handoff Demo" });
    const roleRegistry = new SubagentRoleRegistry();
    const backendRegistry = new SubagentBackendRegistry();
    const scheduler = new AnchorQueueScheduler();
    const events: SwarmRuntimeEvent[] = [];
    const executedOrder: string[] = [];

    backendRegistry.register(
      createFakeBackend({
        execute: async (input) => {
          const worker = String(input.metadata?.workerName || "");
          executedOrder.push(worker);
          if (worker === "researcher") {
            return {
              status: "completed",
              summary: "Found root cause in auth middleware. @coder please patch token validation.",
              artifacts: [],
            };
          }
          if (worker === "coder") {
            return {
              status: "completed",
              summary: "Patched token validation and added unit tests. @reviewer please review.",
              artifacts: [{ kind: "diff", label: "auth.patch", content: "+checkToken()" }],
            };
          }
          if (worker === "reviewer") {
            return {
              status: "completed",
              summary: "LGTM, all edge cases covered. @coordinator ready to merge.",
              artifacts: [],
            };
          }
          return { status: "completed", summary: "Done", artifacts: [] };
        },
      }),
    );

    const runtime = new SwarmWorkerRuntime({
      board,
      roster,
      roleRegistry,
      backendRegistry,
      scheduler,
      defaultCwd: tmp,
      guardrails: { minWakeupCooldownMs: 0 },
      onEvent: (ev) => events.push(ev),
    });

    await runtime.spawnWorker({
      name: "coder",
      roleProfileId: "coding",
      brief: "Implement fixes requested by research.",
      autoWake: false,
    });
    await runtime.spawnWorker({
      name: "reviewer",
      roleProfileId: "research",
      brief: "Review patches before merge.",
      autoWake: false,
    });
    await runtime.spawnWorker({
      name: "researcher",
      roleProfileId: "research",
      brief: "Investigate auth failure and hand off to coder.",
      autoWake: true,
    });

    await runtime.waitForIdle(5000);

    expect(executedOrder).toEqual(["researcher", "coder", "reviewer"]);
    expect(roster.get("researcher")?.turnsUsed).toBe(1);
    expect(roster.get("coder")?.turnsUsed).toBe(1);
    expect(roster.get("reviewer")?.turnsUsed).toBe(1);
    expect(roster.get("coordinator")?.state).toBe("waiting");
    expect(events.some((e) => e.type === "coordinator_wakeup")).toBe(true);

    const boardMessages = board.list();
    expect(boardMessages.map((m) => m.author)).toEqual([
      "coordinator",
      "researcher",
      "coder",
      "reviewer",
    ]);

    await runtime.dispose();
    await scheduler.dispose();
  });

  it("serializes two coding workers on the same shared git repo anchor in inherit mode", async () => {
    const tmp = makeTempDir("katsura-swarm-serial-");
    tempDirs.push(tmp);
    const repoDir = initTempGitRepo(tmp);

    const board = new SwarmBoard({ swarmId: "serial-repo", baseDir: tmp });
    const roster = new SwarmRoster({ swarmId: "serial-repo", baseDir: tmp });
    const roleRegistry = new SubagentRoleRegistry();
    const backendRegistry = new SubagentBackendRegistry();
    const scheduler = new AnchorQueueScheduler();

    let activeCount = 0;
    let maxConcurrent = 0;
    const anchorsSeen: string[] = [];

    backendRegistry.register(
      createFakeBackend({
        execute: async (input) => {
          activeCount += 1;
          maxConcurrent = Math.max(maxConcurrent, activeCount);
          anchorsSeen.push(input.anchorKey);
          await new Promise((resolve) => setTimeout(resolve, 40));
          activeCount -= 1;
          return {
            status: "completed",
            summary: `Finished work in ${input.cwd}`,
            artifacts: [],
          };
        },
      }),
    );

    const runtime = new SwarmWorkerRuntime({
      board,
      roster,
      roleRegistry,
      backendRegistry,
      scheduler,
      defaultCwd: repoDir,
      guardrails: { minWakeupCooldownMs: 0 },
    });

    await runtime.spawnWorker({
      name: "coder-1",
      roleProfileId: "coding",
      workspaceMode: "inherit",
      brief: "Refactor module A",
      autoWake: false,
    });
    await runtime.spawnWorker({
      name: "coder-2",
      roleProfileId: "coding",
      workspaceMode: "inherit",
      brief: "Refactor module B",
      autoWake: false,
    });

    // Wake both coding workers simultaneously via @all
    runtime.postMessage({
      author: "coordinator",
      kind: "post",
      content: "@all start your edits now.",
    });

    await runtime.waitForIdle(5000);

    expect(maxConcurrent).toBe(1);
    expect(anchorsSeen).toHaveLength(2);
    expect(anchorsSeen[0]).toBe(anchorsSeen[1]);
    expect(anchorsSeen[0]).toMatch(/^git:/);

    await runtime.dispose();
    await scheduler.dispose();
  });

  it("isolates coding workers in dedicated Git worktrees for parallel execution and cleans up on killWorker", async () => {
    const tmp = makeTempDir("katsura-swarm-wt-");
    tempDirs.push(tmp);
    const repoDir = initTempGitRepo(tmp);
    const worktreeService = new GitWorktreeService({ hanakoHome: tmp });

    const board = new SwarmBoard({ swarmId: "wt-parallel", baseDir: tmp });
    const roster = new SwarmRoster({ swarmId: "wt-parallel", baseDir: tmp });
    const roleRegistry = new SubagentRoleRegistry();
    const backendRegistry = new SubagentBackendRegistry();
    const scheduler = new AnchorQueueScheduler();

    const bothStarted = createDeferred<void>();
    const releaseBoth = createDeferred<void>();
    let activeCount = 0;
    let maxConcurrent = 0;
    const anchorsByWorker = new Map<string, string>();
    const cwdsByWorker = new Map<string, string>();

    backendRegistry.register(
      createFakeBackend({
        execute: async (input) => {
          const worker = String(input.metadata?.workerName || "");
          activeCount += 1;
          maxConcurrent = Math.max(maxConcurrent, activeCount);
          anchorsByWorker.set(worker, input.anchorKey);
          cwdsByWorker.set(worker, String(input.cwd || ""));
          if (activeCount >= 2) {
            bothStarted.resolve();
          }
          await releaseBoth.promise;
          activeCount -= 1;
          return { status: "completed", summary: `Committed in ${input.cwd}`, artifacts: [] };
        },
      }),
    );

    const runtime = new SwarmWorkerRuntime({
      board,
      roster,
      roleRegistry,
      backendRegistry,
      scheduler,
      worktreeService,
      defaultCwd: repoDir,
      guardrails: { minWakeupCooldownMs: 0 },
    });

    const spawnA = await runtime.spawnWorker({
      name: "coder-a",
      roleProfileId: "coding",
      workspaceMode: "branch",
      brief: "Implement feature A",
      autoWake: false,
    });
    const spawnB = await runtime.spawnWorker({
      name: "coder-b",
      roleProfileId: "coding",
      workspaceMode: "branch",
      brief: "Implement feature B",
      autoWake: false,
    });

    expect(spawnA.worktree).not.toBeNull();
    expect(spawnB.worktree).not.toBeNull();
    expect(spawnA.worktree?.path).not.toBe(spawnB.worktree?.path);
    expect(fs.existsSync(spawnA.worktree!.path)).toBe(true);
    expect(fs.existsSync(spawnB.worktree!.path)).toBe(true);

    // Wake both in parallel; because each has its own worktree anchor, they overlap concurrently
    runtime.postMessage({
      author: "coordinator",
      kind: "post",
      content: "@coder-a @coder-b implement in parallel.",
    });

    await bothStarted.promise;
    expect(maxConcurrent).toBe(2);
    expect(anchorsByWorker.get("coder-a")).toMatch(/^worktree:/);
    expect(anchorsByWorker.get("coder-b")).toMatch(/^worktree:/);
    expect(anchorsByWorker.get("coder-a")).not.toBe(anchorsByWorker.get("coder-b"));
    expect(cwdsByWorker.get("coder-a")).toBe(spawnA.worktree?.path);
    expect(cwdsByWorker.get("coder-b")).toBe(spawnB.worktree?.path);

    releaseBoth.resolve();
    await runtime.waitForIdle(5000);

    // Kill coder-a and verify its worktree is removed from disk and git
    const killResult = await runtime.killWorker("coder-a", { deleteBranch: true });
    expect(killResult.member.state).toBe("killed");
    expect(killResult.worktreeRemoved).toBe(true);
    expect(fs.existsSync(spawnA.worktree!.path)).toBe(false);
    expect(runtime.getManagedWorktree("coder-a")).toBeNull();
    expect(runtime.getManagedWorktree("coder-b")).not.toBeNull();

    // Dispose with cleanupWorktrees removes remaining coder-b worktree
    await runtime.dispose({ cleanupWorktrees: true, deleteBranches: true });
    expect(fs.existsSync(spawnB.worktree!.path)).toBe(false);
    await scheduler.dispose();
  });

  it("supports external CLI execution backends (Milestone #4) via SubagentRoleProfile", async () => {
    const tmp = makeTempDir("katsura-swarm-cli-");
    tempDirs.push(tmp);

    const board = new SwarmBoard({ swarmId: "cli-swarm", baseDir: tmp });
    const roster = new SwarmRoster({ swarmId: "cli-swarm", baseDir: tmp });
    const roleRegistry = new SubagentRoleRegistry();
    roleRegistry.upsert({
      id: "cli_coder",
      name: "External CLI Coder",
      description: "Runs headless CLI backend",
      systemPrompt: "Execute via external CLI driver",
      access: "write",
      anchorStrategy: "directory",
      backend: { type: "cli", driverId: "opencode" },
    });

    const backendRegistry = new SubagentBackendRegistry();
    const cliCalls: SubagentExecutionInput[] = [];
    backendRegistry.register(
      createFakeBackend({
        id: "cli:opencode",
        type: "cli",
        driverId: "opencode",
        execute: async (input) => {
          cliCalls.push(input);
          return {
            status: "completed",
            summary: "External CLI finished build successfully. @coordinator done.",
            artifacts: [],
          };
        },
      }),
    );

    const scheduler = new AnchorQueueScheduler();
    const runtime = new SwarmWorkerRuntime({
      board,
      roster,
      roleRegistry,
      backendRegistry,
      scheduler,
      defaultCwd: tmp,
      guardrails: { minWakeupCooldownMs: 0 },
    });

    const spawned = await runtime.spawnWorker({
      name: "opencode-worker",
      roleProfileId: "cli_coder",
      brief: "Run external CLI build",
    });

    expect(spawned.backendId).toBe("cli:opencode");
    await runtime.waitForIdle(5000);

    expect(cliCalls).toHaveLength(1);
    expect(cliCalls[0].role.backend).toEqual({ type: "cli", driverId: "opencode" });
    expect(board.list().some((m) => m.author === "opencode-worker" && m.content.includes("External CLI finished"))).toBe(true);

    await runtime.dispose();
    await scheduler.dispose();
  });

  it("releases singleton anchor lock immediately when a running worker is stopped, and revives it on later @mention", async () => {
    const tmp = makeTempDir("katsura-swarm-stop-");
    tempDirs.push(tmp);

    const board = new SwarmBoard({ swarmId: "stop-release", baseDir: tmp });
    const roster = new SwarmRoster({ swarmId: "stop-release", baseDir: tmp });
    const roleRegistry = new SubagentRoleRegistry();
    const backendRegistry = new SubagentBackendRegistry();
    const scheduler = new AnchorQueueScheduler();

    const workerAStarted = createDeferred<void>();
    let workerARuns = 0;
    const completedWorkers: string[] = [];

    backendRegistry.register(
      createFakeBackend({
        execute: async (input) => {
          const worker = String(input.metadata?.workerName || "");
          if (worker === "browser-a") {
            workerARuns += 1;
            if (workerARuns === 1) {
              workerAStarted.resolve();
              // Hold singleton anchor until aborted
              await new Promise<void>((_, reject) => {
                input.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
              });
            }
            completedWorkers.push("browser-a-revived");
            return { status: "completed", summary: "Revived browser-a completed!", artifacts: [] };
          }
          completedWorkers.push(worker);
          return { status: "completed", summary: "browser-b acquired anchor and finished.", artifacts: [] };
        },
      }),
    );

    const runtime = new SwarmWorkerRuntime({
      board,
      roster,
      roleRegistry,
      backendRegistry,
      scheduler,
      defaultCwd: tmp,
      guardrails: { minWakeupCooldownMs: 0 },
    });

    await runtime.spawnWorker({
      name: "browser-a",
      roleProfileId: "browser",
      brief: "Inspect page A",
      autoWake: true,
    });

    await workerAStarted.promise;

    // Spawn browser-b on the same singleton anchor ("global:browser") — it queues behind browser-a
    await runtime.spawnWorker({
      name: "browser-b",
      roleProfileId: "browser",
      brief: "Inspect page B",
      autoWake: true,
    });

    // Stopping browser-a aborts its turn and frees the singleton anchor so browser-b proceeds
    const stopped = await runtime.stopWorker("browser-a", "yield browser to browser-b");
    expect(stopped.state).toBe("stopped");

    await runtime.waitForIdle(5000);
    expect(completedWorkers).toEqual(["browser-b"]);
    expect(scheduler.getSnapshot().totalActive).toBe(0);

    // Now revive browser-a via @mention
    runtime.postMessage({
      author: "coordinator",
      kind: "post",
      content: "@browser-a please retry now.",
    });

    await runtime.waitForIdle(5000);
    expect(completedWorkers).toEqual(["browser-b", "browser-a-revived"]);
    expect(roster.get("browser-a")?.state).toBe("waiting");

    await runtime.dispose();
    await scheduler.dispose();
  });
});
