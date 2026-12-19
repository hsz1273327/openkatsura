import fs from "fs";
import os from "os";
import path from "path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  SwarmBoard,
  SwarmRoster,
  SwarmWakeupRouter,
  parseMentions,
  resolveMentionTargets,
  validateSwarmId,
  validateWorkerName,
  type SwarmBlockedWakeup,
  type SwarmWakeupDispatch,
} from "../core/swarm/index.ts";

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openkatsura-swarm-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Swarm @mention parser & validators", () => {
  it("validates worker names and rejects reserved or malformed identifiers", () => {
    expect(validateWorkerName("coder-1")).toEqual({ valid: true, normalized: "coder-1" });
    expect(validateWorkerName("QA_Bot")).toEqual({ valid: true, normalized: "qa_bot" });
    expect(validateWorkerName("all").valid).toBe(false);
    expect(validateWorkerName("coordinator").valid).toBe(false);
    expect(validateWorkerName("coordinator-1").valid).toBe(false);
    expect(validateWorkerName("-bad").valid).toBe(false);
    expect(validateWorkerName("a".repeat(25)).valid).toBe(false);
    expect(validateWorkerName("").valid).toBe(false);
  });

  it("validates swarmId and rejects path traversal", () => {
    expect(validateSwarmId("swarm-alpha_01")).toBe("swarm-alpha_01");
    expect(() => validateSwarmId("../escape")).toThrow(/Invalid swarmId/);
    expect(() => validateSwarmId("a/b")).toThrow(/Invalid swarmId/);
  });

  it("parses @mentions accurately while ignoring emails and code regions", () => {
    const text = [
      "请@coder-1 检查接口，然后 (@reviewer) 帮忙 review。",
      "Ignore email user@example.com and inline `@ignored-inline`.",
      "```ts",
      "const msg = '@ignored-fenced';",
      "```",
      "Also notify @ALL and @coder-1 again.",
    ].join("\n");

    expect(parseMentions(text)).toEqual(["coder-1", "reviewer", "all"]);
  });

  it("resolves @all and named mentions while skipping self and killed members", () => {
    const roster = new SwarmRoster({ swarmId: "resolve-test" });
    roster.addWorker({ name: "coder", brief: "Implement feature" });
    roster.addWorker({ name: "reviewer", brief: "Review code" });
    roster.addWorker({ name: "retired", brief: "Old worker" });
    roster.kill("retired");

    const broadcastRes = resolveMentionTargets(["all"], roster.list(), "coder");
    expect(broadcastRes.broadcast).toBe(true);
    expect(broadcastRes.targets.map((m) => m.name)).toEqual(["coordinator", "reviewer"]);
    expect(broadcastRes.skippedSelf).toEqual(["coder"]);
    expect(broadcastRes.skippedKilled).toEqual(["retired"]);

    const namedRes = resolveMentionTargets(["reviewer", "retired", "coder", "ghost"], roster.list(), "coder");
    expect(namedRes.broadcast).toBe(false);
    expect(namedRes.targets.map((m) => m.name)).toEqual(["reviewer"]);
    expect(namedRes.skippedKilled).toEqual(["retired"]);
    expect(namedRes.skippedSelf).toEqual(["coder"]);
    expect(namedRes.unknownMentions).toEqual(["ghost"]);
  });
});

describe("SwarmBoard persistence and querying", () => {
  it("appends messages to JSONL, reloads cleanly, and recovers from a truncated trailing line", () => {
    const baseDir = createTempDir();
    const board = new SwarmBoard({ swarmId: "board-persist", baseDir });

    const m1 = board.append({
      author: "coordinator",
      kind: "brief",
      content: "@coder-1 Please implement the parser.",
    });
    const m2 = board.append({
      author: "coder-1",
      content: "@coordinator Done! Ready for @reviewer.",
      replyToSeq: m1.seq,
    });

    expect(m1.seq).toBe(1);
    expect(m2.seq).toBe(2);
    expect(m2.mentions).toEqual(["coordinator", "reviewer"]);
    expect(board.boardFilePath).toBeTruthy();

    // Simulate a crash leaving a truncated trailing JSON line
    fs.appendFileSync(board.boardFilePath!, "{\"seq\":3,\"broken\":", "utf8");

    const reloaded = new SwarmBoard({ swarmId: "board-persist", baseDir });
    expect(reloaded.count()).toBe(2);
    expect(reloaded.getLatestSeq()).toBe(2);
    expect(reloaded.getBySeq(2)?.replyToSeq).toBe(1);
    expect(reloaded.list({ afterSeq: 1 }).map((m) => m.seq)).toEqual([2]);
    expect(reloaded.list({ mention: "reviewer" }).map((m) => m.seq)).toEqual([2]);
    expect(reloaded.list({ author: "coordinator" }).map((m) => m.seq)).toEqual([1]);
  });

  it("enforces maxMessages guardrail", () => {
    const board = new SwarmBoard({ swarmId: "board-cap", maxMessages: 2 });
    board.append({ author: "coordinator", content: "one" });
    board.append({ author: "coordinator", content: "two" });
    expect(() => board.append({ author: "coordinator", content: "three" })).toThrow(/maxMessages/);
  });
});

