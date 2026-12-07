import { URLSearchParams } from "node:url";

/**
 * GitHub REST API v3 WorkTracker Adapter (`examples/plugins/tracker-github/adapter.js`)
 *
 * Binding config:
 *   - owner: string (required, e.g. "hsz1273327")
 *   - repo: string (required, e.g. "openkatsura")
 *   - apiBaseUrl?: string (defaults to "https://api.github.com")
 * Credentials (stored in owner-only credentials store):
 *   - token?: string (GitHub PAT / fine-grained token)
 */

function trimTrailingSlash(value) {
  return String(value || "").replace(/\/+$/, "");
}

function resolveRepoConfig(binding) {
  const cfg = binding?.config || {};
  const owner = typeof cfg.owner === "string" ? cfg.owner.trim() : "";
  const repo = typeof cfg.repo === "string" ? cfg.repo.trim() : "";
  if (!owner || !repo) {
    throw new Error('GitHub WorkTracker binding requires config.owner and config.repo.');
  }
  const apiBaseUrl = trimTrailingSlash(cfg.apiBaseUrl || "https://api.github.com");
  return { owner, repo, apiBaseUrl };
}

function mapGithubIssue(raw) {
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
          id: String(raw.milestone.number ?? raw.milestone.id),
          number: Number(raw.milestone.number) || undefined,
          title: String(raw.milestone.title || ""),
        }
      : null,
    assignees: Array.isArray(raw.assignees)
      ? raw.assignees.map((a) => String(a?.login || "")).filter(Boolean)
      : [],
    url: typeof raw.html_url === "string" ? raw.html_url : undefined,
    createdAt: String(raw.created_at || new Date().toISOString()),
    updatedAt: String(raw.updated_at || new Date().toISOString()),
  };
}

function mapGithubMilestone(raw) {
  return {
    id: String(raw.number ?? raw.id),
    number: Number(raw.number) || 0,
    title: String(raw.title || ""),
    description: String(raw.description || ""),
    state: raw.state === "closed" ? "closed" : "open",
    openIssues: Number(raw.open_issues) || 0,
    closedIssues: Number(raw.closed_issues) || 0,
    dueOn: raw.due_on || null,
    url: typeof raw.html_url === "string" ? raw.html_url : undefined,
  };
}

function mapGithubComment(raw) {
  return {
    id: String(raw.id),
    author: String(raw.user?.login || "unknown"),
    body: String(raw.body || ""),
    createdAt: String(raw.created_at || new Date().toISOString()),
    ...(raw.updated_at ? { updatedAt: String(raw.updated_at) } : {}),
    ...(raw.html_url ? { url: String(raw.html_url) } : {}),
  };
}

