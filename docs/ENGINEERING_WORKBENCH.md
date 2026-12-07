# Engineering Workbench & WorkTracker Guide / 工程工作台与工单跟踪指南

OpenKatsura's **Engineering Workbench** connects domain-agnostic issue trackers (local offline boards, GitHub, Gitea, or third-party trackers) to the Milestone #3 `SubagentRoleRegistry` + `AnchorQueueScheduler` and Milestone #4 `SubagentBackendRegistry`, with optional per-task Git worktree isolation (`worktree:<path>`).

OpenKatsura 的**工程工作台**将领域无关的工单系统（本地离线任务板、GitHub、Gitea 或第三方工单插件）与子代理角色注册表、锚点并发调度器和执行后端打通，并支持按任务自动隔离 Git worktree（`worktree:<path>`）。

---

## 1. Pluggable WorkTracker Architecture / 插件化 WorkTracker 架构

OpenKatsura separates the core tracker contract from remote tracker integrations:

| Component | Location | Responsibility |
| --- | --- | --- |
| Core Contract & Registry | `core/tracker/{types,registry,bus-handlers}.ts` | `WorkTrackerAdapter`, `WorkTrackerBinding`, owner-only `credentials.json` (`0600`), atomic `bindings.json`, and EventBus `tracker:register-adapter` / `unregister-adapter` / `list-adapters` |
| Built-in `local` Adapter | `core/tracker/local-adapter.ts` | Offline JSON task board with issues, milestones, comments, labels, and local artifacts (zero external dependencies) |
| Official GitHub Plugin | `examples/plugins/tracker-github/` | Plugin Protocol 1.1 plugin (`app/tracker.provide` + `app/network.fetch`) talking to GitHub REST API v3 |
| Official Gitea Plugin | `examples/plugins/tracker-gitea/` | Plugin Protocol 1.1 plugin (`app/tracker.provide` + `app/network.fetch`) talking to self-hosted Gitea `/api/v1` |
| Event-Driven Dispatcher | `core/tracker/dispatcher.ts` | Polling, webhook ingestion, label transitions, retry/backoff, and summary + artifact write-back |
| Git Worktree Service | `core/git/worktree-service.ts` | Safe `execFile("git", ..., { shell: false })` inspection, worktree create/remove, diff, and PR/CI status |
| Desktop Settings UI | `desktop/src/react/settings/tabs/EngineeringWorkbenchSection.tsx` | Manage bindings, inspect milestones/issues, trigger/pause dispatcher, and preview worktrees & diffs |

### Security & Credential Isolation / 安全与凭据隔离

- Binding metadata is stored in `~/.katsura/work-trackers/bindings.json` (atomic temp-file + rename).
- Personal access tokens and webhook secrets are **never** written into `bindings.json` or returned by REST GET endpoints. They are stored separately in `~/.katsura/work-trackers/credentials.json` with owner-only file permissions (`0600` via `writeSecretFileSync`), and REST responses expose only `hasCredentials: boolean`.
- Remote tracker plugins must declare `app/tracker.provide` and `app/network.fetch` with explicit `network.allowedHosts` and `network.methods` in `manifest.json`.

### Minimal Plugin Protocol 1.1 Tracker Manifest / 最小插件清单示例

```json
{
  "manifestVersion": "1.1",
  "id": "example.tracker-custom",
  "name": "Custom WorkTracker",
  "version": "1.0.0",
  "entry": "index.js",
  "execution": "in-process",
  "activation": { "mode": "on-startup" },
  "capabilities": [
    "app/tracker.provide",
    "app/network.fetch"
  ],
  "network": {
    "allowedHosts": ["tracker.example.com"],
    "methods": ["GET", "POST", "PATCH", "PUT", "DELETE"]
  }
}
```

Validate any tracker plugin manifest before loading:

```bash
npm run validate:plugin-manifest -- examples/plugins/tracker-github/manifest.json
npm run validate:plugin-manifest -- examples/plugins/tracker-gitea/manifest.json
```

---

## 2. Event-Driven Label & Milestone Workflow / 事件驱动标签与里程碑工作流

`WorkTrackerDispatcher` watches bound trackers via polling (`POST /api/work-trackers/dispatcher/poll`) or webhook events (`POST /api/work-trackers/dispatcher/webhook`) and also supports one-click manual dispatch (`POST /api/work-trackers/dispatcher/dispatch`).

### Label State Machine / 标签状态机

```text
agent:ready (+ optional role:<id>)
        │
        ▼  dispatcher picks up open issue
agent:in-progress
        │
        ├── success ──▶ agent:needs-review  (+ summary comment & preview artifacts)
        │
        └── failure ──▶ agent:failed        (+ error diagnostics comment after retries)
```

- **Role routing**: Add a `role:<roleId>` label (for example `role:coding`, `role:research`, or a custom engineering role such as `role:pcb-designer`). When omitted, the dispatcher falls back to the default `coding` role.
- **Human reply continuation**: When a human posts a new comment on an issue labeled `agent:needs-review` (filtered against configured `botAuthors`), `handleEvent({ kind: "issue_commented", ... })` automatically re-dispatches the issue for a follow-up iteration.
- **Safety guards**: Closed issues are skipped unless explicitly reopened; concurrent polls are guarded against reentrancy; comment write-back failures never strand `agent:in-progress` labels.

