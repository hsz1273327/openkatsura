/**
 * Git Repository Binding, Worktree Isolation & Diff/PR Status Service
 * (`core/git/worktree-service.ts`)
 *
 * Uses safe `execFile("git", ..., { shell: false })` invocations with strict
 * ref/taskId validation so Engineering Mode sessions and WorkTrackerDispatcher
 * tasks can isolate work per task in dedicated git worktrees (`worktree:<path>`).
 */
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const GIT_TIMEOUT_MS = 20_000;
const GIT_MAX_BUFFER = 8 * 1024 * 1024;
const SAFE_REF_RE = /^[a-zA-Z0-9._/-]{1,128}$/;

export interface GitRepositoryInfo {
  isGitRepo: boolean;
  repoPath: string;
  repoRoot: string | null;
  branch: string | null;
  headCommit: string | null;
  dirty: boolean;
  ahead: number;
  behind: number;
  remoteUrl: string | null;
}

export interface GitDiffFileEntry {
  status: string;
  path: string;
}

export interface GitDiffResult {
  repoRoot: string;
  stat: string;
  patch: string;
  truncated: boolean;
  files: GitDiffFileEntry[];
}

export interface GitWorktreeEntry {
  path: string;
  head: string | null;
  branch: string | null;
  bare: boolean;
  detached: boolean;
  isMain: boolean;
  anchorKey: string;
}

export interface CreateWorktreeInput {
  repoPath: string;
  taskId: string;
  branchName?: string;
  baseRef?: string;
  worktreeRoot?: string;
}

export interface CreatedWorktree {
  path: string;
  branch: string;
  head: string | null;
  repoRoot: string;
  anchorKey: string;
}

export interface RemoveWorktreeInput {
  repoPath: string;
  worktreePath: string;
  force?: boolean;
  deleteBranch?: boolean;
}

export interface GitPrStatusResult {
  available: boolean;
  reason?: string;
  pr?: {
    number: number;
    title: string;
    state: string;
    url: string;
    checksSummary?: { total: number; passed: number; failed: number; pending: number };
  } | null;
}

export interface GitWorktreeServiceOptions {
  hanakoHome: string;
  gitBin?: string;
  ghBin?: string;
}

