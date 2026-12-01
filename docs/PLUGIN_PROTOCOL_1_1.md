# OpenKatsura Plugin Protocol 1.1 Specification / 插件协议 1.1 规范

> **Status / 状态**: Normative Specification (Milestone: `Plugin Protocol 1.1`, Issue #7)  
> **Manifest Version / 清单版本**: `"manifestVersion": "1.1"`  
> **JSON Schema**: [`schemas/plugin-manifest-1.1.schema.json`](../schemas/plugin-manifest-1.1.schema.json)  
> **Validator Module / 校验模块**: `packages/plugin-protocol/src/index.ts` (`@hana/plugin-protocol`)

---

## 1. Overview & Positioning / 概述与定位

OpenKatsura Plugin Protocol **1.1** replaces the coarse two-tier v1 trust model (`restricted` vs. global `full-access` switch) with a **fine-grained, default-deny, per-plugin revocable capability model** (`app/<domain>.<action>`), while maintaining **100% feature parity with all existing v1 capabilities** and adding first-class support for OpenKatsura's **Bridge Workstation providers** (`app/bridge.provide`) and **isolated Node 24 worker processes** (`execution: "isolated-worker"` + `app/process.spawn`).

OpenKatsura 插件协议 **1.1** 用**细粒度、默认拒绝、按单个插件独立授权与撤销的能力模型**（`app/<domain>.<action>`）替代 v1 粗粒度的两级信任模型（`restricted` 与全局 `full-access` 总开关），同时做到：
- **完整覆盖现有 v1 的所有能力与扩展点**（零功能倒退）；
- **对齐 OpenHanako v2 核心能力命名子集**，降低社区扩展移植成本；
- **原生扩充 OpenKatsura 专属的 Bridge 工位驱动权限**（`app/bridge.provide`）；
- **100% 向下兼容遗留 v1 插件**（未写 `manifestVersion` 或 `manifestVersion: 1` 的插件继续走 v1 兼容通道）。

### Why `"1.1"` (string) / 为什么使用字符串 `"1.1"`
- Clearly distinguishes OpenKatsura's capability subset + Bridge extensions from OpenHanako's integer `1` / `2` protocol versions.
- Avoids JSON floating-point representation ambiguity (`1.1` vs `1.10`).

---

## 2. Capability Catalog (25 Atomic Words, 100% v1 Coverage) / 能力词表

All capabilities in Protocol 1.1 are **Default Deny**. A plugin must both:
1. **Declare** the capability in `manifest.json` → `capabilities`; and
2. Be **granted** that capability for its `pluginId` in the host's `PermissionLedger`.

> **Zero-capability baseline / 零权限基线** (`"capabilities": []`):  
> Static `skills/`, `agents/*.json` templates, `contributes.configuration`, private `ctx.config`, private `ctx.dataDir`, and iframe `toast.show` require **no** capability declaration.

| Group / 分组 | Capability Word / 能力词 | Risk / 风险 | Legacy v1 Coverage / 对应 v1 能力 | Description / 说明 |
| --- | --- | --- | --- | --- |
| **Tools & Commands** | `app/tools.expose-to-model` | Medium | `tools/*.js`, `ctx.registerTool` | Expose plugin tools to the LLM for autonomous invocation. / 允许将插件工具暴露给模型自动调用。 |
| | `app/commands.register` | Low | `commands/*.js` slash handler | Register custom slash command handlers. / 允许注册自定义斜杠命令处理器。 |
| **Resources & Network** | `app/resources.read` | Medium | `resource.read`, `resource.search`, `resource.materialize` | Read, search, and materialize user resources outside `dataDir`. / 读取、搜索与物化用户工作区资源。 |
| | `app/resources.write` | High | `resource.write` | Create, modify, move, or delete user resources outside `dataDir`. / 写入、修改或删除用户工作区资源。 |
| | `app/resources.watch` | Medium | `resource.watch` | Subscribe to resource/file change events. / 监听用户资源变更事件。 |
| | `app/network.fetch` | Medium | `network.fetch` | Outbound HTTP/HTTPS constrained by `network.allowedHosts`. / 按域名白名单发起受控外网请求。 |
| **Sessions & Agents** | `app/sessions.read` | Medium | `session.read` | Read session lists, transcripts, and metadata. / 读取会话列表、历史消息与元数据。 |
| | `app/sessions.write` | High | `session.write` | Create/update sessions and append custom messages or cards. / 创建或修改会话、写入自定义消息与卡片。 |
| | `app/session.start-turn` | High | *(split from `session.write`)* | Trigger a model turn (spends user model quota). / 主动触发模型回复（消耗用户额度）。 |
| | `app/agents.read` | Low | `agent.read` | Read agent list and metadata. / 读取助手列表与基础信息。 |
| | `app/agents.write` | High | `agent.write` | Modify agent config or persona files. / 修改助手配置或人设文件。 |
| **Models & Media** | `app/models.sample` | Medium | `model.sample` | Invoke configured chat/utility models directly. / 插件直接调用模型采样推理。 |
| | `app/media.generate` | Medium | `media.generate` | Invoke image, video, or audio generation providers. / 调用图片、视频或音频生成。 |
| | `app/usage.read` | Low | `usage.read` | Read LLM usage ledger and `llm_usage` events. / 读取 LLM 用量账本与事件。 |
| **Providers & Bridge** | `app/provider.provide` | Medium | `providers/*.js`, `provider.read`, `providers.manage` | Register custom chat or media providers. / 注册自定义模型或媒体供应商。 |
| | `app/provider.credentials.read` | High | `provider.credentials.read` | Read stored provider credentials. / 读取已配置供应商凭据（高敏感权限）。 |
| | `app/bridge.provide` | High | `bridge:register-provider` | **OpenKatsura extension**: Register a social-platform Bridge driver for Workstations. / 注册社交平台 Bridge 驱动接入工位。 |
| **Extensions & IPC** | `app/routes.register` | Medium | `routes/*.js` | Mount HTTP routes under `/api/plugins/<id>/*` (required for `page`/`widget`). / 挂载插件 HTTP 路由。 |
| | `app/bus.handle` | Medium | `bus.handle` | Expose custom EventBus capabilities to other plugins. / 向其他插件暴露自定义总线能力。 |
| | `app/hooks.intercept` | High | `extensions/*.js` | Intercept Pi SDK events (tool calls, model requests). / 拦截 Pi SDK 运行时事件。 |
| **Runtime & Process** | `app/tasks.manage` | Medium | `task.read/write/control`, `deferred:*` | Register, schedule, update, and cancel background tasks. / 管理后台与定时任务。 |
| | `app/process.spawn` | High | *(new in 1.1)* | Spawn external child processes (`--allow-child-process` in `isolated-worker`, requires restart on change). / 拉起外部子进程。 |
| **UI Host** | `app/ui.open-external` | Low | `external.open` | Open external URLs from plugin WebView/iframe. / 插件页面打开外部链接。 |
| | `app/ui.clipboard-write` | Medium | `clipboard.writeText` | Write text to system clipboard from plugin WebView/iframe. / 插件页面写入系统剪贴板。 |
| | `app/ui.resources` | Medium | `resource.open`, `resource.pick`, `resource.requestAccess`, `sessionFile.open` | Request host resource preview, picker, or access dialogs from iframe. / 插件页面请求宿主打开、选择或申请访问资源。 |

> **Host-reserved internals (not grantable to community plugins)**: `contributes.settingsTab` (built-in plugins only) and `plugin.dev.*` (dev service only).

---

## 3. Execution & Activation Semantics / 运行时与激活语义

### Execution Modes (`execution`)
- `"in-process"` *(default)*: Runs inside OpenKatsura's bundled Electron Node 24 server process with runtime capability checks on every host API/bus door.
- `"isolated-worker"`: Runs in a dedicated Node 24 child process started with Node's Permission Model (`--permission`). Requires `"entry"` to be declared. `--allow-child-process` is withheld unless `app/process.spawn` is granted in `PermissionLedger`.

### Activation Modes (`activation.mode`)
- `"on-startup"` *(default)*: Loaded during server startup (ideal for persistent Bridge connections like QQ WebSocket).
- `"on-demand"`: Static tool declarations (`activation.tools`) are registered without spawning the plugin until invoked; automatically torn down after `activation.idleTimeoutMs` (`10000`–`86400000` ms).

---

## 4. Semantic Validation Rules / 语义校验规则

Beyond JSON Schema syntax, `validatePluginManifest11()` enforces:
1. `"trust"` is forbidden in `1.1` manifests (must use `"capabilities"`).
2. Declaring `"network"` requires `"app/network.fetch"` in `"capabilities"`, and `"allowedHosts"` cannot contain schemes, paths, or bare `"*"`.
3. Declaring `"contributes.page"`, `"contributes.widget"`, or `"contributes.settings.ui"` requires `"app/routes.register"`.
4. Declaring `"activation.tools"` requires `"app/tools.expose-to-model"`.
5. `"activation.idleTimeoutMs"` is only valid when `"activation.mode"` is `"on-demand"`.
6. `"execution": "isolated-worker"` requires a safe relative `"entry"` path (no `..` traversal or absolute paths).

---

## 5. Unified Error Codes / 统一错误码契约

| Error Code | HTTP Status | Meaning / 含义 |
| --- | --- | --- |
| `PLUGIN_MANIFEST_INVALID` | 400 | Manifest failed Protocol 1.1 syntax or semantic validation; plugin marked `invalid` and not loaded. |
| `PLUGIN_MANIFEST_UNSUPPORTED_VERSION` | 400 | `manifestVersion` is not `"1.1"` when validated against Protocol 1.1. |
| `PLUGIN_CAPABILITY_NOT_DECLARED` | 403 | Plugin invoked a gated host/bus capability not listed in its `manifest.capabilities`. |
| `PLUGIN_CAPABILITY_NOT_GRANTED` | 403 | Capability is declared in manifest, but not granted (or revoked) in `PermissionLedger`. |

---

## 6. Reference Examples / 参考示例

### Example A: Bridge Plugin (`bridge-qq`, Protocol 1.1)
```json
{
  "$schema": "https://openkatsura.dev/schemas/plugin-manifest-1.1.schema.json",
  "manifestVersion": "1.1",
  "id": "bridge-qq",
  "name": "QQ Bot Bridge",
  "version": "1.1.0",
  "description": "Connect QQ Open Platform v2 bots as OpenKatsura Workstations.",
  "entry": "index.js",
  "execution": "in-process",
  "activation": { "mode": "on-startup" },
  "capabilities": [
    "app/bridge.provide",
    "app/network.fetch"
  ],
  "network": {
    "allowedHosts": ["bots.qq.com", "api.sgroup.qq.com"],
    "methods": ["GET", "POST"]
  }
}
```

### Example B: Isolated On-Demand Worker Plugin (LSP-style)
```json
{
  "$schema": "https://openkatsura.dev/schemas/plugin-manifest-1.1.schema.json",
  "manifestVersion": "1.1",
  "id": "code-lsp",
  "name": "Local LSP",
  "version": "0.1.0",
  "entry": "dist/index.js",
  "execution": "isolated-worker",
  "activation": {
    "mode": "on-demand",
    "idleTimeoutMs": 1800000,
    "tools": [
      {
        "name": "lsp_query",
        "description": "Query definitions and references from a local language server.",
        "sessionPermission": { "readOnly": true },
        "parameters": {
          "type": "object",
          "required": ["operation", "file"],
          "properties": {
            "operation": { "type": "string" },
            "file": { "type": "string" }
          }
        }
      }
    ]
  },
  "capabilities": [
    "app/tools.expose-to-model",
    "app/resources.read",
    "app/process.spawn"
  ]
}
```

---

## 7. CLI Validation / 命令行校验

```bash
# Validate a manifest file or plugin directory
npm run validate:plugin-manifest -- path/to/manifest.json
npm run validate:plugin-manifest -- path/to/plugin-dir --json
```