---

## 3. Git Repository Binding & Worktree Isolation / Git 仓库绑定与 Worktree 隔离

When a binding's `projectKey` points to a local Git repository and `config.worktreeIsolation` is enabled:

1. Before running a dispatched issue, `HanaEngine` calls `GitWorktreeService.createWorktree({ repoPath, taskId })`, creating an isolated checkout under `~/.katsura/worktrees/<repoHash>/<taskId>` on branch `katsura/<taskId>`.
2. The dispatcher executes the subagent inside that worktree directory and overrides the `AnchorQueueScheduler` key to `worktree:<canonical-path>`.
3. Multiple issues targeting the **same repository** can now run concurrently in separate worktrees without index lock contention or working-tree clobbering, while tasks sharing the same worktree still serialize strictly.
4. Set `config.cleanupWorktreeOnComplete: true` if you want clean worktrees removed automatically once the run finishes. In the UI, removing a worktree defaults to `force: false` so uncommitted work is protected.

---

## 4. Non-Coding Engineering Role Packs / 非编程工程领域角色包示例

Because `WorkTracker` is domain-agnostic (issues, milestones, comments, and preview artifacts), you can pair it with custom `SubagentRoleProfile` entries (`Settings → Agents → Subagent Roles`) and headless CLI or built-in backends for hardware, 3D, and video engineering workflows:

### 4.1 KiCad PCB Design & DRC Pack (`role:pcb-engineer`)
- **Labels**: `agent:ready`, `role:pcb-engineer`
- **Typical workflow**: Run `kicad-cli sch erc` / `kicad-cli pcb drc --format json`, export Gerber/BoM bundles, and render top/bottom SVG or PNG board previews (`kicad-cli pcb export svg`).
- **Write-back**: Dispatcher posts DRC violation counts and attaches rendered PCB preview artifacts to the GitHub/Gitea/local issue, transitioning it to `agent:needs-review`.

### 4.2 Blender / OpenSCAD 3D Modeling Pack (`role:cad-3d`)
- **Labels**: `agent:ready`, `role:cad-3d`
- **Typical workflow**: Modify parametric `.scad` or Blender Python scripts inside an isolated Git worktree, run headless render (`openscad -o preview.png model.scad` or `blender -b scene.blend -f 1`), and validate manifold geometry / bounding dimensions.
- **Write-back**: Attach rendered orthographic/perspective PNGs and dimension checks directly to the originating issue for human visual sign-off.

### 4.3 FFmpeg / Kdenlive Video Production Pack (`role:video-editor`)
- **Labels**: `agent:ready`, `role:video-editor`
- **Typical workflow**: Process timeline/edit scripts, normalize audio loudness (`ffmpeg -af loudnorm`), generate contact sheets / keyframe grids (`ffmpeg -vf fps=1/10,tile=4x4`), and verify codec/bitrate constraints via `ffprobe`.
- **Write-back**: Post `ffprobe` QC summary and attach the contact-sheet PNG to the issue so reviewers can inspect cuts before final export.

---

## 5. REST API Reference / REST 接口速查

| Method & Path | Scope | Description |
| --- | --- | --- |
| `GET /api/work-trackers/adapters` | `settings.read` | List built-in (`local`) and plugin-registered tracker adapters |
| `GET /api/work-trackers/bindings` | `settings.read` | List project tracker bindings (credentials redacted to `hasCredentials`) |
| `POST /api/work-trackers/bindings` | `settings.write` | Create a binding and persist optional credentials securely |
| `PATCH /api/work-trackers/bindings/:id` | `settings.write` | Update binding display name, config, or credentials |
| `DELETE /api/work-trackers/bindings/:id` | `settings.write` | Delete binding and purge its credentials |
| `GET /api/work-trackers/bindings/:id/issues` | `settings.read` | List issues on the bound tracker |
| `POST /api/work-trackers/bindings/:id/issues` | `settings.write` | Create an issue on the bound tracker |
| `GET /api/work-trackers/bindings/:id/milestones` | `settings.read` | List milestones on the bound tracker |
| `GET /api/work-trackers/dispatcher/{status,runs}` | `settings.read` | Inspect dispatcher pause state, active counts, and run history |
| `POST /api/work-trackers/dispatcher/{poll,dispatch,pause,resume,webhook}` | `settings.write` | Poll trackers, dispatch an issue, pause/resume, or ingest webhooks |
| `GET /api/git/{inspect,diff,worktrees,pr-status}` | `settings.read` | Inspect repo status, working-tree diff, worktrees, and linked PR/CI checks |
| `POST /api/git/worktrees` | `settings.write` | Create an isolated Git worktree |
| `DELETE /api/git/worktrees` | `settings.write` | Safely remove an isolated Git worktree |
