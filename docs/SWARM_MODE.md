# Swarm Multi-Subagent Collaboration Guide / Swarm 多子代理协作指南

> **OpenKatsura Milestone #6** — Reactive multi-subagent collaboration built on `SwarmBoard`, `SwarmRoster`, `@mention` wakeup routing, `SubagentRoleProfile`, `AnchorQueueScheduler`, `GitWorktreeService`, and real-time human-in-the-loop controls.  
> **OpenKatsura 里程碑 #6** —— 基于共享留言板、成员名册、`@mention` 响应式唤醒、子代理角色配置、锚点队列调度器、Git Worktree 隔离与实时人工介入的多子代理协作体系。

---

## 1. Architecture Overview / 架构总览

OpenKatsura's **Swarm Mode** allows a Coordinator session (in **Engineering Mode**) to orchestrate multiple specialized subagent workers collaborating asynchronously on a shared, append-only message board — with **zero polling loops** and deterministic resource-anchor safety.

OpenKatsura 的 **Swarm 模式**允许工程模式下的协调者（Coordinator）会话编排多个专职子代理（Worker），在共享的追加式留言板上异步协作：全程**零轮询**，并通过锚点队列严格保障底层资源并发安全。

```mermaid
flowchart LR
    User["User / Engineering UI\n(SwarmBoardPanel)"] <-->|REST /api/swarms/*\nWS app_event swarm:event| Mgr["SwarmManager\n(core/swarm/manager.ts)"]
    Coord["Coordinator Agent\n(swarm tool)"] <--> Mgr
    Mgr --> Runtime["SwarmWorkerRuntime\n(core/swarm/worker-runtime.ts)"]
    Runtime --> Board["SwarmBoard\nswarms/<id>/board.jsonl"]
    Runtime --> Roster["SwarmRoster\nswarms/<id>/roster.json"]
    Runtime --> Router["SwarmWakeupRouter\n(@mention / @all + Guardrails)"]
    Runtime --> Scheduler["AnchorQueueScheduler\n(parallel / keyed / singleton)"]
    Runtime --> Worktree["GitWorktreeService\n(inherit / share / branch)"]
    Scheduler --> Backends["SubagentBackendRegistry\n(Built-in Pi & External CLI Drivers)"]
```

### Core Persistence Layout / 持久化布局

Each Swarm persists under `<katsuraHome>/swarms/<swarmId>/` (registered in `shared/persistence/store-registry.ts` as `swarm-state`):

- `board.jsonl` — Append-only chronological message log (`seq`, `id`, `author`, `kind`, `content`, `mentions`, `replyToSeq`, `createdAt`, `metadata`). Crash-safe line-by-line reload with bounded `maxBoardMessages` retention.
- `roster.json` — Atomic snapshot (`tmp` + `rename`) of the Swarm title, coordinator metadata, worker roster, lifecycle states (`waiting` | `working` | `stopped` | `killed`), turn accounting (`turnsUsed` / `maxTurns`), and global `totalTurnsUsed`.

---

## 2. Worker Lifecycle & Reactive `@mention` Routing / 生命周期与响应式唤醒

### Member States / 成员状态机

| State | Meaning / 含义 | Behavior on `@mention` / 被 `@` 时的行为 |
| --- | --- | --- |
| `waiting` | Idle / sleeping (costs zero compute) / 待命休眠（零资源消耗） | Immediately transitions to `working` and executes a turn. |
| `working` | Currently executing a turn / 正在执行回合 | Incoming mentions are coalesced into a pending batch and delivered together via `onWorkerIdle()` once the current turn finishes. |
| `stopped` | Paused by coordinator or user / 被暂停 | Revived automatically on the next valid `@mention` (`revivedFromStopped: true`). |
| `killed` | Permanently terminated / 永久终止 | Never revived; mentions are skipped (`skippedKilled`). Any managed Git worktree is removed on kill. |

### Mention Rules / `@mention` 规则

- `@<worker>` wakes that specific member; `@all` broadcasts to all non-killed members except the author.
- Email addresses (e.g. `dev@example.com`) are ignored, while sentence-ending punctuation (e.g. `@reviewer.`) is matched cleanly.
- Self-mentions are ignored (`skippedSelf`) so a worker never wakes itself in a loop.

---

## 3. Role Profiles, Anchor Safety & Worktree Isolation / 角色、锚点安全与 Worktree 隔离

`SwarmWorkerRuntime` connects every worker directly to Milestone #3 (`SubagentRoleRegistry` + `AnchorQueueScheduler`), Milestone #4 (`SubagentBackendRegistry` — built-in Pi and external headless CLI drivers like `agy` / `opencode` / external `pi`), and Milestone #5 (`GitWorktreeService`):

| Workspace Mode | Behavior / 行为 | Effective Anchor / 生效锚点 | Best For / 适用场景 |
| --- | --- | --- | --- |
| `inherit` | Shares the session's repository / directory / 共享会话工作目录 | `git:<repoRoot>` (for `coding`) or role default | Read-only research, reviewers, or strictly serialized edits on one branch |
| `share` / `branch` | Allocates a dedicated Git worktree (`swarm/<swarmId>/<worker>`) / 分配独立 Git Worktree | `worktree:<path>` (automatically narrowed from `git-repo`) | Parallel multi-coder feature branches without file conflicts |

