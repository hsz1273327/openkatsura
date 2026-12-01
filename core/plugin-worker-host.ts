/**
 * PluginWorkerHost — Isolated Node 24 worker process host for Plugin Protocol 1.1
 * (`execution: "isolated-worker"`).
 *
 * Launches the plugin entry inside a child process running Node 24's stable
 * Permission Model (`--permission`):
 * - FS reads restricted to bootstrap script + plugin directory + plugin dataDir
 * - FS writes restricted to plugin dataDir
 * - `--allow-child-process` granted ONLY when `app/process.spawn` is allowed
 *
 * Supports both eager (`on-startup`) and lazy (`on-demand`) activation with
 * configurable `idleTimeoutMs` teardown and clean shutdown on plugin unload.
 */
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_BOOTSTRAP_PATH = path.join(CURRENT_DIR, "plugin-worker-bootstrap.mjs");
const DEFAULT_RPC_TIMEOUT_MS = 15_000;
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 3_000;

function realpathBestEffort(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  try {
    return fs.realpathSync(resolved);
  } catch {
    // Walk up to the nearest existing ancestor so macOS /var -> /private/var
    // symlinks are still resolved even when the leaf directory doesn't exist yet.
    const tail: string[] = [];
    let cur = resolved;
    while (true) {
      const parent = path.dirname(cur);
      if (parent === cur) return resolved;
      tail.unshift(path.basename(cur));
      cur = parent;
      try {
        return path.join(fs.realpathSync(cur), ...tail);
      } catch {
        // continue walking up
      }
    }
  }
}

function expandPermissionPaths(targetPath: string): string[] {
  const resolved = path.resolve(targetPath);
  const real = realpathBestEffort(resolved);
  return resolved === real ? [resolved] : [resolved, real];
}

export interface PluginWorkerHostOptions {
  pluginId: string;
  pluginDir: string;
  dataDir: string;
  entryPath: string;
  allowChildProcess?: boolean | (() => boolean);
  idleTimeoutMs?: number;
  rpcTimeoutMs?: number;
  bootstrapPath?: string;
  execPath?: string;
  onHostBusRequest?: (type: string, payload: unknown) => Promise<unknown> | unknown;
  onStateChange?: (state: "inactive" | "starting" | "running" | "stopped") => void;
}

export interface PluginWorkerToolMetadata {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface SerializedWorkerError {
  message?: string;
  code?: string;
  status?: number;
  name?: string;
}

interface WorkerIpcResponse {
  type: "response";
  id: string;
  ok: boolean;
  result?: unknown;
  error?: SerializedWorkerError;
}

interface WorkerHostBusRequest {
  type: "host_bus_request";
  id: string;
  busType: string;
  payload?: unknown;
}

type CodedError = Error & { code?: string; status?: number };

export class PluginWorkerHost {
  declare readonly pluginId: string;
  declare readonly pluginDir: string;
  declare readonly dataDir: string;
  declare readonly entryPath: string;
  declare _allowChildProcess: () => boolean;
  declare _idleTimeoutMs: number;
  declare _rpcTimeoutMs: number;
  declare _bootstrapPath: string;
  declare _execPath: string;
  declare _onHostBusRequest: ((type: string, payload: unknown) => Promise<unknown> | unknown) | null;
  declare _onStateChange: ((state: "inactive" | "starting" | "running" | "stopped") => void) | null;
  declare _child: ChildProcess | null;
  declare _startPromise: Promise<{ tools: PluginWorkerToolMetadata[] }> | null;
  declare _pending: Map<string, PendingRpc>;
  declare _rpcSeq: number;
  declare _idleTimer: ReturnType<typeof setTimeout> | null;
  declare _state: "inactive" | "starting" | "running" | "stopped";
  declare _lastSpawnArgs: string[];

  constructor(options: PluginWorkerHostOptions) {
    this.pluginId = options.pluginId;
    this.pluginDir = path.resolve(options.pluginDir);
    this.dataDir = path.resolve(options.dataDir);
    this.entryPath = path.resolve(options.entryPath);
    this._allowChildProcess = typeof options.allowChildProcess === "function"
      ? options.allowChildProcess
      : () => options.allowChildProcess === true;
    this._idleTimeoutMs = typeof options.idleTimeoutMs === "number" && options.idleTimeoutMs > 0
      ? options.idleTimeoutMs
      : 0;
    this._rpcTimeoutMs = typeof options.rpcTimeoutMs === "number" && options.rpcTimeoutMs > 0
      ? options.rpcTimeoutMs
      : DEFAULT_RPC_TIMEOUT_MS;
    this._bootstrapPath = path.resolve(options.bootstrapPath || DEFAULT_BOOTSTRAP_PATH);
    this._execPath = options.execPath || process.execPath;
    this._onHostBusRequest = options.onHostBusRequest || null;
    this._onStateChange = options.onStateChange || null;
    this._child = null;
    this._startPromise = null;
    this._pending = new Map();
    this._rpcSeq = 0;
    this._idleTimer = null;
    this._state = "inactive";
    this._lastSpawnArgs = [];
  }

