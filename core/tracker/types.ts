/**
 * Pluggable WorkTracker Contract (`core/tracker/types.ts`)
 *
 * Unifies local offline task boards, GitHub repositories, Gitea repositories,
 * and third-party trackers under one domain-agnostic Issue / Milestone / Artifact
 * interface. Core ships the built-in `local` adapter; remote adapters (GitHub,
 * Gitea, etc.) register via Plugin Protocol 1.1 (`app/tracker.provide`).
 */

export type WorkTrackerIssueState = "open" | "closed";
export type WorkTrackerMilestoneState = "open" | "closed";

export interface WorkTrackerIssue {
  id: string;
  number: number;
  title: string;
  body: string;
  state: WorkTrackerIssueState;
  labels: string[];
  milestone?: { id: string; number?: number; title: string } | null;
  assignees: string[];
  url?: string;
  createdAt: string;
  updatedAt: string;
  metadata?: Record<string, unknown>;
}

export interface WorkTrackerMilestone {
  id: string;
  number: number;
  title: string;
  description: string;
  state: WorkTrackerMilestoneState;
  openIssues: number;
  closedIssues: number;
  dueOn?: string | null;
  url?: string;
}

export interface WorkTrackerComment {
  id: string;
  author: string;
  body: string;
  createdAt: string;
  updatedAt?: string;
  url?: string;
}

export interface WorkTrackerArtifact {
  id: string;
  name: string;
  mimeType: string;
  path?: string;
  url?: string;
  sizeBytes?: number;
  summary?: string;
  createdAt: string;
}

export interface WorkTrackerArtifactInput {
  name: string;
  mimeType: string;
  /** Local file path or URL or inline UTF-8/base64 content. */
  filePath?: string;
  url?: string;
  contentBase64?: string;
  summary?: string;
}

export type WorkTrackerChangeKind =
  | "issue_created"
  | "issue_updated"
  | "issue_commented"
  | "issue_labeled"
  | "milestone_updated";

export interface WorkTrackerChangeEvent {
  id: string;
  kind: WorkTrackerChangeKind;
  bindingId: string;
  issueId?: string;
  issueNumber?: number;
  commentId?: string;
  labels?: string[];
  timestamp: string;
  issue?: WorkTrackerIssue;
  comment?: WorkTrackerComment;
}

export interface WorkTrackerIssueFilter {
  state?: WorkTrackerIssueState | "all";
  labels?: string[];
  milestone?: string | number;
  search?: string;
  limit?: number;
}

export interface WorkTrackerMilestoneFilter {
  state?: WorkTrackerMilestoneState | "all";
}

export interface WorkTrackerCreateIssueInput {
  title: string;
  body?: string;
  labels?: string[];
  milestone?: string | number;
  assignees?: string[];
  metadata?: Record<string, unknown>;
}

export interface WorkTrackerUpdateIssuePatch {
  title?: string;
  body?: string;
  state?: WorkTrackerIssueState;
  labels?: string[];
  milestone?: string | number | null;
  assignees?: string[];
  metadata?: Record<string, unknown>;
}

export interface WorkTrackerCreateMilestoneInput {
  title: string;
  description?: string;
  dueOn?: string | null;
}

export interface WorkTrackerBinding {
  id: string;
  /** Workspace path or logical project key this binding is attached to. */
  projectKey: string;
  /** Adapter ID (e.g. "local", "github", "gitea"). */
  adapterId: string;
  displayName: string;
  /** Non-secret adapter configuration (owner, repo, baseUrl, etc.). */
  config: Record<string, unknown>;
  /** True when secret credentials are stored in the owner-only credential store. */
  hasCredentials: boolean;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface WorkTrackerCredentials {
  token?: string;
  username?: string;
  [key: string]: string | undefined;
}

export interface WorkTrackerCallContext {
  credentials: WorkTrackerCredentials;
  fetch?: typeof globalThis.fetch;
  signal?: AbortSignal;
}

export interface WorkTrackerWatchResult {
  events: WorkTrackerChangeEvent[];
  nextCursor: string;
}

export interface WorkTrackerAdapter {
  id: string;
  displayName: string;
  kind: "builtin" | "plugin";
  pluginId?: string | null;
  description?: string;
  configSchema?: Record<string, unknown>;

