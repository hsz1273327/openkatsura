# Antigravity CLI Backend Plugin (`agy`)

Registers the external `agy` headless CLI (`agy --print --output-format stream-json "{{prompt}}"`) as a Subagent execution backend (`driverId: "agy"`).

## Setup
1. Install `agy` and ensure it is available on `PATH` (or set `command` in plugin settings).
2. Install this plugin into your OpenKatsura plugins directory and grant `app/subagent.backend` + `app/process.spawn`.
3. In **Settings -> Experiments -> Subagent Roles**, switch any role (e.g. `coding`) to `cli` backend `agy`.
