import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Hono } from "hono";
import { GitWorktreeService } from "../core/git/index.ts";
import {
  AnchorQueueScheduler,
  SubagentBackendRegistry,
  SubagentRoleRegistry,
} from "../core/subagent/index.ts";
import {
  WorkTrackerDispatcher,
  WorkTrackerRegistry,
} from "../core/tracker/index.ts";
import { createWorkTrackersRoute } from "../server/routes/work-trackers.ts";
import { classifyHttpRoute } from "../server/http/route-security.ts";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function initTempGitRepo(): string {
  const repoDir = createTempDir("katsura-git-repo-");
  execFileSync("git", ["init", "-b", "main"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@openkatsura.dev"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "OpenKatsura Test"], { cwd: repoDir, stdio: "ignore" });
  fs.writeFileSync(path.join(repoDir, "README.md"), "# Demo Repo\n", "utf-8");
  execFileSync("git", ["add", "README.md"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "initial commit"], { cwd: repoDir, stdio: "ignore" });
  return fs.realpathSync.native(repoDir);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("GitWorktreeService (#49)", () => {
  it("inspects repo, isolates concurrent worktrees with worktree: anchors, computes diffs, and cleans up", async () => {
    const home = createTempDir("katsura-git-home-");
    const repoDir = initTempGitRepo();
    const service = new GitWorktreeService({ hanakoHome: home });

    const info = await service.inspectRepository(repoDir);
    expect(info.isGitRepo).toBe(true);
    expect(info.repoRoot).toBe(repoDir);
    expect(info.branch).toBe("main");
    expect(info.dirty).toBe(false);

    const wt1 = await service.createWorktree({ repoPath: repoDir, taskId: "issue-101" });
    const wt2 = await service.createWorktree({ repoPath: repoDir, taskId: "issue-102" });
    expect(wt1.anchorKey).toBe(`worktree:${wt1.path}`);
    expect(wt2.anchorKey).toBe(`worktree:${wt2.path}`);
    expect(wt1.anchorKey).not.toBe(wt2.anchorKey);

    // Mutate only wt1; wt2 and main repo stay clean
    fs.writeFileSync(path.join(wt1.path, "README.md"), "# Modified in wt1\n", "utf-8");
    const diff1 = await service.getDiff(wt1.path);
    expect(diff1.patch).toContain("Modified in wt1");
    expect(diff1.files.some((f) => f.path === "README.md")).toBe(true);

    const diff2 = await service.getDiff(wt2.path);
    expect(diff2.patch).toBe("");

    const list = await service.listWorktrees(repoDir);
    expect(list).toHaveLength(3);
    expect(list.some((w) => w.isMain)).toBe(true);
    expect(list.some((w) => w.branch === "katsura/issue-101")).toBe(true);

    // Reject removing main worktree
    await expect(service.removeWorktree({ repoPath: repoDir, worktreePath: repoDir })).rejects.toThrow(
      "Cannot remove the main repository worktree",
    );

    const removed = await service.removeWorktree({
      repoPath: repoDir,
      worktreePath: wt1.path,
      force: true,
      deleteBranch: true,
    });
    expect(removed.removed).toBe(true);
    expect(removed.deletedBranch).toBe("katsura/issue-101");
    expect((await service.listWorktrees(repoDir))).toHaveLength(2);
  });

  it("shifts AnchorQueueScheduler key to worktree: so two issues on the same repo execute in parallel", async () => {
    const home = createTempDir("katsura-git-parallel-");
    const repoDir = initTempGitRepo();
    const gitService = new GitWorktreeService({ hanakoHome: home });
    const registry = new WorkTrackerRegistry({ hanakoHome: home });
    const roleRegistry = new SubagentRoleRegistry();
    const backendRegistry = new SubagentBackendRegistry();
    const scheduler = new AnchorQueueScheduler();

    let activeCount = 0;
    let peakActive = 0;
    const seenAnchors: string[] = [];
    let releaseBoth!: () => void;
    const bothStarted = new Promise<void>((resolve) => {
      releaseBoth = resolve;
    });
    const safetyTimer = setTimeout(releaseBoth, 5_000);

    backendRegistry.register({
      id: "builtin",
      type: "builtin",
      name: "Parallel Probe Backend",
      supports: () => true,
      async execute(input) {
        activeCount++;
        peakActive = Math.max(peakActive, activeCount);
        seenAnchors.push(input.anchorKey);
        if (activeCount >= 2) releaseBoth();
        await bothStarted;
        activeCount--;
        return { status: "completed", summary: `Ran in ${input.cwd}`, artifacts: [] };
      },
    });

    const binding = registry.createBinding({
      projectKey: repoDir,
      adapterId: "local",
      displayName: "Parallel Git Repo",
      config: { worktreeIsolation: true },
    });
    const { adapter, context } = registry.resolveExecution(binding.id);
    const i1 = await adapter.createIssue(binding, { title: "Task A", labels: ["agent:ready"] }, context);
    const i2 = await adapter.createIssue(binding, { title: "Task B", labels: ["agent:ready"] }, context);

    const dispatcher = new WorkTrackerDispatcher({
      registry,
      roleRegistry,
      backendRegistry,
      anchorQueueScheduler: scheduler,
      prepareWorkspace: async ({ binding: b, issue }) => {
        const created = await gitService.createWorktree({
          repoPath: b.projectKey,
          taskId: `issue-${issue.number}`,
        });
        return { cwd: created.path, anchorKey: created.anchorKey };
      },
    });

    try {
      await Promise.all([
        dispatcher.dispatchIssue({ bindingId: binding.id, issueId: i1.id }),
        dispatcher.dispatchIssue({ bindingId: binding.id, issueId: i2.id }),
      ]);
    } finally {
      clearTimeout(safetyTimer);
    }

    expect(peakActive).toBe(2);
    expect(seenAnchors).toHaveLength(2);
    expect(seenAnchors[0]).toMatch(/^worktree:/);
    expect(seenAnchors[1]).toMatch(/^worktree:/);
    expect(seenAnchors[0]).not.toBe(seenAnchors[1]);
  });

  it("exposes /api/git/* REST routes with scope guards", async () => {
    const home = createTempDir("katsura-git-routes-");
    const repoDir = initTempGitRepo();
    const gitService = new GitWorktreeService({ hanakoHome: home });

    const app = new Hono();
    app.use("*", async (c, next) => {
      const scopesHeader = c.req.header("x-test-scopes");
      if (scopesHeader !== undefined) {
        c.set("authPrincipal" as never, {
          kind: "token",
          scopes: scopesHeader ? scopesHeader.split(",") : [],
        } as never);
      }
      await next();
    });
    app.route("/api", createWorkTrackersRoute({ gitWorktreeService: gitService }));

    const inspectRes = await app.request(`/api/git/inspect?repoPath=${encodeURIComponent(repoDir)}`);
    expect(inspectRes.status).toBe(200);
    expect((await inspectRes.json()).isGitRepo).toBe(true);

    const forbidden = await app.request("/api/git/worktrees", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-test-scopes": "settings.read" },
      body: JSON.stringify({ repoPath: repoDir, taskId: "wt-route" }),
    });
    expect(forbidden.status).toBe(403);

    const createRes = await app.request("/api/git/worktrees", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-test-scopes": "settings.write" },
      body: JSON.stringify({ repoPath: repoDir, taskId: "wt-route" }),
    });
    expect(createRes.status).toBe(201);
    const createdJson = await createRes.json();

    const listRes = await app.request(`/api/git/worktrees?repoPath=${encodeURIComponent(repoDir)}`);
    expect((await listRes.json()).count).toBe(2);

    const delRes = await app.request("/api/git/worktrees", {
      method: "DELETE",
      headers: { "Content-Type": "application/json", "x-test-scopes": "settings.write" },
      body: JSON.stringify({ repoPath: repoDir, worktreePath: createdJson.worktree.path, force: true, deleteBranch: true }),
    });
    expect(delRes.status).toBe(200);

    expect(classifyHttpRoute({ method: "GET", path: "/api/git/inspect" })).toEqual({ kind: "scope", scope: "settings.read" });
    expect(classifyHttpRoute({ method: "GET", path: "/api/git/diff" })).toEqual({ kind: "scope", scope: "settings.read" });
    expect(classifyHttpRoute({ method: "GET", path: "/api/git/worktrees" })).toEqual({ kind: "scope", scope: "settings.read" });
    expect(classifyHttpRoute({ method: "POST", path: "/api/git/worktrees" })).toEqual({ kind: "scope", scope: "settings.write" });
    expect(classifyHttpRoute({ method: "DELETE", path: "/api/git/worktrees" })).toEqual({ kind: "scope", scope: "settings.write" });
  });
});
