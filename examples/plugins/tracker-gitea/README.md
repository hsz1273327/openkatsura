# Gitea WorkTracker Plugin (`tracker-gitea`)

Official Plugin Protocol 1.1 WorkTracker adapter for self-hosted Gitea instances (Gitea REST API v1).

- **Capabilities**: `app/tracker.provide`, `app/network.fetch`
- **Adapter ID**: `gitea`
- **Binding Config**: `{ baseUrl, owner, repo }`
- **Credentials**: `{ token }` (Gitea Personal Access Token, stored in OpenKatsura's owner-only credential store)
