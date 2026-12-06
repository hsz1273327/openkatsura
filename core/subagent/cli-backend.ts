import { spawn, type ChildProcess } from "node:child_process";
import type {
  SubagentArtifactKind,
  SubagentExecutionArtifact,
  SubagentExecutionBackend,
  SubagentExecutionInput,
  SubagentExecutionResult,
  SubagentExecutionUsage,
  SubagentProgressListener,
} from "./execution-backend.ts";
import {
  HEADLESS_CLI_DRIVER_ERRORS,
  HeadlessCliDriverError,
  expandHeadlessCliArgs,
  normalizeHeadlessCliDriverSpec,
  resolveHeadlessCliEnv,
  type HeadlessCliDriverInput,
  type HeadlessCliDriverSpec,
  type HeadlessCliProbeResult,
} from "./headless-cli-driver.ts";
import type { SubagentRoleProfile } from "./role-profiles.ts";

const MAX_CAPTURED_CHARS = 4 * 1024 * 1024;
const KILL_GRACE_MS = 2_000;
const ARTIFACT_LINE_RE = /^ARTIFACT_PATH:\s*(.+)$/;
const VALID_ARTIFACT_KINDS = new Set<SubagentArtifactKind>([
  "file",
  "diff",
  "log",
  "json",
  "text",
  "url",
]);

function nowIso(): string {
  return new Date().toISOString();
}

function appendCapped(current: string, chunk: string, limit = MAX_CAPTURED_CHARS): string {
  if (!chunk) return current;
  const remaining = limit - current.length;
  if (remaining <= 0) return current;
  return remaining >= chunk.length ? current + chunk : current + chunk.slice(0, remaining);
}

function killProcessTree(child: ChildProcess, signal: NodeJS.Signals): void {
  const pid = child.pid;
  if (!pid) return;
  if (process.platform === "win32") {
    if (signal === "SIGKILL") {
      try {
        const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
          shell: false,
          stdio: "ignore",
          windowsHide: true,
        });
        killer.unref();
      } catch {
        try { child.kill("SIGKILL"); } catch { /* ignore */ }
      }
      return;
    }
    try { child.kill(); } catch { /* ignore */ }
    return;
  }

  try {
    // Negative PID targets the entire detached process group on POSIX.
    process.kill(-pid, signal);
  } catch {
    try { child.kill(signal); } catch { /* ignore */ }
  }
}

function normalizeArtifactKind(raw: unknown): SubagentArtifactKind {
  if (typeof raw === "string" && VALID_ARTIFACT_KINDS.has(raw as SubagentArtifactKind)) {
    return raw as SubagentArtifactKind;
  }
  return "file";
}

function extractUsage(raw: unknown): SubagentExecutionUsage | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const inputTokens = typeof obj.inputTokens === "number"
    ? obj.inputTokens
    : (typeof obj.input_tokens === "number" ? obj.input_tokens : undefined);
  const outputTokens = typeof obj.outputTokens === "number"
    ? obj.outputTokens
    : (typeof obj.output_tokens === "number" ? obj.output_tokens : undefined);
  const totalTokens = typeof obj.totalTokens === "number"
    ? obj.totalTokens
    : (typeof obj.total_tokens === "number" ? obj.total_tokens : undefined);
  if (inputTokens === undefined && outputTokens === undefined && totalTokens === undefined) {
    return undefined;
  }
  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
  };
}

interface JsonlParseState {
  deltas: string[];
  finalSummary: string | null;
  lastError: string | null;
  artifacts: SubagentExecutionArtifact[];
  usage?: SubagentExecutionUsage;
}

