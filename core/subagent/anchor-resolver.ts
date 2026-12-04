import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export type AnchorStrategy =
  | "parallel"
  | "git-repo"
  | "git-worktree"
  | "directory"
  | "singleton"
  | "profile";

export type AnchorResolvedPolicy = "parallel" | "keyed" | "singleton";

export interface ResolveAnchorOptions {
  strategy: AnchorStrategy;
  cwd?: string | null;
  anchor?: string | null;
  worktreePath?: string | null;
  profileId?: string | null;
  singletonKey?: string | null;
  gitExec?: (cwd: string) => Promise<string | null>;
}

export interface ResolvedAnchor {
  policy: AnchorResolvedPolicy;
  anchorKey: string;
  strategy: AnchorStrategy;
  resolvedPath: string | null;
}

const DEFAULT_SINGLETON_KEY = "global:desktop";
const GIT_PROBE_TIMEOUT_MS = 5000;

function nonEmpty(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function stripTrailingSeparator(p: string): string {
  const parsed = path.parse(p);
  if (p === parsed.root) return p;
  return p.replace(/[\\/]+$/, "");
}

/**
 * Canonicalize a filesystem path via fs.realpath when possible, falling back to path.resolve.
 */
export async function normalizeFsPath(targetPath: string): Promise<string> {
  const resolved = path.resolve(targetPath);
  try {
    const real = await fs.realpath(resolved);
    return stripTrailingSeparator(real);
  } catch {
    return stripTrailingSeparator(resolved);
  }
}

/**
 * Resolve the Git repository top-level directory for a given working directory.
 * Returns null if cwd is not inside a Git repository or git is unavailable.
 */
export async function resolveGitRepoRoot(cwd: string): Promise<string | null> {
  const trimmedCwd = nonEmpty(cwd);
  if (!trimmedCwd) return null;
  try {
    const { stdout } = await execFileAsync(
      "git",
      ["rev-parse", "--show-toplevel"],
      { cwd: trimmedCwd, timeout: GIT_PROBE_TIMEOUT_MS },
    );
    const root = nonEmpty(stdout);
    if (!root) return null;
    return await normalizeFsPath(root);
  } catch {
    return null;
  }
}

/**
 * Resolve a subagent/task anchor strategy and working directory into a concrete
 * AnchorQueueScheduler policy and deterministic anchor key.
 */
export async function resolveAnchorKey(options: ResolveAnchorOptions): Promise<ResolvedAnchor> {
  const strategy = options.strategy;
  const explicitAnchor = nonEmpty(options.anchor);
  if (explicitAnchor) {
    const policy: AnchorResolvedPolicy =
      strategy === "parallel"
        ? "parallel"
        : strategy === "singleton"
          ? "singleton"
          : "keyed";
    return {
      policy,
      anchorKey: explicitAnchor,
      strategy,
      resolvedPath: null,
    };
  }

  switch (strategy) {
    case "parallel":
      return {
        policy: "parallel",
        anchorKey: "parallel",
        strategy,
        resolvedPath: null,
      };

    case "singleton":
      return {
        policy: "singleton",
        anchorKey: nonEmpty(options.singletonKey) || DEFAULT_SINGLETON_KEY,
        strategy,
        resolvedPath: null,
      };

    case "profile":
      return {
        policy: "keyed",
        anchorKey: `profile:${nonEmpty(options.profileId) || "default"}`,
        strategy,
        resolvedPath: null,
      };

    case "git-worktree": {
      const target = nonEmpty(options.worktreePath) || nonEmpty(options.cwd) || process.cwd();
      const normalized = await normalizeFsPath(target);
      return {
        policy: "keyed",
        anchorKey: `worktree:${normalized}`,
        strategy,
        resolvedPath: normalized,
      };
    }

    case "directory": {
      const target = nonEmpty(options.cwd) || process.cwd();
      const normalized = await normalizeFsPath(target);
      return {
        policy: "keyed",
        anchorKey: `dir:${normalized}`,
        strategy,
        resolvedPath: normalized,
      };
    }

    case "git-repo": {
      const target = nonEmpty(options.cwd) || process.cwd();
      const normalizedCwd = await normalizeFsPath(target);
      const probe = options.gitExec ?? resolveGitRepoRoot;
      const gitRoot = await probe(normalizedCwd);
      if (gitRoot) {
        const normalizedRoot = await normalizeFsPath(gitRoot);
        return {
          policy: "keyed",
          anchorKey: `git:${normalizedRoot}`,
          strategy,
          resolvedPath: normalizedRoot,
        };
      }
      return {
        policy: "keyed",
        anchorKey: `dir:${normalizedCwd}`,
        strategy,
        resolvedPath: normalizedCwd,
      };
    }
  }
}
