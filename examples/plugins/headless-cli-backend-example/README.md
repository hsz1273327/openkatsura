# Headless CLI Backend Plugin Example

This is a minimal, runnable **Plugin Protocol 1.1** template showing how to expose any external headless CLI tool (coding agent or domain CLI such as `kicad-cli`, `blender`, or `ffmpeg`) as a Subagent execution backend in OpenKatsura.

## How It Works

1. `manifest.json` declares `manifestVersion: "1.1"` and requests:
   - `app/subagent.backend` (required to register/unregister Subagent backends)
   - `app/process.spawn` (required to spawn external CLI processes)
2. `index.js` calls `ctx.bus.request("subagent:register-backend", { driver, replace: true })` in `onload(ctx)`.
3. OpenKatsura's core wraps `driver` in `CliSubagentBackend` automatically:
   - Spawns with `shell: false` and strict argv placeholder expansion (`{{prompt}}`, `{{cwd}}`, `{{roleId}}`, `{{anchorKey}}`, `{{taskId}}`).
   - Filters environment variables to a safe baseline + `driver.envAllowlist`.
   - Streams `text`, `last-message`, or `jsonl` output into `SubagentProgressEvent`s.
   - Enforces timeouts and `AbortSignal` cancellation with process-group teardown (`SIGTERM` -> `SIGKILL`).
   - Automatically unregisters the backend when the plugin is unloaded or disabled.

## Adapting for Your Own CLI

Copy this directory into your OpenKatsura plugins folder, rename `id` in `manifest.json`, update `DRIVER_ID`, `command`, `argsTemplate`, `outputParser`, and `envAllowlist` in `index.js`, grant `app/subagent.backend` in **Settings -> Plugins**, and bind any Subagent Role (e.g. `coding`) to your new driver in **Settings -> Experiments -> Subagent Roles**.
