# GitHub WorkTracker Plugin (`tracker-github`)

Official Plugin Protocol 1.1 WorkTracker adapter for GitHub repositories (`api.github.com`).

- **Capabilities**: `app/tracker.provide`, `app/network.fetch`
- **Adapter ID**: `github`
- **Binding Config**: `{ owner, repo, apiBaseUrl? }`
- **Credentials**: `{ token }` (GitHub Personal Access Token, stored in OpenKatsura's owner-only credential store)
