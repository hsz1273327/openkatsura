import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { EventBus } from "../hub/event-bus.ts";
import { createPluginContext } from "../core/plugin-context.ts";
import {
  AnchorQueueScheduler,
  CliSubagentBackend,
  HeadlessCliDriverRegistry,
  SubagentBackendRegistry,
  normalizeSubagentRoleProfile,
  probeHeadlessCliDriver,
  registerSubagentBackendBusHandlers,
  type SubagentProgressEvent,
} from "../core/subagent/index.ts";
import {
  PLUGIN_CAPABILITY_1_1,
  PLUGIN_PROTOCOL_1_1_VERSION,
  validatePluginManifest11,
} from "../packages/plugin-protocol/src/index.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const EXAMPLES_DIR = path.join(REPO_ROOT, "examples", "plugins");

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeCliRole(driverId: string) {
  return normalizeSubagentRoleProfile({
    id: `role-${driverId}`,
    name: `Role ${driverId}`,
    description: "CLI test role",
    systemPrompt: "You are a headless CLI test role.",
    access: "write",
    anchorStrategy: "directory",
    backend: { type: "cli", driverId },
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore temp cleanup failure
    }
  }
});

describe("CliSubagentBackend (#44)", () => {
  it("parses text output, ARTIFACT_PATH lines, and stdinMode=prompt", async () => {
    const tmpDir = makeTempDir("cli-backend-text-");
    const scriptPath = path.join(tmpDir, "echo-cli.mjs");
    fs.writeFileSync(
      scriptPath,
      [
        "import fs from 'node:fs';",
        "const input = fs.readFileSync(0, 'utf8').trim();",
        "console.log('line-1: ' + input);",
        "console.log('ARTIFACT_PATH: /tmp/out/report.md');",
        "console.log('line-2: done');",
      ].join("\n"),
      "utf8",
    );

    const backend = new CliSubagentBackend({
      id: "echo-text",
      name: "Echo Text",
      command: process.execPath,
      argsTemplate: [scriptPath],
      stdinMode: "prompt",
      outputParser: "text",
      cwdMode: "optional",
    });

    const events: SubagentProgressEvent[] = [];
    const result = await backend.execute(
      {
        taskId: "t-text-1",
        role: makeCliRole("echo-text"),
        prompt: "hello from stdin",
        cwd: tmpDir,
        anchorKey: `dir:${tmpDir}`,
      },
      (e) => events.push(e),
    );

    expect(result.status).toBe("completed");
    expect(result.summary).toBe("line-1: hello from stdin\nline-2: done");
    expect(result.artifacts).toEqual([
      { kind: "file", label: "/tmp/out/report.md", path: "/tmp/out/report.md" },
    ]);
    expect(events.some((e) => e.type === "started")).toBe(true);
    expect(events.some((e) => e.type === "artifact")).toBe(true);
    expect(events.some((e) => e.type === "completed")).toBe(true);
  });

  it("parses last-message output and enforces cwdMode=required", async () => {
    const tmpDir = makeTempDir("cli-backend-last-");
    const scriptPath = path.join(tmpDir, "last-cli.mjs");
    fs.writeFileSync(
      scriptPath,
      [
        "console.log('step 1');",
        "console.log('step 2');",
        "console.log('FINAL ANSWER');",
      ].join("\n"),
      "utf8",
    );

    const backend = new CliSubagentBackend({
      id: "last-msg",
      name: "Last Message CLI",
      command: process.execPath,
      argsTemplate: [scriptPath],
      outputParser: "last-message",
      cwdMode: "required",
    });

    const missingCwd = await backend.execute({
      taskId: "t-last-missing",
      role: makeCliRole("last-msg"),
      prompt: "ignored",
      cwd: null,
      anchorKey: "global:test",
    });
    expect(missingCwd.status).toBe("failed");
    expect(missingCwd.error).toContain("requires a working directory");

    const ok = await backend.execute({
      taskId: "t-last-ok",
      role: makeCliRole("last-msg"),
      prompt: "ignored",
      cwd: tmpDir,
      anchorKey: `dir:${tmpDir}`,
    });
    expect(ok.status).toBe("completed");
    expect(ok.summary).toBe("FINAL ANSWER");
  });

  it("streams JSONL progress, tool calls, artifacts, usage, and final summary", async () => {
    const exampleScript = path.join(EXAMPLES_DIR, "headless-cli-backend-example", "mock-cli.mjs");
    const backend = new CliSubagentBackend({
      id: "example-jsonl",
      name: "Example JSONL",
      command: process.execPath,
      argsTemplate: [exampleScript, "--prompt", "{{prompt}}", "--cwd", "{{cwd}}", "--role", "{{roleId}}"],
      outputParser: "jsonl",
      cwdMode: "optional",
    });

    const events: SubagentProgressEvent[] = [];
    const result = await backend.execute(
      {
        taskId: "t-jsonl-1",
        role: makeCliRole("example-jsonl"),
        prompt: "refactor parser",
        cwd: REPO_ROOT,
        anchorKey: `dir:${REPO_ROOT}`,
      },
      (e) => events.push(e),
    );

    expect(result.status).toBe("completed");
    expect(result.summary).toContain("refactor parser");
    expect(result.usage).toEqual({ inputTokens: 12, outputTokens: 24, totalTokens: 36 });
    expect(result.artifacts).toHaveLength(1);
    expect(result.artifacts[0]?.label).toBe("example-report.txt");
    expect(events.map((e) => e.type)).toEqual(
      expect.arrayContaining(["started", "status", "tool_call", "tool_result", "delta", "artifact", "completed"]),
    );
  });

  it("handles AbortSignal cancellation and timeout with clean process teardown", async () => {
    const tmpDir = makeTempDir("cli-backend-cancel-");
    const sleepScript = path.join(tmpDir, "sleep-cli.mjs");
    fs.writeFileSync(
      sleepScript,
      "setTimeout(() => { console.log('never'); }, 30_000);\n",
      "utf8",
    );

    const backend = new CliSubagentBackend({
      driver: {
        id: "slow-cli",
        name: "Slow CLI",
        command: process.execPath,
        argsTemplate: [sleepScript],
        timeoutMs: 5_000,
      },
      killGraceMs: 200,
    });

    // 1. AbortSignal cancellation
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 120);
    const abortedRes = await backend.execute({
      taskId: "t-abort",
      role: makeCliRole("slow-cli"),
      prompt: "wait",
      cwd: tmpDir,
      anchorKey: `dir:${tmpDir}`,
      signal: controller.signal,
    });
    expect(abortedRes.status).toBe("aborted");

    // 2. Timeout expiration
    const timedOutRes = await backend.execute({
      taskId: "t-timeout",
      role: makeCliRole("slow-cli"),
      prompt: "wait",
      cwd: tmpDir,
      anchorKey: `dir:${tmpDir}`,
      timeoutMs: 180,
    });
    expect(timedOutRes.status).toBe("timeout");
    expect(timedOutRes.error).toContain("timed out");
  });

  it("probes driver availability safely and runs serially inside AnchorQueueScheduler", async () => {
    const exampleScript = path.join(EXAMPLES_DIR, "headless-cli-backend-example", "mock-cli.mjs");
    const okBackend = new CliSubagentBackend({
      id: "probe-ok",
      name: "Probe OK",
      command: process.execPath,
      argsTemplate: [exampleScript, "--prompt", "{{prompt}}"],
      outputParser: "jsonl",
      healthCheck: { args: [exampleScript, "--version"], timeoutMs: 5_000 },
    });

    const probeOk = await probeHeadlessCliDriver(okBackend.driver);
    expect(probeOk.available).toBe(true);
    expect(probeOk.version).toContain("example-headless-cli");

    const badBackend = new CliSubagentBackend({
      id: "probe-bad",
      name: "Probe Bad",
      command: "definitely-nonexistent-binary-openkatsura-xyz",
      healthCheck: { args: ["--version"], timeoutMs: 3_000 },
    });
    const probeBad = await probeHeadlessCliDriver(badBackend.driver);
    expect(probeBad.available).toBe(false);
    expect(probeBad.error).toBeTruthy();

    // Serial execution inside AnchorQueueScheduler
    const scheduler = new AnchorQueueScheduler();
    const order: string[] = [];
    const role = makeCliRole("probe-ok");

    const [r1, r2] = await Promise.all([
      scheduler.schedule(
        { anchorKey: "dir:/shared-anchor", policy: "keyed" },
        async () => {
          order.push("start-1");
          const res = await okBackend.execute({
            taskId: "q-1",
            role,
            prompt: "task-1",
            anchorKey: "dir:/shared-anchor",
          });
          order.push("end-1");
          return res;
        },
      ),
      scheduler.schedule(
        { anchorKey: "dir:/shared-anchor", policy: "keyed" },
        async () => {
          order.push("start-2");
          const res = await okBackend.execute({
            taskId: "q-2",
            role,
            prompt: "task-2",
            anchorKey: "dir:/shared-anchor",
          });
          order.push("end-2");
          return res;
        },
      ),
    ]);

    expect(r1.status).toBe("completed");
    expect(r2.status).toBe("completed");
    expect(order).toEqual(["start-1", "end-1", "start-2", "end-2"]);
  });
});

