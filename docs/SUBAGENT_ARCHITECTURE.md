# OpenKatsura Subagent Architecture Guide / 子代理角色、锚点队列与会话模式指南

This guide explains OpenKatsura's Milestone #3 subagent orchestration architecture: **Session Modes** (`lightweight` vs `engineering`), customizable **Subagent Role Profiles**, **Anchor-Based FIFO Queueing** (`AnchorQueueScheduler`), decoupled **Execution Backends**, and **Parent Approval Forwarding**.

本文档介绍 OpenKatsura 里程碑 #3 落地的子代理编排架构：**会话模式**（轻量对话 vs 工程协调）、可自定义**子代理角色配置**、**按资源锚点隔离的 FIFO 队列调度**（`AnchorQueueScheduler`）、解耦**执行后端契约**以及**父会话审批转发**。

---

## 1. Session Modes / 会话模式 (`lightweight` vs `engineering`)

Defined in `core/session-mode.ts` and persisted per session (`session-meta.json`) alongside the global default (`session_mode_default` in `preferences.json`).

| Mode | Default | Main Session Role | Direct Heavy Writes / Shell | Async Subagents |
| :--- | :---: | :--- | :--- | :--- |
| **`lightweight`** | ✅ | Fast conversational assistant with minimal prompt overhead | Allowed (governed by session permission mode) | Allowed (e.g., non-blocking `role: "research"` lookups) |
| **`engineering`** | — | Conversational coordinator (clarify requirements, decompose work, dispatch roles, handle approvals, synthesize results) | Gated (`ACTION_BLOCKED_BY_ENGINEERING_MODE`) — delegate via `subagent({ role: "coding", cwd, task })` | Full role-based dispatch; dispatched subagents (`isSubagent: true`) are **not** gated by engineering mode |

### REST & UI Controls
- **Session UI Switcher**: `SessionModeButton` in the chat input control bar toggles between `lightweight` and `engineering` for the current session (or updates the default when on a pending new session).
- **REST Endpoints** (`chat` scope):
  - `GET /api/session-mode` / `POST /api/session-mode`
  - `GET /api/preferences/session-mode-default` / `PUT /api/preferences/session-mode-default`
- **WebSocket Event**: `session_mode` (`{ type: "session_mode", mode, sessionMode }`).

---

## 2. Subagent Role Profiles / 子代理角色配置

Defined in `core/subagent/role-profiles.ts` and managed by `SubagentRoleRegistry` (persisted under `subagent_roles` in `preferences.json`).

### Built-in Default Roles

| Role ID | Access | Anchor Strategy | Default Backend | Purpose |
| :--- | :--- | :--- | :--- | :--- |
| `research` | `read` | `parallel` | `builtin` | Non-blocking parallel codebase/web exploration and synthesis |
| `coding` | `write` | `git-repo` | `builtin` | Repository-scoped code edits, builds, and tests (FIFO per Git repo, parallel across repos) |
| `browser` | `write` | `singleton` (`global:browser`) | `builtin` | Browser automation serialized under `global:browser` by default (customizable to `profile` for multi-profile isolation) |
| `computer_use` | `write` | `singleton` | `builtin` | Single-instance FIFO desktop GUI automation (`global:desktop`) |

### Managing Roles
- **Tool Discovery**: Call `subagent({ role: "?", task: "" })` to list enabled roles.
- **Settings UI**: `Settings → Experiments → Subagent Roles & Anchor Queues` (`SubagentRolesSection.tsx`) supports viewing, creating, editing, deleting custom roles, resetting built-in overrides, and monitoring live anchor queues.
- **REST API** (`settings.read` / `settings.write`):
  - `GET /api/preferences/subagent-roles`
  - `GET /api/preferences/subagent-roles/queues`
  - `GET /api/preferences/subagent-roles/:id`
  - `POST /api/preferences/subagent-roles`
  - `PUT /api/preferences/subagent-roles/:id`
  - `DELETE /api/preferences/subagent-roles/:id`
  - `POST /api/preferences/subagent-roles/reset`

---

## 3. Anchor Queue Scheduler / 锚点队列调度器 (`AnchorQueueScheduler`)

Implemented in `core/subagent/anchor-queue-scheduler.ts` with deterministic anchor key resolution in `core/subagent/anchor-resolver.ts`.

### Policies & Anchor Strategies
- **`parallel`** (`strategy: "parallel"`): Runs tasks concurrently up to the parallel concurrency limit without blocking unrelated work.
- **`keyed`** (`git-repo`, `git-worktree`, `directory`, `profile`): Enforces strict FIFO serialization per canonical anchor key (e.g., `git:/path/to/repo`, `worktree:/path`, `dir:/path`, `profile:default`) while allowing different anchors to run in parallel.
- **`singleton`** (`strategy: "singleton"`): Serializes all tasks globally under a single key (e.g., `global:desktop`).

### Safety Guarantees
- **FIFO Slot Reservation**: Promoted waiters reserve their slot atomically to prevent barge-in races.
- **Cancellation & Timeouts**: Supports `AbortSignal` (both queued and active), `waitTimeoutMs`, `runTimeoutMs`, `abortGraceMs` forced release on uncooperative runners, and bounded `dispose({ drainTimeoutMs })`.
- **Live Observability**: `scheduler.getSnapshot()` exposes `{ disposed, totalActive, totalQueued, anchors }` with per-anchor `activeCount`, `queueLength`, `holders`, and `waiters`, surfaced via `GET /api/preferences/subagent-roles/queues`.

---

## 4. Decoupled Execution Backend Contract / 解耦执行后端契约

Defined in `core/subagent/execution-backend.ts` and `core/subagent/builtin-backend.ts`:
- `SubagentExecutionBackend` (`type: "builtin" | "cli"`) decouples role dispatch from the underlying runtime.
- `HanaEngine` registers `BuiltinSubagentExecutionBackend` backed by `SessionCoordinator.executeIsolated()` by default, while `SubagentBackendRegistry` is ready for external headless CLI backends (Milestone #4).

---

## 5. Parent Approval Forwarding & Attenuation / 父会话审批转发与权限衰减

- **Attenuation**: A subagent can never exceed its parent session's permission tier. Dispatching a writable role (e.g., `role: "coding"`) from a `read_only` parent session is rejected with `SUBAGENT_WRITE_DENIED_BY_PARENT_READ_ONLY`.
- **Continuation Safety**: `subagent_reply` reuses the thread's persisted `roleId`, `anchorKey`, `cwd`, and `access` (never silently escalating a thread launched with `role: "coding", access: "read"` back to `write`).
- **Parent Approval Forwarding (`approvalSessionPath`)**: When a writable background subagent runs under a parent session in `ask` mode, `lib/tools/subagent-tool.ts` forwards `approvalSessionPath` and `allowHumanApproval: true` through `SessionCoordinator.executeIsolated()` and `HanaEngine.buildTools()` into `wrapWithSessionPermission`. Tool confirmation cards (`session_confirmation`) bubble directly to the requesting parent session instead of failing with `human_approval_unavailable`.
- **Pluginized Headless CLI Backends**: See [`docs/HEADLESS_CLI_BACKENDS.md`](./HEADLESS_CLI_BACKENDS.md) for registering external headless CLI agents (`agy`, external `pi`, `opencode`, or custom domain CLIs) via Plugin Protocol 1.1 (`app/subagent.backend`).