describe("SwarmRoster lifecycle and persistence", () => {
  it("manages worker states, model switches, permanent kill, and persists across reloads", () => {
    const baseDir = createTempDir();
    let currentTime = Date.parse("2026-12-19T10:00:00.000Z");
    const now = () => new Date(currentTime);

    const roster = new SwarmRoster({
      swarmId: "roster-life",
      baseDir,
      title: "M6 Swarm",
      coordinatorModel: "gpt-5",
      now,
    });

    const coder = roster.addWorker({
      name: "coder",
      brief: "Write code",
      roleProfileId: "coder",
      workspaceMode: "branch",
      maxTurns: 5,
    });
    expect(coder.state).toBe("waiting");
    expect(coder.model).toBe("gpt-5");

    // Transition waiting -> working -> stopped -> waiting
    roster.setState("coder", "working");
    expect(() => roster.setModel("coder", "claude-sonnet")).toThrow(/currently working/);

    roster.setState("coder", "stopped");
    roster.setModel("coder", "claude-sonnet");
    expect(roster.get("coder")?.model).toBe("claude-sonnet");

    roster.setState("coder", "waiting");
    roster.recordTurn("coder");
    expect(roster.get("coder")?.turnsUsed).toBe(1);
    expect(roster.getTotalTurnsUsed()).toBe(1);

    // Idle sleep guardrail
    roster.setState("coder", "working");
    currentTime += 130_000;
    const slept = roster.markIdleWorkersAsWaiting(currentTime, 120_000);
    expect(slept.map((m) => m.name)).toEqual(["coder"]);
    expect(roster.get("coder")?.state).toBe("waiting");

    // Permanent kill
    expect(() => roster.kill("coordinator")).toThrow(/Coordinator cannot be killed/);
    roster.kill("coder");
    expect(roster.get("coder")?.state).toBe("killed");
    expect(() => roster.setState("coder", "waiting")).toThrow(/permanently killed/);

    // Reload from disk
    const reloaded = new SwarmRoster({ swarmId: "roster-life", baseDir });
    expect(reloaded.getTitle()).toBe("M6 Swarm");
    expect(reloaded.get("coder")?.state).toBe("killed");
    expect(reloaded.get("coder")?.model).toBe("claude-sonnet");
    expect(reloaded.getTotalTurnsUsed()).toBe(1);
  });
});