describe("First-party & example headless CLI backend plugins (#44)", () => {
  const pluginDirs = [
    "headless-cli-backend-example",
    "headless-cli-agy",
    "headless-cli-pi",
    "headless-cli-opencode",
  ];

  it("all 4 plugin manifests pass Plugin Protocol 1.1 validation", () => {
    for (const dirName of pluginDirs) {
      const manifestPath = path.join(EXAMPLES_DIR, dirName, "manifest.json");
      const raw = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
      const result = validatePluginManifest11(raw);
      expect(result.ok, `Manifest failed for ${dirName}: ${JSON.stringify(result.errors)}`).toBe(true);
    }
  });

  it("loads headless-cli-backend-example via EventBus and executes end-to-end", async () => {
    const bus = new EventBus();
    const backendRegistry = new SubagentBackendRegistry();
    const driverRegistry = new HeadlessCliDriverRegistry();
    const cleanup = registerSubagentBackendBusHandlers(bus, {
      backendRegistry,
      driverRegistry,
      createCliBackend: (driver) => new CliSubagentBackend(driver),
    });

    const pluginDir = path.join(EXAMPLES_DIR, "headless-cli-backend-example");
    const pluginCtx = createPluginContext({
      pluginId: "headless-cli-backend-example",
      pluginDir,
      dataDir: makeTempDir("example-plugin-data-"),
      bus,
      protocolVersion: PLUGIN_PROTOCOL_1_1_VERSION,
      permissionLedger: { isGranted: () => true },
      capabilities: [
        PLUGIN_CAPABILITY_1_1.SUBAGENT_BACKEND,
        PLUGIN_CAPABILITY_1_1.PROCESS_SPAWN,
      ],
    });

    const mod = await import(pathToFileURL(path.join(pluginDir, "index.js")).href);
    await mod.default.onload(pluginCtx);

    const role = makeCliRole("example-cli");
    const execResult = await backendRegistry.execute({
      taskId: "e2e-example-1",
      role,
      prompt: "run plugin e2e",
      cwd: REPO_ROOT,
      anchorKey: `dir:${REPO_ROOT}`,
    });
    expect(execResult.status).toBe("completed");
    expect(execResult.summary).toContain("run plugin e2e");

    await mod.default.onunload(pluginCtx);
    expect(backendRegistry.get("cli:example-cli")).toBeNull();
    expect(driverRegistry.get("example-cli")).toBeNull();

    cleanup();
  });
});