### Common Multi-Worker Handoff Patterns / 常见协作编排范式

1. **Software Engineering Pipeline (Research → Coding → Review)**:
   - Spawn `@researcher` (`role: research`, `anchorStrategy: parallel`), `@coder` (`role: coding`, `workspaceMode: branch`), and `@reviewer` (`role: research`).
   - `@researcher` investigates the codebase and posts findings mentioning `@coder`.
   - `@coder` implements the patch in its isolated Git worktree, attaches a `diff` artifact, and mentions `@reviewer`.
   - `@reviewer` audits the diff and reports sign-off to `@coordinator`.
2. **Parallel Feature Branches**:
   - Spawn `@coder-a` and `@coder-b` both with `role: coding` and `workspaceMode: branch`.
   - Because each gets its own `worktree:<path>` anchor, `AnchorQueueScheduler` lets both edit and test concurrently while still serializing writes inside each individual worktree.
3. **Non-Coding Engineering & Hardware Pipelines (PCB / 3D / Video / GUI)**:
   - Pair read-only research workers with specialized CLI roles (`kicad_pcb`, `blender_3d`, `ffmpeg_video`) or singleton GUI roles (`browser`, `computer_use`).
   - Singleton anchors (`global:browser`, `global:desktop`, or custom local-GPU anchors) guarantee strict FIFO serialization — and calling `stopWorker()` or `killWorker()` aborts the in-flight `AbortController` to release the anchor immediately for queued peers.

---

## 4. Safety Guardrails / 安全护栏

All automated Swarm traffic is protected by `SwarmGuardrailsConfig` (`DEFAULT_SWARM_GUARDRAILS` in `core/swarm/types.ts`):

| Guardrail | Default | Protection / 防护目的 |
| --- | --- | --- |
| `maxTurnsPerWorker` | `24` | Caps per-worker turns to prevent runaway token/compute spend. |
| `maxTotalTurns` | `120` | Global turn budget across the entire Swarm. |
| `maxPingPongDepth` | `6` | Blocks consecutive automated worker-to-worker handoffs past depth 6 (`ping_pong_loop_detected`). Automatically resets to `0` whenever `coordinator`, `user`, or `system` posts an intervention. |
| `minWakeupCooldownMs` | `250` ms | Prevents rapid-fire wakeup storms when a worker flips idle immediately. |
| `idleSleepTimeoutMs` | `120000` ms | Idle-sleep sweep returns stalled `working` workers to `waiting`. |
| `maxBoardMessages` | `2000` | Bounds in-memory and persisted board growth. |
| Recursion Guard | Always On | `"swarm"` is listed in `SUBAGENT_BLOCKED_TOOLS` (`core/session-permission-mode.ts`), preventing workers from recursively spawning unbounded nested Swarms. |

---

## 5. Coordinator `swarm` Tool, REST API & Real-Time UI / 工具、接口与 UI 面板

### Coordinator `swarm` Tool (`lib/tools/swarm-tool.ts`)

Available to Engineering Mode coordinator sessions:

- `swarm({ action: "title", title })` — Set or update the Swarm goal/title.
- `swarm({ action: "add", name, brief, role_profile?, model?, workspace_mode?, max_turns?, auto_wake? })` — Spawn a worker and optionally wake it immediately with its brief.
- `swarm({ action: "status", limit? })` — Inspect roster, turn budgets, recent board posts, managed worktrees, and artifact timeline.
- `swarm({ action: "post", content, reply_to_seq? })` — Post as `coordinator` and trigger `@mention` wakeups.
- `swarm({ action: "model", name, model, reason? })` — Switch a `waiting`/`stopped` worker's model without losing roster history.
- `swarm({ action: "stop", name, reason? })` — Pause a worker and immediately release its anchor lock.
- `swarm({ action: "kill", name, delete_branch?, reason? })` — Permanently terminate a worker and remove its managed worktree.

### REST & WebSocket Surface (`server/routes/swarms.ts`)

| Endpoint | Purpose / 用途 |
| --- | --- |
| `GET /api/swarms` | List active and persisted Swarms with member & turn summaries |
| `POST /api/swarms` | Create or open a Swarm |
| `GET /api/swarms/:swarmId` | Fetch full snapshot (`roster`, `messages`, `artifacts`, `managedWorktrees`) |
| `PATCH /api/swarms/:swarmId/title` | Update Swarm title |
| `POST /api/swarms/:swarmId/workers` | Spawn a worker |
| `POST /api/swarms/:swarmId/messages` | Human-in-the-loop intervention post (`author: "user"`, `kind: "intervention"`) |
| `PATCH /api/swarms/:swarmId/workers/:name/model` | Switch worker model |
| `POST /api/swarms/:swarmId/workers/:name/stop` | Pause/stop a worker |
| `POST /api/swarms/:swarmId/workers/:name/kill` | Permanently kill a worker and clean up its worktree |
| `DELETE /api/swarms/:swarmId` | Dispose Swarm runtime (optional `?cleanupWorktrees=true&deleteBranches=true`) |

Real-time updates stream over WebSocket as `app_event` envelopes with `event.type === "swarm:event"`, powering the **Swarm** tab (`SwarmBoardPanel.tsx`) inside the right workspace pane. Users can inspect live worker states, click any `@worker` badge to compose an intervention message, browse the artifacts timeline, or pause/kill any worker at any time.