describe("SwarmWakeupRouter reactive routing & guardrails", () => {
  it("wakes targeted workers reactively, revives stopped workers, and coalesces mentions while working", () => {
    const board = new SwarmBoard({ swarmId: "router-basic" });
    const roster = new SwarmRoster({ swarmId: "router-basic" });
    roster.addWorker({ name: "coder", brief: "Implement" });
    roster.addWorker({ name: "reviewer", brief: "Review" });
    roster.setState("reviewer", "stopped");

    const wakeups: SwarmWakeupDispatch[] = [];
    const router = new SwarmWakeupRouter({
      board,
      roster,
      guardrails: { minWakeupCooldownMs: 0 },
      onWakeup: (dispatch) => {
        wakeups.push(dispatch);
      },
    });

    // 1. Coordinator wakes coder and revives stopped reviewer via @all
    const out1 = router.postAndRoute({
      author: "coordinator",
      kind: "brief",
      content: "@all Let's start the sprint.",
    });
    expect(out1.broadcast).toBe(true);
    expect(out1.dispatched.map((d) => d.targetName)).toEqual(["coder", "reviewer"]);
    expect(out1.dispatched.find((d) => d.targetName === "reviewer")?.revivedFromStopped).toBe(true);
    expect(roster.get("coder")?.state).toBe("working");
    expect(roster.get("reviewer")?.state).toBe("working");

    // 2. While coder is working, two more mentions arrive -> queued instead of double-waking
    const out2 = router.postAndRoute({
      author: "coordinator",
      content: "@coder Also add unit tests.",
    });
    const out3 = router.postAndRoute({
      author: "coordinator",
      content: "@coder And run lint.",
    });
    expect(out2.queued).toEqual(["coder"]);
    expect(out3.queued).toEqual(["coder"]);
    expect(router.getPendingCount("coder")).toBe(2);
    expect(wakeups).toHaveLength(2);

    // 3. When coder finishes its turn and goes idle, queued mentions flush as a single coalesced wakeup
    const flushed = router.onWorkerIdle("coder");
    expect(flushed).not.toBeNull();
    expect(flushed?.triggerMessages.map((m) => m.seq)).toEqual([2, 3]);
    expect(router.getPendingCount("coder")).toBe(0);
    expect(wakeups).toHaveLength(3);

    router.dispose();
  });

  it("prevents automated worker ping-pong loops and resets after coordinator/user intervention", () => {
    const board = new SwarmBoard({ swarmId: "router-loop" });
    const roster = new SwarmRoster({ swarmId: "router-loop" });
    roster.addWorker({ name: "alpha", brief: "Worker A" });
    roster.addWorker({ name: "beta", brief: "Worker B" });

    const blockedEvents: SwarmBlockedWakeup[] = [];
    const router = new SwarmWakeupRouter({
      board,
      roster,
      guardrails: { maxPingPongDepth: 2, minWakeupCooldownMs: 0 },
      onGuardrailBlocked: (b) => blockedEvents.push(b),
    });

    // Hop 1: alpha -> beta (allowed)
    const h1 = router.postAndRoute({ author: "alpha", content: "@beta ping 1" });
    expect(h1.dispatched.map((d) => d.targetName)).toEqual(["beta"]);
    roster.setState("beta", "waiting");

    // Hop 2: beta -> alpha (allowed, depth == 2)
    const h2 = router.postAndRoute({ author: "beta", content: "@alpha pong 2" });
    expect(h2.dispatched.map((d) => d.targetName)).toEqual(["alpha"]);
    roster.setState("alpha", "waiting");

    // Hop 3: alpha -> beta (depth == 3 > maxPingPongDepth 2 -> BLOCKED)
    const h3 = router.postAndRoute({ author: "alpha", content: "@beta ping 3" });
    expect(h3.dispatched).toEqual([]);
    expect(h3.blocked).toHaveLength(1);
    expect(h3.blocked[0].reason).toBe("ping_pong_loop_detected");
    expect(blockedEvents).toHaveLength(1);

    // Human or coordinator intervention resets loop depth
    const h4 = router.postAndRoute({
      author: "user",
      kind: "intervention",
      content: "@beta Please finalize and stop bouncing.",
    });
    expect(router.getAutomatedHopDepth()).toBe(0);
    expect(h4.dispatched.map((d) => d.targetName)).toEqual(["beta"]);

    router.dispose();
  });

  it("enforces per-worker and global turn budgets and sweeps idle workers", () => {
    let currentTime = Date.parse("2026-12-19T12:00:00.000Z");
    const now = () => new Date(currentTime);

    const board = new SwarmBoard({ swarmId: "router-budget", now });
    const roster = new SwarmRoster({ swarmId: "router-budget", now });
    roster.addWorker({ name: "w1", brief: "Worker 1", maxTurns: 1 });
    roster.addWorker({ name: "w2", brief: "Worker 2", maxTurns: 5 });

    const onWakeup = vi.fn();
    const router = new SwarmWakeupRouter({
      board,
      roster,
      guardrails: { maxTotalTurns: 2, minWakeupCooldownMs: 0, idleSleepTimeoutMs: 10_000 },
      onWakeup,
      now,
    });

    // Exhaust w1's per-worker budget (1/1)
    roster.recordTurn("w1");
    const out1 = router.postAndRoute({ author: "coordinator", content: "@w1 do more" });
    expect(out1.blocked[0]?.reason).toBe("worker_turn_budget_exceeded");

    // Wake w2 (total turns 1/2 -> allowed)
    const out2 = router.postAndRoute({ author: "coordinator", content: "@w2 take over" });
    expect(out2.dispatched.map((d) => d.targetName)).toEqual(["w2"]);
    expect(roster.get("w2")?.state).toBe("working");

    // Advance clock past idleSleepTimeoutMs -> sweep puts w2 back to waiting
    currentTime += 15_000;
    const sweep = router.sweepIdleWorkers(currentTime);
    expect(sweep.slept).toEqual(["w2"]);
    expect(roster.get("w2")?.state).toBe("waiting");

    // Exhaust global budget (2/2) -> w2 blocked
    roster.recordTurn("w2");
    const out3 = router.postAndRoute({ author: "coordinator", content: "@w2 one more" });
    expect(out3.blocked[0]?.reason).toBe("swarm_turn_budget_exceeded");

    router.dispose();
  });
});