export function createGithubWorkTrackerAdapter({ fetchImpl } = {}) {
  async function ghRequest(binding, ctx, method, endpoint, body) {
    const fetchFn = ctx?.fetch || fetchImpl || globalThis.fetch;
    if (typeof fetchFn !== "function") {
      throw new Error("fetch is unavailable for GitHub WorkTracker adapter.");
    }
    const { owner, repo, apiBaseUrl } = resolveRepoConfig(binding);
    const url = `${apiBaseUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}${endpoint}`;
    const headers = {
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "OpenKatsura-WorkTracker/0.1",
    };
    const token = ctx?.credentials?.token;
    if (token) {
      headers.Authorization = `Bearer ${token}`;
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
      const msg = data?.message || `GitHub API ${method} ${endpoint} failed (${res.status})`;
      throw new Error(String(msg));
    }
    return data;
  }

  return {
    id: "github",
    displayName: "GitHub Issues & Milestones",
    kind: "plugin",
    description: "GitHub REST API v3 WorkTracker adapter.",
    configSchema: {
      type: "object",
      required: ["owner", "repo"],
      properties: {
        owner: { type: "string", title: "Repository Owner" },
        repo: { type: "string", title: "Repository Name" },
        apiBaseUrl: {
          type: "string",
          title: "GitHub API Base URL",
          default: "https://api.github.com",
        },
      },
    },

    async listIssues(binding, filter = {}, ctx = { credentials: {} }) {
      const params = new URLSearchParams();
      params.set("state", filter.state || "open");
      if (Array.isArray(filter.labels) && filter.labels.length > 0) {
        params.set("labels", filter.labels.join(","));
      }
      if (filter.milestone !== undefined && filter.milestone !== "") {
        params.set("milestone", String(filter.milestone));
      }
      if (typeof filter.limit === "number" && filter.limit > 0) {
        params.set("per_page", String(Math.min(100, filter.limit)));
      }
      const rows = (await ghRequest(binding, ctx, "GET", `/issues?${params.toString()}`)) || [];
      let issues = rows
        .filter((row) => !row.pull_request)
        .map(mapGithubIssue);
      if (typeof filter.search === "string" && filter.search.trim()) {
        const needle = filter.search.trim().toLowerCase();
        issues = issues.filter((i) => `${i.title}\n${i.body}`.toLowerCase().includes(needle));
      }
      return issues;
    },

    async getIssue(binding, issueId, ctx = { credentials: {} }) {
      const raw = await ghRequest(binding, ctx, "GET", `/issues/${encodeURIComponent(String(issueId))}`);
      return raw ? mapGithubIssue(raw) : null;
    },

    async createIssue(binding, input, ctx = { credentials: {} }) {
      const payload = {
        title: input.title,
        ...(input.body !== undefined ? { body: input.body } : {}),
        ...(Array.isArray(input.labels) ? { labels: input.labels } : {}),
        ...(input.milestone !== undefined ? { milestone: Number(input.milestone) || input.milestone } : {}),
        ...(Array.isArray(input.assignees) ? { assignees: input.assignees } : {}),
      };
      const raw = await ghRequest(binding, ctx, "POST", "/issues", payload);
      return mapGithubIssue(raw);
    },

    async updateIssue(binding, issueId, patch, ctx = { credentials: {} }) {
      const payload = {};
      if (patch.title !== undefined) payload.title = patch.title;
      if (patch.body !== undefined) payload.body = patch.body;
      if (patch.state !== undefined) payload.state = patch.state;
      if (Array.isArray(patch.labels)) payload.labels = patch.labels;
      if (patch.milestone !== undefined) {
        payload.milestone = patch.milestone === null ? null : (Number(patch.milestone) || patch.milestone);
      }
      if (Array.isArray(patch.assignees)) payload.assignees = patch.assignees;
      const raw = await ghRequest(binding, ctx, "PATCH", `/issues/${encodeURIComponent(String(issueId))}`, payload);
      return mapGithubIssue(raw);
    },

    async listMilestones(binding, filter = {}, ctx = { credentials: {} }) {
      const params = new URLSearchParams();
      params.set("state", filter.state || "open");
      const rows = (await ghRequest(binding, ctx, "GET", `/milestones?${params.toString()}`)) || [];
      return rows.map(mapGithubMilestone);
    },

    async createMilestone(binding, input, ctx = { credentials: {} }) {
      const payload = {
        title: input.title,
        ...(input.description ? { description: input.description } : {}),
        ...(input.dueOn ? { due_on: input.dueOn } : {}),
      };
      const raw = await ghRequest(binding, ctx, "POST", "/milestones", payload);
      return mapGithubMilestone(raw);
    },

    async addLabels(binding, issueId, labels, ctx = { credentials: {} }) {
      await ghRequest(binding, ctx, "POST", `/issues/${encodeURIComponent(String(issueId))}/labels`, { labels });
      const updated = await this.getIssue(binding, issueId, ctx);
      if (!updated) throw new Error(`GitHub issue not found: ${issueId}`);
      return updated;
    },

    async removeLabels(binding, issueId, labels, ctx = { credentials: {} }) {
      for (const label of labels) {
        await ghRequest(
          binding,
          ctx,
          "DELETE",
          `/issues/${encodeURIComponent(String(issueId))}/labels/${encodeURIComponent(label)}`,
        );
      }
      const updated = await this.getIssue(binding, issueId, ctx);
      if (!updated) throw new Error(`GitHub issue not found: ${issueId}`);
      return updated;
    },

    async listComments(binding, issueId, ctx = { credentials: {} }) {
      const rows = (await ghRequest(
        binding,
        ctx,
        "GET",
        `/issues/${encodeURIComponent(String(issueId))}/comments`,
      )) || [];
      return rows.map(mapGithubComment);
    },

    async addComment(binding, issueId, body, ctx = { credentials: {} }) {
      const raw = await ghRequest(
        binding,
        ctx,
        "POST",
        `/issues/${encodeURIComponent(String(issueId))}/comments`,
        { body },
      );
      return mapGithubComment(raw);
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
      const params = new URLSearchParams({ state: "all", sort: "updated", direction: "asc", per_page: "50" });
      if (since) params.set("since", since);
      const rows = (await ghRequest(binding, ctx, "GET", `/issues?${params.toString()}`)) || [];
      const issues = rows.filter((row) => !row.pull_request).map(mapGithubIssue);
      let nextCursor = since || new Date().toISOString();
      const events = issues
        .filter((issue) => !since || issue.updatedAt > since)
        .map((issue) => {
          if (issue.updatedAt > nextCursor) nextCursor = issue.updatedAt;
          return {
            id: `gh-${binding.id}-${issue.number}-${issue.updatedAt}`,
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
