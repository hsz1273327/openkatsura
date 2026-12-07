import { URLSearchParams } from "node:url";

/**
 * Gitea REST API v1 WorkTracker Adapter (`examples/plugins/tracker-gitea/adapter.js`)
 *
 * Binding config:
 *   - baseUrl: string (required, e.g. "https://gitea.example.com" or "http://127.0.0.1:3000")
 *   - owner: string (required)
 *   - repo: string (required)
 * Credentials (stored in owner-only credentials store):
 *   - token?: string (Gitea Personal Access Token, sent as `Authorization: token <pat>`)
 */

function trimTrailingSlash(value) {
  return String(value || "").replace(/\/+$/, "");
}

function resolveGiteaConfig(binding) {
  const cfg = binding?.config || {};
  const baseUrl = trimTrailingSlash(cfg.baseUrl || "");
  const owner = typeof cfg.owner === "string" ? cfg.owner.trim() : "";
  const repo = typeof cfg.repo === "string" ? cfg.repo.trim() : "";
  if (!baseUrl || !owner || !repo) {
    throw new Error("Gitea WorkTracker binding requires config.baseUrl, config.owner, and config.repo.");
  }
  return { baseUrl, owner, repo };
}

function mapGiteaIssue(raw) {
  return {
    id: String(raw.number ?? raw.id),
    number: Number(raw.number) || 0,
    title: String(raw.title || ""),
    body: String(raw.body || ""),
    state: raw.state === "closed" ? "closed" : "open",
    labels: Array.isArray(raw.labels)
      ? raw.labels.map((l) => (typeof l === "string" ? l : String(l?.name || ""))).filter(Boolean)
      : [],
    milestone: raw.milestone
      ? {
          id: String(raw.milestone.id ?? raw.milestone.number),
          number: Number(raw.milestone.id ?? raw.milestone.number) || undefined,
          title: String(raw.milestone.title || ""),
        }
      : null,
    assignees: Array.isArray(raw.assignees)
      ? raw.assignees.map((a) => String(a?.login || a?.username || "")).filter(Boolean)
      : [],
    url: typeof raw.html_url === "string" ? raw.html_url : undefined,
    createdAt: String(raw.created_at || new Date().toISOString()),
    updatedAt: String(raw.updated_at || new Date().toISOString()),
  };
}

function mapGiteaMilestone(raw) {
  return {
    id: String(raw.id),
    number: Number(raw.id) || 0,
    title: String(raw.title || ""),
    description: String(raw.description || ""),
    state: raw.state === "closed" ? "closed" : "open",
    openIssues: Number(raw.open_issues) || 0,
    closedIssues: Number(raw.closed_issues) || 0,
    dueOn: raw.due_on || null,
  };
}

function mapGiteaComment(raw) {
  return {
    id: String(raw.id),
    author: String(raw.user?.login || raw.user?.username || "unknown"),
    body: String(raw.body || ""),
    createdAt: String(raw.created_at || new Date().toISOString()),
    ...(raw.updated_at ? { updatedAt: String(raw.updated_at) } : {}),
    ...(raw.html_url ? { url: String(raw.html_url) } : {}),
  };
}

