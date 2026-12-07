/**
 * Built-in Local WorkTracker Adapter (`core/tracker/local-adapter.ts`)
 *
 * Offline-first JSON task board stored under `<hanakoHome>/work-trackers/local/`.
 * Supports full Issue/Milestone/Label/Comment/Artifact lifecycle and cursor-based
 * `watchChanges` so local engineering projects work identically to GitHub/Gitea.
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { atomicWriteSync } from "../../shared/safe-fs.ts";
import type {
  WorkTrackerAdapter,
  WorkTrackerArtifact,
  WorkTrackerArtifactInput,
  WorkTrackerBinding,
  WorkTrackerChangeEvent,
  WorkTrackerComment,
  WorkTrackerCreateIssueInput,
  WorkTrackerCreateMilestoneInput,
  WorkTrackerIssue,
  WorkTrackerIssueFilter,
  WorkTrackerMilestone,
  WorkTrackerMilestoneFilter,
  WorkTrackerUpdateIssuePatch,
  WorkTrackerWatchResult,
} from "./types.ts";

interface LocalBoardDocument {
  version: 1;
  nextIssueNumber: number;
  nextMilestoneNumber: number;
  issues: WorkTrackerIssue[];
  milestones: WorkTrackerMilestone[];
  comments: Record<string, WorkTrackerComment[]>;
  artifacts: Record<string, WorkTrackerArtifact[]>;
  events: WorkTrackerChangeEvent[];
}

function emptyBoard(): LocalBoardDocument {
  return {
    version: 1,
    nextIssueNumber: 1,
    nextMilestoneNumber: 1,
    issues: [],
    milestones: [],
    comments: {},
    artifacts: {},
    events: [],
  };
}

function safeBindingFilename(bindingId: string): string {
  const cleaned = String(bindingId || "").replace(/[^a-zA-Z0-9._-]/g, "_");
  if (!cleaned || cleaned === "." || cleaned === "..") {
    throw new Error(`Invalid bindingId: "${bindingId}"`);
  }
  return cleaned;
}

function sanitizeArtifactName(name: string): string {
  const base = path.basename(String(name || "artifact.bin")).replace(/[^a-zA-Z0-9._-]/g, "_");
  return base || "artifact.bin";
}

function normalizeStringList(items: unknown): string[] {
  if (!Array.isArray(items)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

export function createLocalWorkTrackerAdapter(opts: { baseDir: string }): WorkTrackerAdapter {
  const localDir = path.join(opts.baseDir, "local");

  const boardPathFor = (binding: WorkTrackerBinding): string =>
    path.join(localDir, `${safeBindingFilename(binding.id)}.json`);

  const artifactsDirFor = (binding: WorkTrackerBinding): string =>
    path.join(localDir, `${safeBindingFilename(binding.id)}-artifacts`);

  const readBoard = (binding: WorkTrackerBinding): LocalBoardDocument => {
    const filePath = boardPathFor(binding);
    if (!fs.existsSync(filePath)) return emptyBoard();
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, "utf-8")) as Partial<LocalBoardDocument>;
      return {
        version: 1,
        nextIssueNumber: Number(parsed.nextIssueNumber) || 1,
        nextMilestoneNumber: Number(parsed.nextMilestoneNumber) || 1,
        issues: Array.isArray(parsed.issues) ? parsed.issues : [],
        milestones: Array.isArray(parsed.milestones) ? parsed.milestones : [],
        comments: parsed.comments && typeof parsed.comments === "object" ? parsed.comments : {},
        artifacts: parsed.artifacts && typeof parsed.artifacts === "object" ? parsed.artifacts : {},
        events: Array.isArray(parsed.events) ? parsed.events : [],
      };
    } catch {
      return emptyBoard();
    }
  };

  const writeBoard = (binding: WorkTrackerBinding, board: LocalBoardDocument): void => {
    // Recompute milestone issue counters before persisting
    for (const ms of board.milestones) {
      ms.openIssues = board.issues.filter((i) => i.milestone?.id === ms.id && i.state === "open").length;
      ms.closedIssues = board.issues.filter((i) => i.milestone?.id === ms.id && i.state === "closed").length;
    }
    // Keep bounded event log
    if (board.events.length > 500) {
      board.events.splice(0, board.events.length - 500);
    }
    fs.mkdirSync(localDir, { recursive: true });
    atomicWriteSync(boardPathFor(binding), JSON.stringify(board, null, 2) + "\n");
  };

  const findIssue = (board: LocalBoardDocument, issueId: string): WorkTrackerIssue | undefined => {
    const key = String(issueId || "").trim();
    return board.issues.find((i) => i.id === key || String(i.number) === key);
  };

  const resolveMilestone = (
    board: LocalBoardDocument,
    ref: string | number | null | undefined,
  ): { id: string; number: number; title: string } | null => {
    if (ref === null || ref === undefined || ref === "") return null;
    const key = String(ref).trim();
    const match = board.milestones.find(
      (m) => m.id === key || String(m.number) === key || m.title === key,
    );
    return match ? { id: match.id, number: match.number, title: match.title } : null;
  };

  const pushEvent = (
    board: LocalBoardDocument,
    event: Omit<WorkTrackerChangeEvent, "id" | "timestamp">,
  ): void => {
    board.events.push({
      id: `evt_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`,
      timestamp: new Date().toISOString(),
      ...event,
    });
  };

  return {
    id: "local",
    displayName: "Local Task Board",
    kind: "builtin",
    pluginId: null,
    description: "Built-in offline JSON task board stored locally per project binding.",
    configSchema: {
      type: "object",
      properties: {
        description: { type: "string", title: "Board Description" },
      },
    },

    async listIssues(binding: WorkTrackerBinding, filter: WorkTrackerIssueFilter = {}): Promise<WorkTrackerIssue[]> {
      const board = readBoard(binding);
      const stateFilter = filter.state || "open";
      const requiredLabels = normalizeStringList(filter.labels);
      const search = typeof filter.search === "string" ? filter.search.trim().toLowerCase() : "";
      const milestoneRef = filter.milestone !== undefined && filter.milestone !== "" ? String(filter.milestone) : null;

      let result = board.issues.filter((issue) => {
        if (stateFilter !== "all" && issue.state !== stateFilter) return false;
        if (requiredLabels.length > 0 && !requiredLabels.every((l) => issue.labels.includes(l))) {
          return false;
        }
        if (milestoneRef) {
          const ms = issue.milestone;
          if (!ms || (ms.id !== milestoneRef && String(ms.number ?? "") !== milestoneRef && ms.title !== milestoneRef)) {
            return false;
          }
        }
        if (search) {
          const haystack = `${issue.title}\n${issue.body}`.toLowerCase();
          if (!haystack.includes(search)) return false;
        }
        return true;
      });

      if (typeof filter.limit === "number" && filter.limit > 0) {
        result = result.slice(0, filter.limit);
      }
      return result.map((i) => structuredClone(i));
    },

    async getIssue(binding: WorkTrackerBinding, issueId: string): Promise<WorkTrackerIssue | null> {
      const board = readBoard(binding);
      const found = findIssue(board, issueId);
      return found ? structuredClone(found) : null;
    },

    async createIssue(
      binding: WorkTrackerBinding,
      input: WorkTrackerCreateIssueInput,
    ): Promise<WorkTrackerIssue> {
      const title = typeof input?.title === "string" ? input.title.trim() : "";
      if (!title) throw new Error("Issue title is required.");
      const board = readBoard(binding);
      const number = board.nextIssueNumber++;
      const now = new Date().toISOString();
      const issue: WorkTrackerIssue = {
        id: `local-${number}`,
        number,
        title,
        body: typeof input.body === "string" ? input.body : "",
        state: "open",
        labels: normalizeStringList(input.labels),
        milestone: resolveMilestone(board, input.milestone),
        assignees: normalizeStringList(input.assignees),
        createdAt: now,
        updatedAt: now,
        ...(input.metadata ? { metadata: structuredClone(input.metadata) } : {}),
      };
      board.issues.push(issue);
      pushEvent(board, {
        kind: "issue_created",
        bindingId: binding.id,
        issueId: issue.id,
        issueNumber: issue.number,
        labels: [...issue.labels],
        issue: structuredClone(issue),
      });
      writeBoard(binding, board);
      return structuredClone(issue);
    },

    async updateIssue(
      binding: WorkTrackerBinding,
      issueId: string,
      patch: WorkTrackerUpdateIssuePatch,
    ): Promise<WorkTrackerIssue> {
      const board = readBoard(binding);
      const issue = findIssue(board, issueId);
      if (!issue) throw new Error(`Local issue not found: ${issueId}`);
      if (typeof patch.title === "string" && patch.title.trim()) {
        issue.title = patch.title.trim();
      }
      if (typeof patch.body === "string") {
        issue.body = patch.body;
      }
      if (patch.state === "open" || patch.state === "closed") {
        issue.state = patch.state;
      }
      if (Array.isArray(patch.labels)) {
        issue.labels = normalizeStringList(patch.labels);
      }
      if (patch.milestone !== undefined) {
        issue.milestone = resolveMilestone(board, patch.milestone);
      }
      if (Array.isArray(patch.assignees)) {
        issue.assignees = normalizeStringList(patch.assignees);
      }
      if (patch.metadata && typeof patch.metadata === "object") {
        issue.metadata = { ...(issue.metadata || {}), ...structuredClone(patch.metadata) };
      }
      issue.updatedAt = new Date().toISOString();
      pushEvent(board, {
        kind: "issue_updated",
        bindingId: binding.id,
        issueId: issue.id,
        issueNumber: issue.number,
        labels: [...issue.labels],
        issue: structuredClone(issue),
      });
      writeBoard(binding, board);
      return structuredClone(issue);
    },

    async listMilestones(
      binding: WorkTrackerBinding,
      filter: WorkTrackerMilestoneFilter = {},
    ): Promise<WorkTrackerMilestone[]> {
      const board = readBoard(binding);
      const stateFilter = filter.state || "open";
      return board.milestones
        .filter((m) => stateFilter === "all" || m.state === stateFilter)
        .map((m) => structuredClone(m));
    },

    async createMilestone(
      binding: WorkTrackerBinding,
      input: WorkTrackerCreateMilestoneInput,
    ): Promise<WorkTrackerMilestone> {
      const title = typeof input?.title === "string" ? input.title.trim() : "";
      if (!title) throw new Error("Milestone title is required.");
      const board = readBoard(binding);
      const number = board.nextMilestoneNumber++;
      const milestone: WorkTrackerMilestone = {
        id: `ms-${number}`,
        number,
        title,
        description: typeof input.description === "string" ? input.description : "",
        state: "open",
        openIssues: 0,
        closedIssues: 0,
        dueOn: input.dueOn ?? null,
      };
      board.milestones.push(milestone);
      pushEvent(board, {
        kind: "milestone_updated",
        bindingId: binding.id,
      });
      writeBoard(binding, board);
      return structuredClone(milestone);
    },

    async addLabels(
      binding: WorkTrackerBinding,
      issueId: string,
      labels: string[],
    ): Promise<WorkTrackerIssue> {
      const board = readBoard(binding);
      const issue = findIssue(board, issueId);
      if (!issue) throw new Error(`Local issue not found: ${issueId}`);
      const merged = normalizeStringList([...issue.labels, ...labels]);
      issue.labels = merged;
      issue.updatedAt = new Date().toISOString();
      pushEvent(board, {
        kind: "issue_labeled",
        bindingId: binding.id,
        issueId: issue.id,
        issueNumber: issue.number,
        labels: [...issue.labels],
        issue: structuredClone(issue),
      });
      writeBoard(binding, board);
      return structuredClone(issue);
    },

    async removeLabels(
      binding: WorkTrackerBinding,
      issueId: string,
      labels: string[],
    ): Promise<WorkTrackerIssue> {
      const board = readBoard(binding);
      const issue = findIssue(board, issueId);
      if (!issue) throw new Error(`Local issue not found: ${issueId}`);
      const removeSet = new Set(normalizeStringList(labels));
      issue.labels = issue.labels.filter((l) => !removeSet.has(l));
      issue.updatedAt = new Date().toISOString();
      pushEvent(board, {
        kind: "issue_labeled",
        bindingId: binding.id,
        issueId: issue.id,
        issueNumber: issue.number,
        labels: [...issue.labels],
        issue: structuredClone(issue),
      });
      writeBoard(binding, board);
      return structuredClone(issue);
    },

    async listComments(binding: WorkTrackerBinding, issueId: string): Promise<WorkTrackerComment[]> {
      const board = readBoard(binding);
      const issue = findIssue(board, issueId);
      if (!issue) throw new Error(`Local issue not found: ${issueId}`);
      return (board.comments[issue.id] || []).map((c) => structuredClone(c));
    },

    async addComment(
      binding: WorkTrackerBinding,
      issueId: string,
      body: string,
    ): Promise<WorkTrackerComment> {
      const text = typeof body === "string" ? body.trim() : "";
      if (!text) throw new Error("Comment body is required.");
      const board = readBoard(binding);
      const issue = findIssue(board, issueId);
      if (!issue) throw new Error(`Local issue not found: ${issueId}`);
      const now = new Date().toISOString();
      const comment: WorkTrackerComment = {
        id: `cmt_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`,
        author: "openkatsura",
        body: text,
        createdAt: now,
      };
      if (!Array.isArray(board.comments[issue.id])) board.comments[issue.id] = [];
      board.comments[issue.id].push(comment);
      issue.updatedAt = now;
      pushEvent(board, {
        kind: "issue_commented",
        bindingId: binding.id,
        issueId: issue.id,
        issueNumber: issue.number,
        commentId: comment.id,
        issue: structuredClone(issue),
        comment: structuredClone(comment),
      });
      writeBoard(binding, board);
      return structuredClone(comment);
    },

    async attachArtifact(
      binding: WorkTrackerBinding,
      issueId: string,
      artifact: WorkTrackerArtifactInput,
    ): Promise<WorkTrackerArtifact> {
      const board = readBoard(binding);
      const issue = findIssue(board, issueId);
      if (!issue) throw new Error(`Local issue not found: ${issueId}`);
      const id = `art_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`;
      const safeName = sanitizeArtifactName(artifact.name);
      const now = new Date().toISOString();
      let storedPath: string | undefined;
      let sizeBytes: number | undefined;

      if (artifact.contentBase64) {
        const buf = Buffer.from(artifact.contentBase64, "base64");
        const dir = artifactsDirFor(binding);
        fs.mkdirSync(dir, { recursive: true });
        storedPath = path.join(dir, `${id}-${safeName}`);
        atomicWriteSync(storedPath, buf);
        sizeBytes = buf.length;
      } else if (artifact.filePath && fs.existsSync(artifact.filePath)) {
        const buf = fs.readFileSync(artifact.filePath);
        const dir = artifactsDirFor(binding);
        fs.mkdirSync(dir, { recursive: true });
        storedPath = path.join(dir, `${id}-${safeName}`);
        atomicWriteSync(storedPath, buf);
        sizeBytes = buf.length;
      }

      const record: WorkTrackerArtifact = {
        id,
        name: safeName,
        mimeType: artifact.mimeType || "application/octet-stream",
        ...(storedPath ? { path: storedPath } : {}),
        ...(artifact.url ? { url: artifact.url } : {}),
        ...(sizeBytes !== undefined ? { sizeBytes } : {}),
        ...(artifact.summary ? { summary: artifact.summary } : {}),
        createdAt: now,
      };
      if (!Array.isArray(board.artifacts[issue.id])) board.artifacts[issue.id] = [];
      board.artifacts[issue.id].push(record);
      issue.updatedAt = now;
      writeBoard(binding, board);
      return structuredClone(record);
    },

    async watchChanges(
      binding: WorkTrackerBinding,
      cursor?: string | null,
    ): Promise<WorkTrackerWatchResult> {
      const board = readBoard(binding);
      const events = board.events;
      if (!cursor) {
        const lastId = events.length > 0 ? events[events.length - 1].id : "";
        return { events: events.map((e) => structuredClone(e)), nextCursor: lastId };
      }
      const idx = events.findIndex((e) => e.id === cursor);
      const slice = idx >= 0 ? events.slice(idx + 1) : events;
      const nextCursor = slice.length > 0 ? slice[slice.length - 1].id : cursor;
      return { events: slice.map((e) => structuredClone(e)), nextCursor };
    },
  };
}