  get state() {
    return this._state;
  }

  get isRunning(): boolean {
    return this._child !== null && !this._child.killed && this._child.exitCode === null;
  }

  get lastSpawnArgs(): readonly string[] {
    return this._lastSpawnArgs;
  }

  _setState(next: "inactive" | "starting" | "running" | "stopped") {
    this._state = next;
    try {
      this._onStateChange?.(next);
    } catch {
      // ignore observer errors
    }
  }

  _clearIdleTimer() {
    if (this._idleTimer) {
      clearTimeout(this._idleTimer);
      this._idleTimer = null;
    }
  }

  _touchIdleTimer() {
    this._clearIdleTimer();
    if (this._idleTimeoutMs <= 0 || !this.isRunning) return;
    this._idleTimer = setTimeout(() => {
      void this.stop();
    }, this._idleTimeoutMs);
    this._idleTimer.unref?.();
  }

  buildSpawnArgs(): string[] {
    const readPaths = new Set<string>([
      ...expandPermissionPaths(this._bootstrapPath),
      ...expandPermissionPaths(this.pluginDir),
      ...expandPermissionPaths(this.dataDir),
    ]);
    const writePaths = new Set<string>(expandPermissionPaths(this.dataDir));
    const args = ["--permission"];
    for (const p of readPaths) {
      args.push(`--allow-fs-read=${p}`);
    }
    for (const p of writePaths) {
      args.push(`--allow-fs-write=${p}`);
    }
    if (this._allowChildProcess()) {
      args.push("--allow-child-process");
    }
    args.push(realpathBestEffort(this._bootstrapPath));
    return args;
  }

  async start(): Promise<{ tools: PluginWorkerToolMetadata[] }> {
    if (this.isRunning && this._state === "running") {
      this._touchIdleTimer();
      return { tools: [] };
    }
    if (this._startPromise) {
      return this._startPromise;
    }

    this._setState("starting");

    const args = this.buildSpawnArgs();
    this._lastSpawnArgs = [...args];

    const run = async () => {
      const child = spawn(this._execPath, args, {
        cwd: realpathBestEffort(this.pluginDir),
        stdio: ["ignore", "pipe", "pipe", "ipc"],
        env: {
          ...process.env,
          ELECTRON_RUN_AS_NODE: "1",
        },
      });
      this._child = child;

      let stderrTail = "";
      child.stderr?.on("data", (chunk) => {
        stderrTail = (stderrTail + String(chunk)).slice(-2048);
      });

      child.on("message", (msg: unknown) => {
        this._handleChildMessage(child, msg);
      });

      child.on("exit", (code, signal) => {
        if (this._child === child) {
          this._child = null;
          this._clearIdleTimer();
          this._setState("inactive");
        }
        const reason = stderrTail.trim()
          ? `Plugin worker "${this.pluginId}" exited (code=${code}, signal=${signal}): ${stderrTail.trim()}`
          : `Plugin worker "${this.pluginId}" exited (code=${code}, signal=${signal})`;
        this._rejectAllPending(new Error(reason));
      });

      child.on("error", (err) => {
        if (this._child === child) {
          this._child = null;
          this._clearIdleTimer();
          this._setState("inactive");
        }
        this._rejectAllPending(err);
      });

      let initResult: { tools?: PluginWorkerToolMetadata[] } | null = null;
      try {
        initResult = (await this._sendRpc(child, {
          type: "init",
          pluginId: this.pluginId,
          pluginDir: realpathBestEffort(this.pluginDir),
          dataDir: realpathBestEffort(this.dataDir),
          entryPath: realpathBestEffort(this.entryPath),
        })) as { tools?: PluginWorkerToolMetadata[] } | null;
      } catch (err) {
        if (this._child === child) {
          this._child = null;
          this._clearIdleTimer();
          this._setState("inactive");
        }
        if (child.exitCode === null && !child.killed) {
          try {
            child.kill("SIGKILL");
          } catch {
            // ignore kill errors during failed-init cleanup
          }
        }
        throw err;
      }

      this._setState("running");
      this._touchIdleTimer();
      return {
        tools: Array.isArray(initResult?.tools) ? initResult.tools : [],
      };
    };

    this._startPromise = run().finally(() => {
      this._startPromise = null;
    });
    return this._startPromise;
  }

