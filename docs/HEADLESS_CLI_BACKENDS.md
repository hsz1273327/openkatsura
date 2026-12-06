# Pluginized Headless CLI Execution Backends / 插件化无头 CLI 执行后端指南

OpenKatsura decouples Subagent execution from the LLM loop via `SubagentExecutionBackend` (`core/subagent/execution-backend.ts`).

- **Default Built-in Backend (`builtin`)**: Uses OpenKatsura server's bundled **Pi SDK** (`@earendil-works/pi-*`) through `BuiltinSubagentExecutionBackend` (`SessionCoordinator.executeIsolated()`). Zero external binary setup is required.
- **External Headless CLI Backends (Plugin Protocol 1.1)**: All external headless CLI agents and domain CLIs are delivered as **plugins** declaring `app/subagent.backend` and `app/process.spawn`. Core does not hardcode vendor CLIs.

OpenKatsura 通过 `SubagentExecutionBackend` 将子代理执行引擎与主会话解耦：默认执行后端继续使用服务端自带的内置 **Pi**（`builtin`），所有外部无头 CLI 执行后端均通过 **Plugin Protocol 1.1** 插件注册，保持核心轻量与可扩展。

---

## 1. Architecture / 架构概览

```
Subagent Tool / Role Dispatch
  └─ AnchorQueueScheduler (parallel / git-repo / git-worktree / directory / singleton)
       └─ SubagentBackendRegistry
            ├─ builtin  ──► BuiltinSubagentExecutionBackend (Server-bundled Pi SDK)
            └─ cli:<id> ──► CliSubagentBackend (spawn shell:false, streaming, teardown)
                               ▲
                               │ EventBus: subagent:register-backend
                               │ (gated by app/subagent.backend)
                        Plugin Protocol 1.1 Plugins
                        ├─ examples/plugins/headless-cli-agy
                        ├─ examples/plugins/headless-cli-pi
                        ├─ examples/plugins/headless-cli-opencode
                        └─ examples/plugins/headless-cli-backend-example (template)
```

---

## 2. First-Party & Example Plugins / 官方参考插件与样例

| Plugin Directory | Driver ID | Purpose |
| --- | --- | --- |
| [`examples/plugins/headless-cli-backend-example`](../examples/plugins/headless-cli-backend-example) | `example-cli` | Runnable template with cross-platform `mock-cli.mjs` for third-party developers |
| [`examples/plugins/headless-cli-agy`](../examples/plugins/headless-cli-agy) | `agy` | Antigravity headless CLI (`agy --print --output-format stream-json "{{prompt}}"`) |
| [`examples/plugins/headless-cli-pi`](../examples/plugins/headless-cli-pi) | `pi-cli` | External standalone `pi` CLI binary (optional; default `builtin` already uses bundled Pi) |
| [`examples/plugins/headless-cli-opencode`](../examples/plugins/headless-cli-opencode) | `opencode` | OpenCode headless CLI (`opencode run --format json "{{prompt}}"`) |

---

## 3. Security Boundaries / 安全边界

1. **Capability Gating (`app/subagent.backend`)**:
   - Calling `subagent:register-backend`, `subagent:unregister-backend`, or `subagent:list-backends` on the EventBus requires `app/subagent.backend` to be declared in `manifest.json` and explicitly granted in `PluginPermissionLedger` (`Settings → Plugins`).
   - Granting `app/subagent.backend` automatically reloads the plugin so its backend appears immediately.