function processJsonlLine(
  line: string,
  taskId: string,
  state: JsonlParseState,
  onProgress?: SubagentProgressListener,
): void {
  const trimmed = line.trim();
  if (!trimmed) return;

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    state.deltas.push(trimmed);
    onProgress?.({ type: "delta", taskId, text: trimmed, timestamp: nowIso() });
    return;
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    const text = String(parsed);
    state.deltas.push(text);
    onProgress?.({ type: "delta", taskId, text, timestamp: nowIso() });
    return;
  }

  const record = parsed as Record<string, unknown>;
  const eventType = typeof record.type === "string" ? record.type.toLowerCase() : "";
  const maybeUsage = extractUsage(record.usage);
  if (maybeUsage) state.usage = maybeUsage;

  if (eventType === "tool_call" || eventType === "tool_use") {
    const toolName = typeof record.toolName === "string"
      ? record.toolName
      : (typeof record.name === "string" ? record.name : "tool");
    const summary = typeof record.summary === "string" ? record.summary : undefined;
    onProgress?.({ type: "tool_call", taskId, toolName, summary, timestamp: nowIso() });
    return;
  }

  if (eventType === "tool_result") {
    const toolName = typeof record.toolName === "string"
      ? record.toolName
      : (typeof record.name === "string" ? record.name : "tool");
    const ok = record.ok !== false && record.isError !== true;
    const summary = typeof record.summary === "string" ? record.summary : undefined;
    onProgress?.({ type: "tool_result", taskId, toolName, ok, summary, timestamp: nowIso() });
    return;
  }

  if (eventType === "artifact") {
    const artifactPath = typeof record.path === "string" ? record.path : null;
    const label = typeof record.label === "string" && record.label.trim()
      ? record.label.trim()
      : (artifactPath || "artifact");
    const artifact: SubagentExecutionArtifact = {
      kind: normalizeArtifactKind(record.kind),
      label,
      ...(artifactPath ? { path: artifactPath } : {}),
      ...(typeof record.content === "string" ? { content: record.content } : {}),
      ...(typeof record.mimeType === "string" ? { mimeType: record.mimeType } : {}),
    };
    state.artifacts.push(artifact);
    onProgress?.({ type: "artifact", taskId, artifact, timestamp: nowIso() });
    return;
  }

  if (eventType === "status" && typeof record.message === "string") {
    onProgress?.({ type: "status", taskId, message: record.message, timestamp: nowIso() });
    return;
  }

  if (eventType === "warning" && typeof record.message === "string") {
    onProgress?.({ type: "warning", taskId, message: record.message, timestamp: nowIso() });
    return;
  }

  if (eventType === "error") {
    const msg = typeof record.error === "string"
      ? record.error
      : (typeof record.message === "string" ? record.message : trimmed);
    state.lastError = msg;
    onProgress?.({ type: "warning", taskId, message: msg, timestamp: nowIso() });
    return;
  }

  if (eventType === "result" || eventType === "final" || eventType === "completed") {
    const text =
      (typeof record.summary === "string" && record.summary)
      || (typeof record.result === "string" && record.result)
      || (typeof record.text === "string" && record.text)
      || (typeof record.content === "string" && record.content)
      || "";
    if (text) {
      state.finalSummary = text;
    }
    return;
  }

  const text =
    (typeof record.text === "string" && record.text)
    || (typeof record.delta === "string" && record.delta)
    || (typeof record.content === "string" && record.content)
    || (typeof record.message === "string" && record.message)
    || "";
  if (text) {
    state.deltas.push(text);
    onProgress?.({ type: "delta", taskId, text, timestamp: nowIso() });
  }
}

export interface CliSubagentBackendOptions {
  driver: HeadlessCliDriverSpec | HeadlessCliDriverInput;
  killGraceMs?: number;
  baseEnv?: NodeJS.ProcessEnv;
}

/**
 * SubagentExecutionBackend implementation that runs a plugin-registered HeadlessCliDriver
 * as a safe child process (shell: false), streaming progress, handling AbortSignal/timeouts
 * with process-group teardown, and capturing final summaries + artifacts.
 */
export class CliSubagentBackend implements SubagentExecutionBackend {
  readonly id: string;
  readonly type = "cli" as const;
  readonly driverId: string;
  readonly name: string;
  readonly description?: string;
  readonly pluginId: string | null;
  readonly driver: HeadlessCliDriverSpec;
  private readonly _killGraceMs: number;
  private readonly _baseEnv?: NodeJS.ProcessEnv;

  constructor(driverOrOptions: HeadlessCliDriverSpec | HeadlessCliDriverInput | CliSubagentBackendOptions) {
    const opts: CliSubagentBackendOptions =
      driverOrOptions && typeof driverOrOptions === "object" && "driver" in driverOrOptions
        ? driverOrOptions
        : { driver: driverOrOptions as HeadlessCliDriverSpec | HeadlessCliDriverInput };

    const normalized = normalizeHeadlessCliDriverSpec(opts.driver);
    this.driver = normalized;
    this.driverId = normalized.id;
    this.id = `cli:${normalized.id}`;
    this.name = normalized.name;
    if (normalized.description) this.description = normalized.description;
    this.pluginId = normalized.pluginId ?? null;
    this._killGraceMs = typeof opts.killGraceMs === "number" && opts.killGraceMs > 0
      ? Math.floor(opts.killGraceMs)
      : KILL_GRACE_MS;
    this._baseEnv = opts.baseEnv;
  }

