import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHeartbeat } from "../lib/desk/heartbeat.ts";

describe("Heartbeat local sentinel guardrails (Milestone #9 · #100)", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir && fs.existsSync(dir)) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it("skips Phase 1 and Phase 2 LLM calls when neither desk files nor jian.md changed", async () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), "katsura-sentinel-noop-"));
    tempDirs.push(ws);
    const registryPath = path.join(ws, ".jian-registry.json");
    fs.writeFileSync(path.join(ws, "jian.md"), "Organize PDF files\n", "utf8");

    const onBeat = vi.fn(async () => undefined);
    const onJianBeat = vi.fn(async () => undefined);
    const files = [{ name: "notes.txt", isDir: false, size: 12, mtime: 1000 }];

    const hb = createHeartbeat({
      getDeskFiles: () => files,
      getWorkspacePath: () => ws,
      getAgentName: () => "Katsura",
      registryPath,
      onBeat,
      onJianBeat,
      locale: "zh",
    });

    // First beat observes initial files + initial jian.md
    await hb.beat();
    expect(onBeat).toHaveBeenCalledTimes(1);
    expect(onJianBeat).toHaveBeenCalledTimes(1);

    // Second beat with zero changes triggers neither Phase 1 nor Phase 2
    await hb.beat();
    expect(onBeat).toHaveBeenCalledTimes(1);
    expect(onJianBeat).toHaveBeenCalledTimes(1);
  });

  it("enforces rolling maxRunsPerWindow sentinel budget guardrail", async () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), "katsura-sentinel-budget-"));
    tempDirs.push(ws);
    const registryPath = path.join(ws, ".jian-registry.json");

    let currentMs = 1_000_000;
    let mtime = 1000;
    const onBeat = vi.fn(async () => undefined);
    const onJianBeat = vi.fn(async () => undefined);

    const hb = createHeartbeat({
      getDeskFiles: () => [{ name: "report.md", isDir: false, size: 20, mtime }],
      getWorkspacePath: () => ws,
      getAgentName: () => "Katsura",
      registryPath,
      onBeat,
      onJianBeat,
      maxRunsPerWindow: 2,
      budgetWindowMs: 60_000,
      now: () => currentMs,
      locale: "zh",
    });

    // Initial beat consumes slot 1/2
    await hb.beat();
    expect(onBeat).toHaveBeenCalledTimes(1);

    // Change 1 consumes slot 2/2
    mtime = 2000;
    await hb.beat();
    expect(onBeat).toHaveBeenCalledTimes(2);
    expect(hb.getSentinelStats().budgetExhausted).toBe(true);

    // Change 2 within budget window -> blocked by sentinel guardrail
    mtime = 3000;
    await hb.beat();
    expect(onBeat).toHaveBeenCalledTimes(2);

    // Advance past budget window -> budget resets and Change 3 runs
    currentMs += 61_000;
    mtime = 4000;
    await hb.beat();
    expect(onBeat).toHaveBeenCalledTimes(3);
  });
});
