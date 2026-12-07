# Gitea WorkTracker Plugin (`tracker-gitea`)

Official Plugin Protocol 1.1 WorkTracker adapter for self-hosted Gitea instances (Gitea REST API v1).

- **Capabilities**: `app/tracker.provide`, `app/network.fetch`
- **Adapter ID**: `gitea`
- **Binding Config**: `{ baseUrl, owner, repo }`
- **Credentials**: `{ token }` (Gitea Personal Access Token, stored in OpenKatsura's owner-only credential store)
- **Self-Hosted Network Allowlist**: By default, `manifest.json` allows only `localhost` and `127.0.0.1` in `network.allowedHosts`. For non-local Gitea deployments, add your Gitea hostname (e.g. `"gitea.example.com"` or `"*.example.com"`) to `network.allowedHosts` in `manifest.json`.