  async callTool(toolName: string, params: unknown = {}): Promise<unknown> {
    if (!this.isRunning || this._state !== "running") {
      await this.start();
    }
    const child = this._child;
    if (!child) {
      throw new Error(`Plugin worker "${this.pluginId}" is not running`);
    }
    this._touchIdleTimer();
    const result = await this._sendRpc(child, {
      type: "call_tool",
      toolName,
      params,
    });
    this._touchIdleTimer();
    return result;
  }

  async stop(): Promise<void> {
    this._clearIdleTimer();
    const child = this._child;
    if (!child) {
      this._setState("stopped");
      return;
    }
    this._child = null;

    await new Promise<void>((resolve) => {
      let finished = false;
      const done = () => {
        if (finished) return;
        finished = true;
        clearTimeout(forceKillTimer);
        this._setState("stopped");
        resolve();
      };

      const forceKillTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
        done();
      }, DEFAULT_SHUTDOWN_TIMEOUT_MS);
      forceKillTimer.unref?.();

      child.once("exit", done);
      if (child.exitCode !== null || child.killed) {
        done();
        return;
      }

      try {
        if (child.connected) {
          child.send({ type: "shutdown", id: `shutdown-${++this._rpcSeq}` });
        } else {
          child.kill("SIGTERM");
        }
      } catch {
        try {
          child.kill("SIGTERM");
        } catch {
          done();
        }
      }
    });
  }

  _handleChildMessage(child: ChildProcess, rawMsg: unknown) {
    if (!rawMsg || typeof rawMsg !== "object") return;
    const msg = rawMsg as WorkerIpcResponse | WorkerHostBusRequest;

    if (msg.type === "response" && typeof msg.id === "string") {
      const pending = this._pending.get(msg.id);
      if (!pending) return;
      this._pending.delete(msg.id);
      clearTimeout(pending.timer);
      if (msg.ok) {
        pending.resolve(msg.result);
      } else {
        const err: CodedError = new Error(msg.error?.message || "Worker RPC error");
        if (msg.error?.code) err.code = msg.error.code;
        if (msg.error?.status) err.status = msg.error.status;
        if (msg.error?.name) err.name = msg.error.name;
        pending.reject(err);
      }
      return;
    }

    if (msg.type === "host_bus_request" && typeof msg.id === "string" && typeof msg.busType === "string") {
      void this._handleHostBusRequest(child, msg);
    }
  }

  async _handleHostBusRequest(child: ChildProcess, msg: WorkerHostBusRequest) {
    try {
      if (typeof this._onHostBusRequest !== "function") {
        throw new Error("Host bus bridge unavailable");
      }
      const result = await this._onHostBusRequest(msg.busType, msg.payload);
      if (child.connected) {
        child.send({ type: "host_bus_response", id: msg.id, ok: true, result });
      }
    } catch (rawErr: unknown) {
      const err = rawErr as Partial<CodedError> | null;
      if (child.connected) {
        child.send({
          type: "host_bus_response",
          id: msg.id,
          ok: false,
          error: {
            message: err?.message || String(rawErr),
            code: err?.code,
            status: err?.status,
          },
        });
      }
    }
  }

  _sendRpc(child: ChildProcess, payload: Record<string, unknown>): Promise<unknown> {
    const id = `rpc-${++this._rpcSeq}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._pending.delete(id);
        reject(new Error(`Plugin worker "${this.pluginId}" RPC "${payload.type}" timed out after ${this._rpcTimeoutMs}ms`));
      }, this._rpcTimeoutMs);
      timer.unref?.();

      this._pending.set(id, { resolve, reject, timer });
      try {
        child.send({ ...payload, id });
      } catch (err: unknown) {
        clearTimeout(timer);
        this._pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  _rejectAllPending(err: Error) {
    for (const [id, pending] of this._pending.entries()) {
      clearTimeout(pending.timer);
      this._pending.delete(id);
      pending.reject(err);
    }
  }
}