export function createGiteaWorkTrackerAdapter({ fetchImpl } = {}) {
  async function giteaRequest(binding, ctx, method, endpoint, body) {
    const fetchFn = ctx?.fetch || fetchImpl || globalThis.fetch;
    if (typeof fetchFn !== "function") {
      throw new Error("fetch is unavailable for Gitea WorkTracker adapter.");
    }
    const { baseUrl, owner, repo } = resolveGiteaConfig(binding);
    const url = `${baseUrl}/api/v1/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}${endpoint}`;
    const headers = {
      Accept: "application/json",
      "User-Agent": "OpenKatsura-WorkTracker/0.1",
    };
    const token = ctx?.credentials?.token;
    if (token) {
      headers.Authorization = `token ${token}`;
    }
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
    }
    const res = await fetchFn(url, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      ...(ctx?.signal ? { signal: ctx.signal } : {}),
    });
    if (res.status === 404 && method === "GET") {
      return null;
    }
    const text = await res.text();
    let data = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = { message: text };
      }
    }
    if (!res.ok) {
      const msg = data?.message || `Gitea API ${method} ${endpoint} failed (${res.status})`;
      throw new Error(String(msg));
    }
    return data;
  }

  async function resolveRepoLabelIds(binding, ctx, labelNames) {
    const repoLabels = (await giteaRequest(binding, ctx, "GET", "/labels")) || [];
    const byName = new Map(repoLabels.map((l) => [String(l.name), Number(l.id)]));
    const ids = [];
    for (const name of labelNames) {
      if (byName.has(name)) {
        ids.push(byName.get(name));
      } else {
        const created = await giteaRequest(binding, ctx, "POST", "/labels", {
          name,
          color: "#6b7280",
        });
        if (created?.id !== undefined) {
          ids.push(Number(created.id));
        }
      }
    }
    return ids;
  }

  return {
    id: "gitea",
    displayName: "Gitea Issues & Milestones",
    kind: "plugin",
    description: "Gitea REST API v1 WorkTracker adapter.",
    configSchema: {
      type: "object",
      required: ["baseUrl", "owner", "repo"],
      properties: {
        baseUrl: { type: "string", title: "Gitea Server Base URL", default: "http://127.0.0.1:3000" },
        owner: { type: "string", title: "Repository Owner" },
        repo: { type: "string", title: "Repository Name" },
      },
    },

    async listIssues(binding, filter = {}, ctx = { credentials: {} }) {
      const params = new URLSearchParams();
      params.set("state", filter.state || "open");
      params.set("type", "issues");
      if (Array.isArray(filter.labels) && filter.labels.length > 0) {
        params.set("labels", filter.labels.join(","));
      }
      if (filter.milestone !== undefined && filter.milestone !== "") {
        params.set("milestones", String(filter.milestone));
      }
      if (typeof filter.search === "string" && filter.search.trim()) {
        params.set("q", filter.search.trim());
      }
      if (typeof filter.limit === "number" && filter.limit > 0) {
        params.set("limit", String(Math.min(100, filter.limit)));
      }
      const rows = (await giteaRequest(binding, ctx, "GET", `/issues?${params.toString()}`)) || [];
      return rows.map(mapGiteaIssue);
    },

    async getIssue(binding, issueId, ctx = { credentials: {} }) {
      const raw = await giteaRequest(binding, ctx, "GET", `/issues/${encodeURIComponent(String(issueId))}`);
      return raw ? mapGiteaIssue(raw) : null;
    },

    async createIssue(binding, input, ctx = { credentials: {} }) {
      const labelIds = Array.isArray(input.labels) && input.labels.length > 0
        ? await resolveRepoLabelIds(binding, ctx, input.labels)
        : undefined;
      const payload = {
        title: input.title,
        ...(input.body !== undefined ? { body: input.body } : {}),
        ...(labelIds ? { labels: labelIds } : {}),
        ...(input.milestone !== undefined ? { milestone: Number(input.milestone) || input.milestone } : {}),
        ...(Array.isArray(input.assignees) ? { assignees: input.assignees } : {}),
      };
      const raw = await giteaRequest(binding, ctx, "POST", "/issues", payload);
      return mapGiteaIssue(raw);
    },

    async updateIssue(binding, issueId, patch, ctx = { credentials: {} }) {
      const payload = {};
      if (patch.title !== undefined) payload.title = patch.title;
      if (patch.body !== undefined) payload.body = patch.body;
      if (patch.state !== undefined) payload.state = patch.state;
      if (patch.milestone !== undefined) {
        payload.milestone = patch.milestone === null ? 0 : (Number(patch.milestone) || patch.milestone);
      }
      if (Array.isArray(patch.assignees)) payload.assignees = patch.assignees;
      const raw = await giteaRequest(binding, ctx, "PATCH", `/issues/${encodeURIComponent(String(issueId))}`, payload);
      if (Array.isArray(patch.labels)) {
        const labelIds = await resolveRepoLabelIds(binding, ctx, patch.labels);
        await giteaRequest(binding, ctx, "PUT", `/issues/${encodeURIComponent(String(issueId))}/labels`, {
          labels: labelIds,
        });
        const refreshed = await this.getIssue(binding, issueId, ctx);
        if (refreshed) return refreshed;
      }
      return mapGiteaIssue(raw);
    },

    async listMilestones(binding, filter = {}, ctx = { credentials: {} }) {
      const params = new URLSearchParams();
      params.set("state", filter.state || "open");
      const rows = (await giteaRequest(binding, ctx, "GET", `/milestones?${params.toString()}`)) || [];
      return rows.map(mapGiteaMilestone);
    },

    async createMilestone(binding, input, ctx = { credentials: {} }) {
      const payload = {
        title: input.title,
        ...(input.description ? { description: input.description } : {}),
        ...(input.dueOn ? { due_on: input.dueOn } : {}),
      };
      const raw = await giteaRequest(binding, ctx, "POST", "/milestones", payload);
      return mapGiteaMilestone(raw);
    },

    async addLabels(binding, issueId, labels, ctx = { credentials: {} }) {
      const labelIds = await resolveRepoLabelIds(binding, ctx, labels);
      await giteaRequest(binding, ctx, "POST", `/issues/${encodeURIComponent(String(issueId))}/labels`, {
        labels: labelIds,
      });
      const updated = await this.getIssue(binding, issueId, ctx);
      if (!updated) throw new Error(`Gitea issue not found: ${issueId}`);
      return updated;
    },

    async removeLabels(binding, issueId, labels, ctx = { credentials: {} }) {
      const repoLabels = (await giteaRequest(binding, ctx, "GET", "/labels")) || [];
      const byName = new Map(repoLabels.map((l) => [String(l.name), Number(l.id)]));
      for (const name of labels) {
        const labelId = byName.get(name);
        if (labelId === undefined) continue;
        await giteaRequest(
          binding,
          ctx,
          "DELETE",
          `/issues/${encodeURIComponent(String(issueId))}/labels/${labelId}`,
        );
      }
      const updated = await this.getIssue(binding, issueId, ctx);
      if (!updated) throw new Error(`Gitea issue not found: ${issueId}`);
      return updated;
    },

    async listComments(binding, issueId, ctx = { credentials: {} }) {
      const rows = (await giteaRequest(
        binding,
        ctx,
        "GET",
        `/issues/${encodeURIComponent(String(issueId))}/comments`,
      )) || [];
      return rows.map(mapGiteaComment);
    },

    async addComment(binding, issueId, body, ctx = { credentials: {} }) {
      const raw = await giteaRequest(
        binding,
        ctx,
        "POST",
        `/issues/${encodeURIComponent(String(issueId))}/comments`,
        { body },
      );
      return mapGiteaComment(raw);
    },

    async attachArtifact(binding, issueId, artifact, ctx = { credentials: {} }) {
      const lines = [
        `### Artifact: \`${artifact.name}\``,
        `- **MIME**: \`${artifact.mimeType || "application/octet-stream"}\``,
        ...(artifact.url ? [`- **URL**: ${artifact.url}`] : []),
        ...(artifact.summary ? [`\n${artifact.summary}`] : []),
      ];
      const comment = await this.addComment(binding, issueId, lines.join("\n"), ctx);
      return {
        id: comment.id,
        name: artifact.name,
        mimeType: artifact.mimeType || "application/octet-stream",
        ...(artifact.url ? { url: artifact.url } : comment.url ? { url: comment.url } : {}),
        ...(artifact.summary ? { summary: artifact.summary } : {}),
        createdAt: comment.createdAt,
      };
    },

    async watchChanges(binding, cursor, ctx = { credentials: {} }) {
      const since = typeof cursor === "string" && cursor.trim() ? cursor.trim() : null;
      const params = new URLSearchParams({ state: "all", type: "issues", limit: "50" });
      if (since) params.set("since", since);
      const rows = (await giteaRequest(binding, ctx, "GET", `/issues?${params.toString()}`)) || [];
      const issues = rows.map(mapGiteaIssue);
      let nextCursor = since || new Date().toISOString();
      const events = issues
        .filter((issue) => !since || issue.updatedAt > since)
        .map((issue) => {
          if (issue.updatedAt > nextCursor) nextCursor = issue.updatedAt;
          return {
            id: `gitea-${binding.id}-${issue.number}-${issue.updatedAt}`,
            kind: "issue_updated",
            bindingId: binding.id,
            issueId: issue.id,
            issueNumber: issue.number,
            labels: [...issue.labels],
            timestamp: issue.updatedAt,
            issue,
          };
        });
      return { events, nextCursor };
    },
  };
}