  listIssues(
    binding: WorkTrackerBinding,
    filter?: WorkTrackerIssueFilter,
    ctx?: WorkTrackerCallContext,
  ): Promise<WorkTrackerIssue[]>;

  getIssue(
    binding: WorkTrackerBinding,
    issueId: string,
    ctx?: WorkTrackerCallContext,
  ): Promise<WorkTrackerIssue | null>;

  createIssue(
    binding: WorkTrackerBinding,
    input: WorkTrackerCreateIssueInput,
    ctx?: WorkTrackerCallContext,
  ): Promise<WorkTrackerIssue>;

  updateIssue(
    binding: WorkTrackerBinding,
    issueId: string,
    patch: WorkTrackerUpdateIssuePatch,
    ctx?: WorkTrackerCallContext,
  ): Promise<WorkTrackerIssue>;

  listMilestones(
    binding: WorkTrackerBinding,
    filter?: WorkTrackerMilestoneFilter,
    ctx?: WorkTrackerCallContext,
  ): Promise<WorkTrackerMilestone[]>;

  createMilestone?(
    binding: WorkTrackerBinding,
    input: WorkTrackerCreateMilestoneInput,
    ctx?: WorkTrackerCallContext,
  ): Promise<WorkTrackerMilestone>;

  addLabels(
    binding: WorkTrackerBinding,
    issueId: string,
    labels: string[],
    ctx?: WorkTrackerCallContext,
  ): Promise<WorkTrackerIssue>;

  removeLabels(
    binding: WorkTrackerBinding,
    issueId: string,
    labels: string[],
    ctx?: WorkTrackerCallContext,
  ): Promise<WorkTrackerIssue>;

  listComments(
    binding: WorkTrackerBinding,
    issueId: string,
    ctx?: WorkTrackerCallContext,
  ): Promise<WorkTrackerComment[]>;

  addComment(
    binding: WorkTrackerBinding,
    issueId: string,
    body: string,
    ctx?: WorkTrackerCallContext,
  ): Promise<WorkTrackerComment>;

  attachArtifact(
    binding: WorkTrackerBinding,
    issueId: string,
    artifact: WorkTrackerArtifactInput,
    ctx?: WorkTrackerCallContext,
  ): Promise<WorkTrackerArtifact>;

  watchChanges?(
    binding: WorkTrackerBinding,
    cursor?: string | null,
    ctx?: WorkTrackerCallContext,
  ): Promise<WorkTrackerWatchResult>;
}

export interface WorkTrackerAdapterSummary {
  id: string;
  displayName: string;
  kind: "builtin" | "plugin";
  pluginId: string | null;
  description: string;
  supportsWatch: boolean;
  configSchema?: Record<string, unknown>;
}

export const REQUIRED_ADAPTER_METHODS = Object.freeze([
  "listIssues",
  "getIssue",
  "createIssue",
  "updateIssue",
  "listMilestones",
  "addLabels",
  "removeLabels",
  "listComments",
  "addComment",
  "attachArtifact",
] as const);

export function validateWorkTrackerAdapter(adapter: unknown): { ok: true } | { ok: false; error: string } {
  if (!adapter || typeof adapter !== "object" || Array.isArray(adapter)) {
    return { ok: false, error: "WorkTracker adapter must be an object." };
  }
  const candidate = adapter as Record<string, unknown>;
  const id = typeof candidate.id === "string" ? candidate.id.trim() : "";
  if (!id || !/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(id)) {
    return { ok: false, error: "WorkTracker adapter requires a valid id (alphanumeric, ._-)." };
  }
  for (const method of REQUIRED_ADAPTER_METHODS) {
    if (typeof candidate[method] !== "function") {
      return { ok: false, error: `WorkTracker adapter "${id}" is missing required method "${method}()".` };
    }
  }
  if (candidate.watchChanges !== undefined && typeof candidate.watchChanges !== "function") {
    return { ok: false, error: `WorkTracker adapter "${id}" watchChanges must be a function when provided.` };
  }
  return { ok: true };
}
