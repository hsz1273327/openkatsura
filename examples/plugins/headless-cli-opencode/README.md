# OpenCode CLI Backend Plugin (`opencode`)

Registers the external `opencode` headless CLI (`opencode run --format json "{{prompt}}"`) as a Subagent execution backend (`driverId: "opencode"`).

## Setup
1. Install `opencode` and ensure it is available on `PATH` (or configure `command` in plugin settings).
2. Install this plugin into your OpenKatsura plugins directory and grant `app/subagent.backend` + `app/process.spawn`.
3. In **Settings -> Experiments -> Subagent Roles**, switch any role (e.g. `coding`) to `cli` backend `opencode`.
