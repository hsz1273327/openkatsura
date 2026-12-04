import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  normalizeFsPath,
  resolveAnchorKey,
  resolveGitRepoRoot,
} from "../core/subagent/anchor-resolver.ts";

const execFileAsync = promisify(execFile);

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (!dir) continue;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe("anchor-resolver", () => {
  it("resolves parallel and singleton strategies with deterministic keys", async () => {
    const parallel = await resolveAnchorKey({ strategy: "parallel" });
    expect(parallel).toEqual({
      policy: "parallel",
      anchorKey: "parallel",
      strategy: "parallel",
      resolvedPath: null,
    });

    const singletonDefault = await resolveAnchorKey({ strategy: "singleton" });
    expect(singletonDefault).toEqual({
      policy: "singleton",
      anchorKey: "global:desktop",
      strategy: "singleton",
      resolvedPath: null,
    });

    const singletonCustom = await resolveAnchorKey({
      strategy: "singleton",
      singletonKey: "global:audio",
    });
    expect(singletonCustom).toEqual({
      policy: "singleton",
      anchorKey: "global:audio",
      strategy: "singleton",
      resolvedPath: null,
    });
  });

  it("resolves profile and explicit anchor overrides", async () => {
    const profileAnchor = await resolveAnchorKey({
      strategy: "profile",
      profileId: "browser-main",
    });
    expect(profileAnchor).toEqual({
      policy: "keyed",
      anchorKey: "profile:browser-main",
      strategy: "profile",
      resolvedPath: null,
    });

    const explicit = await resolveAnchorKey({
      strategy: "git-repo",
      anchor: "git:/custom/repo",
      cwd: "/ignored",
    });
    expect(explicit).toEqual({
      policy: "keyed",
      anchorKey: "git:/custom/repo",
      strategy: "git-repo",
      resolvedPath: null,
    });
  });

  it("resolves real Git repository root from nested subdirectories via git rev-parse", async () => {
    const repoDir = await makeTempDir("openkatsura-anchor-git-");
    const nestedDir = path.join(repoDir, "packages", "sub");
    await fs.mkdir(nestedDir, { recursive: true });
    await execFileAsync("git", ["init"], { cwd: repoDir });

    const expectedRoot = await normalizeFsPath(repoDir);
    const gitRoot = await resolveGitRepoRoot(nestedDir);
    expect(gitRoot).toBe(expectedRoot);

    const resolved = await resolveAnchorKey({
      strategy: "git-repo",
      cwd: nestedDir,
    });
    expect(resolved).toEqual({
      policy: "keyed",
      anchorKey: `git:${expectedRoot}`,
      strategy: "git-repo",
      resolvedPath: expectedRoot,
    });
  });

  it("falls back to normalized realpath(cwd) when directory is not a Git repository", async () => {
    const nonGitDir = await makeTempDir("openkatsura-anchor-nogit-");
    const expectedDir = await normalizeFsPath(nonGitDir);

    const resolved = await resolveAnchorKey({
      strategy: "git-repo",
      cwd: nonGitDir,
      gitExec: async () => null,
    });

    expect(resolved).toEqual({
      policy: "keyed",
      anchorKey: `dir:${expectedDir}`,
      strategy: "git-repo",
      resolvedPath: expectedDir,
    });
  });

  it("resolves directory and git-worktree strategies to canonical paths", async () => {
    const baseDir = await makeTempDir("openkatsura-anchor-dir-");
    const worktreeDir = path.join(baseDir, "wt-1");
    await fs.mkdir(worktreeDir, { recursive: true });

    const expectedBase = await normalizeFsPath(baseDir);
    const expectedWorktree = await normalizeFsPath(worktreeDir);

    const dirAnchor = await resolveAnchorKey({
      strategy: "directory",
      cwd: baseDir,
    });
    expect(dirAnchor).toEqual({
      policy: "keyed",
      anchorKey: `dir:${expectedBase}`,
      strategy: "directory",
      resolvedPath: expectedBase,
    });

    const wtAnchor = await resolveAnchorKey({
      strategy: "git-worktree",
      worktreePath: worktreeDir,
      cwd: baseDir,
    });
    expect(wtAnchor).toEqual({
      policy: "keyed",
      anchorKey: `worktree:${expectedWorktree}`,
      strategy: "git-worktree",
      resolvedPath: expectedWorktree,
    });
  });
});