  supports(role: SubagentRoleProfile): boolean {
    return role.backend.type === "cli" && role.backend.driverId === this.driverId;
  }

  async execute(
    input: SubagentExecutionInput,
    onProgress?: SubagentProgressListener,
  ): Promise<SubagentExecutionResult> {
    const startedAt = Date.now();
    const taskId = input.taskId || `cli-${this.driverId}-${startedAt}`;

    onProgress?.({
      type: "started",
      taskId,
      roleId: input.role.id,
      anchorKey: input.anchorKey,
      timestamp: nowIso(),
    });

    if (this.driver.cwdMode === "required" && !input.cwd) {
      const errorMsg = `HeadlessCliDriver "${this.driverId}" requires a working directory (cwd), but none was provided.`;
      onProgress?.({ type: "failed", taskId, reason: errorMsg, timestamp: nowIso() });
      return {
        status: "failed",
        summary: "",
        artifacts: [],
        error: errorMsg,
        durationMs: Date.now() - startedAt,
        metadata: { driverId: this.driverId, code: HEADLESS_CLI_DRIVER_ERRORS.CWD_REQUIRED },
      };
    }

    if (input.signal?.aborted) {
      const reason = "Execution aborted before launch.";
      onProgress?.({ type: "aborted", taskId, reason, timestamp: nowIso() });
      return {
        status: "aborted",
        summary: "",
        artifacts: [],
        error: reason,
        durationMs: Date.now() - startedAt,
        metadata: { driverId: this.driverId },
      };
    }

    let args: string[];
    try {
      args = expandHeadlessCliArgs(this.driver.argsTemplate, {
        prompt: input.prompt,
        cwd: input.cwd ?? null,
        roleId: input.role.id,
        anchorKey: input.anchorKey,
        taskId,
      });
    } catch (err) {
      const message = err instanceof HeadlessCliDriverError ? err.message : String(err);
      onProgress?.({ type: "failed", taskId, reason: message, timestamp: nowIso() });
      return {
        status: "failed",
        summary: "",
        artifacts: [],
        error: message,
        durationMs: Date.now() - startedAt,
        metadata: { driverId: this.driverId },
      };
    }

    const effectiveTimeoutMs =
      typeof input.timeoutMs === "number" && Number.isFinite(input.timeoutMs) && input.timeoutMs > 0
        ? Math.min(Math.floor(input.timeoutMs), this.driver.timeoutMs)
        : this.driver.timeoutMs;

    const effectiveBaseEnv = this._baseEnv ?? process.env;
    const env = resolveHeadlessCliEnv(this.driver, effectiveBaseEnv);
    if (this.driver.command === process.execPath && effectiveBaseEnv.ELECTRON_RUN_AS_NODE === "1") {
      env.ELECTRON_RUN_AS_NODE = "1";
    }
    const spawnCwd = this.driver.cwdMode === "inherit"
      ? process.cwd()
      : (input.cwd || process.cwd());

    return await new Promise<SubagentExecutionResult>((resolve) => {
      let stdoutAll = "";
      let stderrAll = "";
      let stdoutRemainder = "";
      let stderrRemainder = "";
      let settled = false;
      let aborted = false;
      let timedOut = false;
      let killEscalationTimer: ReturnType<typeof setTimeout> | null = null;
      let timeoutTimer: ReturnType<typeof setTimeout> | null = null;

      const artifacts: SubagentExecutionArtifact[] = [];
      const jsonlState: JsonlParseState = {
        deltas: [],
        finalSummary: null,
        lastError: null,
        artifacts,
      };

      const child = spawn(this.driver.command, args, {
        cwd: spawnCwd,
        env,
        shell: false,
        stdio: ["pipe", "pipe", "pipe"],
        detached: process.platform !== "win32",
        windowsHide: true,
      });

      const terminateChild = () => {
        killProcessTree(child, "SIGTERM");
        if (!killEscalationTimer) {
          killEscalationTimer = setTimeout(() => {
            killProcessTree(child, "SIGKILL");
          }, this._killGraceMs);
          killEscalationTimer.unref?.();
        }
      };

      const onAbort = () => {
        if (settled) return;
        aborted = true;
        terminateChild();
      };

      if (input.signal) {
        input.signal.addEventListener("abort", onAbort, { once: true });
      }

      timeoutTimer = setTimeout(() => {
        if (settled) return;
        timedOut = true;
        terminateChild();
      }, effectiveTimeoutMs);
      timeoutTimer.unref?.();

      const handleStdoutLine = (line: string) => {
        const artifactMatch = line.trim().match(ARTIFACT_LINE_RE);
        if (artifactMatch) {
          const filePath = artifactMatch[1].trim();
          if (filePath) {
            const artifact: SubagentExecutionArtifact = {
              kind: "file",
              label: filePath,
              path: filePath,
            };
            artifacts.push(artifact);
            onProgress?.({ type: "artifact", taskId, artifact, timestamp: nowIso() });
          }
          return;
        }
        if (this.driver.outputParser === "jsonl") {
          processJsonlLine(line, taskId, jsonlState, onProgress);
        } else if (line.length > 0) {
          onProgress?.({ type: "delta", taskId, text: line, timestamp: nowIso() });
        }
      };

      const handleStderrLine = (line: string) => {
        const trimmed = line.trim();
        if (trimmed) {
          onProgress?.({ type: "warning", taskId, message: trimmed, timestamp: nowIso() });
        }
      };

      child.stdout?.setEncoding("utf8");
      child.stdout?.on("data", (chunk: string) => {
        stdoutAll = appendCapped(stdoutAll, chunk);
        const combined = stdoutRemainder + chunk;
        const lines = combined.split(/\r?\n/);
        stdoutRemainder = lines.pop() ?? "";
        for (const line of lines) {
          handleStdoutLine(line);
        }
      });

      child.stderr?.setEncoding("utf8");
      child.stderr?.on("data", (chunk: string) => {
        stderrAll = appendCapped(stderrAll, chunk);
        const combined = stderrRemainder + chunk;
        const lines = combined.split(/\r?\n/);
        stderrRemainder = lines.pop() ?? "";
        for (const line of lines) {
          handleStderrLine(line);
        }
      });

      // Deliver prompt via stdin if requested, then always close stdin so CLI won't hang.
      if (child.stdin) {
        child.stdin.on("error", () => {
          // Child may exit before consuming stdin; handled via close/error events.
        });
        if (this.driver.stdinMode === "prompt") {
          child.stdin.end(input.prompt, "utf8");
        } else {
          child.stdin.end();
        }
      }

      const cleanupTimersAndListeners = () => {
        if (timeoutTimer) {
          clearTimeout(timeoutTimer);
          timeoutTimer = null;
        }
        if (killEscalationTimer) {
          clearTimeout(killEscalationTimer);
          killEscalationTimer = null;
        }
        if (input.signal) {
          input.signal.removeEventListener("abort", onAbort);
        }
      };

      const finish = (result: SubagentExecutionResult) => {
        if (settled) return;
        settled = true;
        cleanupTimersAndListeners();
        resolve(result);
      };

      child.on("error", (err: Error) => {
        const reason = `Failed to spawn headless CLI "${this.driver.command}": ${err.message}`;
        onProgress?.({ type: "failed", taskId, reason, timestamp: nowIso() });
        finish({
          status: "failed",
          summary: "",
          artifacts,
          error: reason,
          durationMs: Date.now() - startedAt,
          metadata: { driverId: this.driverId, command: this.driver.command },
        });
      });

      child.on("close", (code, signal) => {
        if (stdoutRemainder) {
          handleStdoutLine(stdoutRemainder);
          stdoutRemainder = "";
        }
        if (stderrRemainder) {
          handleStderrLine(stderrRemainder);
          stderrRemainder = "";
        }

        const durationMs = Date.now() - startedAt;

        if (aborted) {
          const reason = `Headless CLI "${this.driverId}" aborted by caller.`;
          onProgress?.({ type: "aborted", taskId, reason, timestamp: nowIso() });
          finish({
            status: "aborted",
            summary: "",
            artifacts,
            error: reason,
            durationMs,
            ...(jsonlState.usage ? { usage: jsonlState.usage } : {}),
            metadata: { driverId: this.driverId, command: this.driver.command, exitCode: code, signal },
          });
          return;
        }

        if (timedOut) {
          const reason = `Headless CLI "${this.driverId}" timed out after ${effectiveTimeoutMs}ms.`;
          onProgress?.({ type: "failed", taskId, reason, timestamp: nowIso() });
          finish({
            status: "timeout",
            summary: "",
            artifacts,
            error: reason,
            durationMs,
            ...(jsonlState.usage ? { usage: jsonlState.usage } : {}),
            metadata: { driverId: this.driverId, command: this.driver.command, exitCode: code, signal },
          });
          return;
        }

        const summary = this._buildFinalSummary(stdoutAll, jsonlState);

        if (code !== 0) {
          const errDetail = jsonlState.lastError || stderrAll.trim() || summary || `exit code ${String(code)}`;
          const reason = `Headless CLI "${this.driverId}" exited with code ${String(code)}: ${errDetail}`;
          onProgress?.({ type: "failed", taskId, reason, timestamp: nowIso() });
          finish({
            status: "failed",
            summary,
            artifacts,
            error: reason,
            durationMs,
            ...(jsonlState.usage ? { usage: jsonlState.usage } : {}),
            metadata: { driverId: this.driverId, command: this.driver.command, exitCode: code, signal },
          });
          return;
        }

        onProgress?.({ type: "completed", taskId, summary, timestamp: nowIso() });
        finish({
          status: "completed",
          summary,
          artifacts,
          durationMs,
          ...(jsonlState.usage ? { usage: jsonlState.usage } : {}),
          metadata: { driverId: this.driverId, command: this.driver.command, exitCode: code, signal },
        });
      });
    });
  }