function sanitizeSegment(raw: string): string {
  const cleaned = String(raw || "")
    .trim()
    .replace(/[^a-zA-Z0-9._-]/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  if (!cleaned || cleaned === "." || cleaned === "..") {
    throw new Error(`Invalid taskId for git worktree: "${raw}"`);
  }
  return cleaned;
}

function assertSafeGitRef(ref: string, label: string): string {
  const trimmed = String(ref || "").trim();
  if (
    !trimmed
    || trimmed.startsWith("-")
    || trimmed.includes("..")
    || trimmed.endsWith("/")
    || trimmed.endsWith(".lock")
    || !SAFE_REF_RE.test(trimmed)
  ) {
    throw new Error(`Invalid ${label}: "${ref}"`);
  }
  return trimmed;
}

export class GitWorktreeService {
  private readonly _worktreesRoot: string;
  private readonly _gitBin: string;
  private readonly _ghBin: string;

  constructor(opts: GitWorktreeServiceOptions) {
    if (!opts?.hanakoHome) {
      throw new Error("GitWorktreeService requires hanakoHome");
    }
    this._worktreesRoot = path.join(opts.hanakoHome, "git-worktrees");
    this._gitBin = opts.gitBin || "git";
    this._ghBin = opts.ghBin || "gh";
  }

  private async _git(cwd: string, args: string[]): Promise<string> {
    const resolvedCwd = path.resolve(cwd);
    const { stdout } = await execFileAsync(this._gitBin, args, {
      cwd: resolvedCwd,
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: GIT_MAX_BUFFER,
      windowsHide: true,
    });
    return String(stdout || "");
  }

  private async _resolveRepoRoot(repoPath: string): Promise<string> {
    const resolved = path.resolve(String(repoPath || ""));
    if (!resolved || !fs.existsSync(resolved)) {
      throw new Error(`Repository path does not exist: "${repoPath}"`);
    }
    const out = await this._git(resolved, ["rev-parse", "--show-toplevel"]);
    const root = out.trim();
    if (!root) throw new Error(`Not a git repository: "${repoPath}"`);
    return path.resolve(root);
  }

  async inspectRepository(repoPath: string): Promise<GitRepositoryInfo> {
    const resolved = path.resolve(String(repoPath || ""));
    if (!resolved || !fs.existsSync(resolved)) {
      return {
        isGitRepo: false,
        repoPath: resolved,
        repoRoot: null,
        branch: null,
        headCommit: null,
        dirty: false,
        ahead: 0,
        behind: 0,
        remoteUrl: null,
      };
    }

    let repoRoot: string;
    try {
      repoRoot = await this._resolveRepoRoot(resolved);
    } catch {
      return {
        isGitRepo: false,
        repoPath: resolved,
        repoRoot: null,
        branch: null,
        headCommit: null,
        dirty: false,
        ahead: 0,
        behind: 0,
        remoteUrl: null,
      };
    }

    const [branchRaw, headRaw, statusRaw, remoteRaw] = await Promise.all([
      this._git(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"]).catch(() => ""),
      this._git(repoRoot, ["rev-parse", "--short", "HEAD"]).catch(() => ""),
      this._git(repoRoot, ["status", "--porcelain=v1", "-b"]).catch(() => ""),
      this._git(repoRoot, ["remote", "get-url", "origin"]).catch(() => ""),
    ]);

    const statusLines = statusRaw.split(/\r?\n/).filter(Boolean);
    const headerLine = statusLines[0] || "";
    const aheadMatch = headerLine.match(/ahead (\d+)/);
    const behindMatch = headerLine.match(/behind (\d+)/);
    const dirty = statusLines.slice(1).length > 0;

    return {
      isGitRepo: true,
      repoPath: resolved,
      repoRoot,
      branch: branchRaw.trim() || null,
      headCommit: headRaw.trim() || null,
      dirty,
      ahead: aheadMatch ? Number(aheadMatch[1]) : 0,
      behind: behindMatch ? Number(behindMatch[1]) : 0,
      remoteUrl: remoteRaw.trim() || null,
    };
  }

  async getDiff(
    repoPath: string,
    opts: { staged?: boolean; baseRef?: string; maxBytes?: number } = {},
  ): Promise<GitDiffResult> {
    const repoRoot = await this._resolveRepoRoot(repoPath);
    const maxBytes = Math.max(1024, Math.min(2 * 1024 * 1024, opts.maxBytes ?? 256 * 1024));
    const diffArgs = ["diff"];
    if (opts.staged) diffArgs.push("--cached");
    if (opts.baseRef) diffArgs.push(assertSafeGitRef(opts.baseRef, "baseRef"));

    const [statRaw, patchRaw, statusRaw] = await Promise.all([
      this._git(repoRoot, [...diffArgs, "--stat"]).catch(() => ""),
      this._git(repoRoot, diffArgs).catch(() => ""),
      this._git(repoRoot, ["status", "--porcelain=v1"]).catch(() => ""),
    ]);

    const files: GitDiffFileEntry[] = statusRaw
      .split(/\r?\n/)
      .filter((line) => line.length >= 4)
      .map((line) => ({
        status: line.slice(0, 2).trim() || "M",
        path: line.slice(3).trim(),
      }));

    const buf = Buffer.from(patchRaw, "utf-8");
    const truncated = buf.length > maxBytes;
    const patch = truncated ? buf.subarray(0, maxBytes).toString("utf-8") : patchRaw;

    return {
      repoRoot,
      stat: statRaw.trim(),
      patch,
      truncated,
      files,
    };
  }

  private _canonicalPath(p: string): string {
    const resolved = path.resolve(p);
    try {
      return fs.realpathSync.native(resolved);
    } catch {
      return resolved;
    }
  }

  private _samePath(a: string, b: string): boolean {
    const ca = this._canonicalPath(a);
    const cb = this._canonicalPath(b);
    return process.platform === "win32" ? ca.toLowerCase() === cb.toLowerCase() : ca === cb;
  }

  async listWorktrees(repoPath: string): Promise<GitWorktreeEntry[]> {
    const repoRoot = this._canonicalPath(await this._resolveRepoRoot(repoPath));
    const raw = await this._git(repoRoot, ["worktree", "list", "--porcelain"]);
    const blocks = raw.trim().split(/\r?\n\r?\n/).filter(Boolean);
    const entries: GitWorktreeEntry[] = [];

    for (let i = 0; i < blocks.length; i++) {
      const lines = blocks[i].split(/\r?\n/);
      let wtPath = "";
      let head: string | null = null;
      let branch: string | null = null;
      let bare = false;
      let detached = false;

      for (const line of lines) {
        if (line.startsWith("worktree ")) {
          wtPath = this._canonicalPath(line.slice("worktree ".length).trim());
        } else if (line.startsWith("HEAD ")) {
          head = line.slice("HEAD ".length).trim();
        } else if (line.startsWith("branch ")) {
          branch = line.slice("branch ".length).trim().replace(/^refs\/heads\//, "");
        } else if (line === "bare") {
          bare = true;
        } else if (line === "detached") {
          detached = true;
        }
      }

      if (!wtPath) continue;
      entries.push({
        path: wtPath,
        head,
        branch,
        bare,
        detached,
        isMain: this._samePath(wtPath, repoRoot),
        anchorKey: `worktree:${wtPath}`,
      });
    }

    return entries;
  }

  async createWorktree(input: CreateWorktreeInput): Promise<CreatedWorktree> {
    const repoRoot = await this._resolveRepoRoot(input.repoPath);
    const safeTask = sanitizeSegment(input.taskId);
    const branch = assertSafeGitRef(input.branchName || `katsura/${safeTask}`, "branchName");
    const baseRef = input.baseRef ? assertSafeGitRef(input.baseRef, "baseRef") : "HEAD";

    const repoHash = crypto.createHash("sha256").update(repoRoot).digest("hex").slice(0, 12);
    const rootDir = input.worktreeRoot ? path.resolve(input.worktreeRoot) : path.join(this._worktreesRoot, repoHash);
    fs.mkdirSync(rootDir, { recursive: true });
    const targetPath = path.resolve(path.join(rootDir, safeTask));

    // Check if branch already exists
    let branchExists = false;
    try {
      await this._git(repoRoot, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]);
      branchExists = true;
    } catch {
      branchExists = false;
    }

    if (branchExists) {
      await this._git(repoRoot, ["worktree", "add", targetPath, branch]);
    } else {
      await this._git(repoRoot, ["worktree", "add", "-b", branch, targetPath, baseRef]);
    }

    const head = (await this._git(targetPath, ["rev-parse", "--short", "HEAD"]).catch(() => "")).trim() || null;
    const realTarget = this._canonicalPath(targetPath);

    return {
      path: realTarget,
      branch,
      head,
      repoRoot,
      anchorKey: `worktree:${realTarget}`,
    };
  }

  async removeWorktree(input: RemoveWorktreeInput): Promise<{ removed: boolean; deletedBranch?: string | null }> {
    const repoRoot = this._canonicalPath(await this._resolveRepoRoot(input.repoPath));
    const targetPath = this._canonicalPath(String(input.worktreePath || ""));
    if (!targetPath || this._samePath(targetPath, repoRoot)) {
      throw new Error("Cannot remove the main repository worktree.");
    }

    const existing = (await this.listWorktrees(repoRoot)).find(
      (w) => this._samePath(w.path, targetPath),
    );

    const args = ["worktree", "remove"];
    if (input.force) args.push("--force");
    args.push(targetPath);
    await this._git(repoRoot, args);
    await this._git(repoRoot, ["worktree", "prune"]).catch(() => "");

    let deletedBranch: string | null = null;
    if (input.deleteBranch && existing?.branch) {
      try {
        await this._git(repoRoot, ["branch", input.force ? "-D" : "-d", existing.branch]);
        deletedBranch = existing.branch;
      } catch {
        deletedBranch = null;
      }
    }

    return { removed: true, deletedBranch };
  }

  async getBranchPrStatus(repoPath: string, branch?: string): Promise<GitPrStatusResult> {
    let repoRoot: string;
    try {
      repoRoot = await this._resolveRepoRoot(repoPath);
    } catch (err: unknown) {
      return { available: false, reason: err instanceof Error ? err.message : String(err) };
    }

    const args = ["pr", "view"];
    if (branch) args.push(assertSafeGitRef(branch, "branch"));
    args.push("--json", "number,title,state,url,statusCheckRollup");

    try {
      const { stdout } = await execFileAsync(this._ghBin, args, {
        cwd: repoRoot,
        timeout: 10_000,
        maxBuffer: 2 * 1024 * 1024,
        windowsHide: true,
      });
      const parsed = JSON.parse(String(stdout || "{}")) as {
        number?: number;
        title?: string;
        state?: string;
        url?: string;
        statusCheckRollup?: Array<{ conclusion?: string | null; status?: string | null }>;
      };
      if (!parsed.number) {
        return { available: true, pr: null };
      }
      const rollup = Array.isArray(parsed.statusCheckRollup) ? parsed.statusCheckRollup : [];
      let passed = 0;
      let failed = 0;
      let pending = 0;
      for (const item of rollup) {
        const conclusion = String(item?.conclusion || "").toUpperCase();
        const status = String(item?.status || "").toUpperCase();
        if (conclusion === "SUCCESS" || conclusion === "NEUTRAL" || conclusion === "SKIPPED") passed++;
        else if (conclusion === "FAILURE" || conclusion === "TIMED_OUT" || conclusion === "CANCELLED") failed++;
        else if (status && status !== "COMPLETED") pending++;
      }
      return {
        available: true,
        pr: {
          number: parsed.number,
          title: String(parsed.title || ""),
          state: String(parsed.state || ""),
          url: String(parsed.url || ""),
          ...(rollup.length > 0
            ? { checksSummary: { total: rollup.length, passed, failed, pending } }
            : {}),
        },
      };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { available: false, reason: msg };
    }
  }
}