2. **No Shell Interpolation (`shell: false`)**:
   - `normalizeHeadlessCliDriverSpec` rejects shell metacharacters (`;`, `&`, `|`, `` ` ``, `$`, `<`, `>`, `\r`, `\n`, `\0`) in `command` and validates every element of `argsTemplate`.
   - Only 5 structured placeholders are allowed inside `argsTemplate`: `{{prompt}}`, `{{cwd}}`, `{{roleId}}`, `{{anchorKey}}`, `{{taskId}}`.
   - Reserved id `"builtin"` cannot be registered, replaced, or unregistered by plugins.
3. **Allowlisted Environment (`envAllowlist`)**:
   - `resolveHeadlessCliEnv` passes only a minimal OS baseline (`PATH`, `HOME`, `LANG`, `TMPDIR`, etc.) plus explicitly allowlisted variable names in `driver.envAllowlist`. Unlisted secrets (e.g. unrelated cloud credentials) are never leaked to child processes.
4. **Plugin Ownership & Automatic Cleanup**:
   - A plugin can only replace or unregister backends it owns; host-owned and other plugins' backends are protected.
   - `replace: true` validates upfront and rolls back cleanly on failure.
   - When a plugin is disabled, reloaded, or unloaded, `PluginManager` emits `plugin_unloaded` and all backends/drivers owned by that plugin are automatically unregistered.
5. **Process-Group Teardown**:
   - On `AbortSignal` or `timeoutMs`, `CliSubagentBackend` terminates the entire detached process group (`SIGTERM` → grace window → `SIGKILL` on POSIX; `taskkill /PID <pid> /T /F` on Windows).

---

## 4. Authoring Your Own Headless CLI Backend Plugin / 编写自定义无头 CLI 后端插件

Start by copying [`examples/plugins/headless-cli-backend-example`](../examples/plugins/headless-cli-backend-example).

### Step 1: `manifest.json` (Plugin Protocol 1.1)

```json
{
  "manifestVersion": "1.1",
  "id": "headless-cli-mytool",
  "name": "My Custom CLI Backend",
  "version": "0.1.0",
  "entry": "index.js",
  "execution": "in-process",
  "capabilities": [
    "app/subagent.backend",
    "app/process.spawn"
  ],
  "activation": {
    "mode": "on-startup"
  }
}
```

### Step 2: `index.js`

```js
const DRIVER_ID = "mytool";

export default {
  async onload(ctx) {
    const res = await ctx.bus.request("subagent:register-backend", {
      replace: true,
      driver: {
        id: DRIVER_ID,
        name: "My Custom CLI",
        command: "mytool",
        argsTemplate: ["run", "--prompt", "{{prompt}}", "--cwd", "{{cwd}}"],
        stdinMode: "none",          // "none" | "prompt"
        outputParser: "jsonl",      // "text" | "jsonl" | "last-message"
        cwdMode: "optional",        // "inherit" | "optional" | "required"
        envAllowlist: ["MYTOOL_API_KEY"],
        timeoutMs: 300_000,
        healthCheck: { args: ["--version"], timeoutMs: 10_000 },
      },
    });
    if (!res?.ok) throw new Error(res?.error || "Failed to register CLI backend");
  },

  async onunload(ctx) {
    try {
      await ctx.bus.request("subagent:unregister-backend", { driverId: DRIVER_ID });
    } catch {
      // Host also cleans up on plugin_unloaded.
    }
  },
};
```

### Supported Output Parsers

- **`text`**: Streams stdout lines as `delta` events and returns trimmed stdout as `summary`. Lines starting with `ARTIFACT_PATH: <path>` are automatically captured as file artifacts.
- **`last-message`**: Streams stdout lines and uses the final non-empty line as `summary`.
- **`jsonl`**: Parses newline-delimited JSON events (`status`, `tool_call`/`tool_use`, `tool_result`, `delta`/`text`, `artifact`, `warning`, `error`, `result`/`final`/`completed`) and captures `usage` (`inputTokens`, `outputTokens`, `totalTokens`) and `artifacts`.

### Non-Coding Domain CLI Examples

Because `CliSubagentBackend` runs inside `AnchorQueueScheduler`, you can wrap any deterministic domain CLI as a specialized Subagent role:
- **KiCad (`kicad-cli`)**: `command: "kicad-cli"`, `cwdMode: "required"`, `outputParser: "text"`, emitting `ARTIFACT_PATH:` for exported Gerbers/PDFs.
- **Blender (`blender`)**: `command: "blender"`, `argsTemplate: ["--background", "--python", "render.py", "--", "{{prompt}}"]`, bound to a `singleton` role to serialize GPU renders.
- **FFmpeg (`ffmpeg`)**: `command: "ffmpeg"`, `outputParser: "text"`, paired with a dedicated media-processing role.

---

## 5. REST API & Settings UI / 接口与设置页

- `GET /api/subagent-backends` — Lists the default `builtin` server-bundled Pi backend and all plugin-registered CLI backends.
- `POST /api/subagent-backends/:driverId/probe` — Runs the driver's `healthCheck` safely (requires `settings.write` scope) and returns `{ probe: { available, version, error, latencyMs } }`.
- **Settings → Experiments → Subagent Roles**: View all registered execution backends, click **Test** to probe a CLI driver's binary/version, and edit any role (e.g. `coding`) to switch between **Built-in Pi (Server Bundled)** and any installed **External Headless CLI Plugin**.
