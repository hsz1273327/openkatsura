# External Pi CLI Backend Plugin (`pi-cli`)

Registers a standalone external `pi` CLI binary (`pi --print --mode json "{{prompt}}"`) as a Subagent execution backend (`driverId: "pi-cli"`).

> Note: OpenKatsura's default `builtin` Subagent backend already uses the server's bundled Pi SDK directly with zero external process overhead. Use this plugin only if you want to delegate a role to an externally installed `pi` CLI binary with its own environment or extensions.