  private _buildFinalSummary(stdoutAll: string, jsonlState: JsonlParseState): string {
    if (this.driver.outputParser === "jsonl") {
      if (jsonlState.finalSummary !== null) return jsonlState.finalSummary.trim();
      return jsonlState.deltas.join("\n").trim();
    }
    const cleanedLines = stdoutAll
      .split(/\r?\n/)
      .filter((line) => !ARTIFACT_LINE_RE.test(line.trim()));
    if (this.driver.outputParser === "last-message") {
      for (let i = cleanedLines.length - 1; i >= 0; i -= 1) {
        const line = cleanedLines[i].trim();
        if (line) return line;
      }
      return "";
    }
    return cleanedLines.join("\n").trim();
  }
}

/**
 * Safely probe a registered HeadlessCliDriver binary for availability and version string.
 */
export async function probeHeadlessCliDriver(
  driver: HeadlessCliDriverSpec,
  options: { baseEnv?: NodeJS.ProcessEnv; timeoutMs?: number } = {},
): Promise<HeadlessCliProbeResult> {
  const startedAt = Date.now();
  const args = driver.healthCheck?.args ?? ["--version"];
  const timeoutMs = options.timeoutMs ?? driver.healthCheck?.timeoutMs ?? 10_000;
  const effectiveBaseEnv = options.baseEnv ?? process.env;
  const env = resolveHeadlessCliEnv(driver, effectiveBaseEnv);
  if (driver.command === process.execPath && effectiveBaseEnv.ELECTRON_RUN_AS_NODE === "1") {
    env.ELECTRON_RUN_AS_NODE = "1";
  }

  return await new Promise<HeadlessCliProbeResult>((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timedOut = false;

    const child = spawn(driver.command, args, {
      env,
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
      windowsHide: true,
    });

    const timer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      killProcessTree(child, "SIGKILL");
    }, timeoutMs);
    timer.unref?.();

    const finish = (result: HeadlessCliProbeResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout = appendCapped(stdout, chunk, 16_384);
    });
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      stderr = appendCapped(stderr, chunk, 16_384);
    });

    child.on("error", (err: Error) => {
      finish({
        driverId: driver.id,
        command: driver.command,
        available: false,
        version: null,
        error: err.message,
        latencyMs: Date.now() - startedAt,
      });
    });

    child.on("close", (code) => {
      const latencyMs = Date.now() - startedAt;
      if (timedOut) {
        finish({
          driverId: driver.id,
          command: driver.command,
          available: false,
          version: null,
          error: `Health check timed out after ${timeoutMs}ms.`,
          latencyMs,
        });
        return;
      }
      const firstLine = (stdout.trim() || stderr.trim()).split(/\r?\n/)[0]?.trim() || null;
      if (code === 0) {
        finish({
          driverId: driver.id,
          command: driver.command,
          available: true,
          version: firstLine,
          error: null,
          latencyMs,
        });
        return;
      }
      finish({
        driverId: driver.id,
        command: driver.command,
        available: false,
        version: null,
        error: firstLine || `Exited with code ${String(code)}`,
        latencyMs,
      });
    });
  });
}
