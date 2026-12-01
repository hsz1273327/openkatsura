/* global process, console, setTimeout, clearTimeout */
/**
 * Isolated plugin worker bootstrap for OpenKatsura Plugin Protocol 1.1.
 * Runs inside a Node 24 child process with `--permission` enabled.
 */
import { pathToFileURL } from "node:url";

const DEFAULT_HOST_BUS_TIMEOUT_MS = 15_000;
const toolHandlers = new Map();
const pendingHostRequests = new Map();
let hostReqSeq = 0;
let pluginInstance = null;
let workerCtx = null;

function sendIpc(message) {
  if (typeof process.send === "function") {
    process.send(message);
  }
}

function requestHostBus(type, payload, options = {}) {
  const timeoutMs = typeof options?.timeoutMs === "number" && options.timeoutMs > 0
    ? options.timeoutMs
    : DEFAULT_HOST_BUS_TIMEOUT_MS;
  return new Promise((resolve, reject) => {
    const id = `host-${++hostReqSeq}`;
    const timer = setTimeout(() => {
      pendingHostRequests.delete(id);
      const err = new Error(`Host bus request "${type}" timed out after ${timeoutMs}ms`);
      err.code = "HOST_BUS_TIMEOUT";
      reject(err);
    }, timeoutMs);
    timer.unref?.();
    pendingHostRequests.set(id, { resolve, reject, timer });
    if (typeof process.send !== "function") {
      clearTimeout(timer);
      pendingHostRequests.delete(id);
      const err = new Error("Worker IPC channel is unavailable");
      err.code = "WORKER_IPC_UNAVAILABLE";
      reject(err);
      return;
    }
    sendIpc({ type: "host_bus_request", id, busType: type, payload });
  });
}

function serializeError(err) {
  if (!err || typeof err !== "object") {
    return { message: String(err) };
  }
  return {
    message: err.message || String(err),
    code: err.code || undefined,
    status: err.status || undefined,
    name: err.name || "Error",
  };
}

process.on("message", async (msg) => {
  if (!msg || typeof msg !== "object") return;

  if (msg.type === "host_bus_response") {
    const pending = pendingHostRequests.get(msg.id);
    if (!pending) return;
    clearTimeout(pending.timer);
    pendingHostRequests.delete(msg.id);
    if (msg.ok) {
      pending.resolve(msg.result);
    } else {
      const err = new Error(msg.error?.message || "Host bus request failed");
      if (msg.error?.code) err.code = msg.error.code;
      if (msg.error?.status) err.status = msg.error.status;
      pending.reject(err);
    }
    return;
  }

  if (msg.type === "init") {
    try {
      const { pluginId, pluginDir, dataDir, entryPath } = msg;
      workerCtx = Object.freeze({
        pluginId,
        pluginDir,
        dataDir,
        registerTool(toolDef) {
          if (!toolDef || typeof toolDef.name !== "string" || typeof toolDef.execute !== "function") {
            throw new Error("registerTool requires { name, execute }");
          }
          toolHandlers.set(toolDef.name, toolDef);
          return () => {
            toolHandlers.delete(toolDef.name);
          };
        },
        bus: Object.freeze({
          request: requestHostBus,
        }),
        log: Object.freeze({
          info: (...args) => console.log(`[worker:${pluginId}]`, ...args),
          warn: (...args) => console.warn(`[worker:${pluginId}]`, ...args),
          error: (...args) => console.error(`[worker:${pluginId}]`, ...args),
          debug: (...args) => console.debug(`[worker:${pluginId}]`, ...args),
        }),
      });

      const mod = await import(pathToFileURL(entryPath).href);
      if (mod.tools && typeof mod.tools === "object") {
        for (const [name, def] of Object.entries(mod.tools)) {
          if (typeof def === "function") {
            toolHandlers.set(name, { name, description: "", parameters: {}, execute: def });
          } else if (def && typeof def.execute === "function") {
            toolHandlers.set(def.name || name, { name: def.name || name, ...def });
          }
        }
      }

      if (typeof mod.default === "function") {
        const instance = new mod.default();
        pluginInstance = instance;
        instance.ctx = workerCtx;
        if (typeof instance.onload === "function") {
          await instance.onload(workerCtx);
        }
      } else if (typeof mod.activate === "function") {
        await mod.activate(workerCtx);
      }

      const registeredTools = [...toolHandlers.values()].map((t) => ({
        name: t.name,
        description: t.description || "",
        parameters: t.parameters || { type: "object", properties: {} },
      }));
      sendIpc({ type: "response", id: msg.id, ok: true, result: { tools: registeredTools } });
    } catch (err) {
      sendIpc({ type: "response", id: msg.id, ok: false, error: serializeError(err) });
    }
    return;
  }

  if (msg.type === "call_tool") {
    try {
      const handler = toolHandlers.get(msg.toolName);
      if (!handler || typeof handler.execute !== "function") {
        const err = new Error(`Worker tool "${msg.toolName}" is not registered`);
        err.code = "WORKER_TOOL_NOT_FOUND";
        throw err;
      }
      const result = await handler.execute(msg.params ?? {}, workerCtx);
      sendIpc({ type: "response", id: msg.id, ok: true, result });
    } catch (err) {
      sendIpc({ type: "response", id: msg.id, ok: false, error: serializeError(err) });
    }
    return;
  }

  if (msg.type === "shutdown") {
    try {
      if (pluginInstance && typeof pluginInstance.onunload === "function") {
        await pluginInstance.onunload();
      }
      sendIpc({ type: "response", id: msg.id, ok: true, result: { stopped: true } });
    } catch (err) {
      sendIpc({ type: "response", id: msg.id, ok: false, error: serializeError(err) });
    } finally {
      process.exit(0);
    }
  }
});
