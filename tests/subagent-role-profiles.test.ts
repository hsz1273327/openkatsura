import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { PreferencesManager } from "../core/preferences-manager.ts";
import {
  BUILTIN_SUBAGENT_ROLE_IDS,
  SUBAGENT_ROLE_ERRORS,
  SubagentRoleRegistry,
  getBuiltinSubagentRoleProfiles,
  normalizeSubagentRoleProfile,
} from "../core/subagent/role-profiles.ts";

describe("SubagentRoleProfile schema and SubagentRoleRegistry", () => {
  it("exposes the four built-in default roles with expected access, anchorStrategy, and backend", () => {
    const builtins = getBuiltinSubagentRoleProfiles();
    expect(builtins.map((r) => r.id)).toEqual([
      "research",
      "coding",
      "browser",
      "computer_use",
    ]);
    expect(BUILTIN_SUBAGENT_ROLE_IDS).toEqual([
      "research",
      "coding",
      "browser",
      "computer_use",
    ]);

    const byId = Object.fromEntries(builtins.map((r) => [r.id, r]));
    expect(byId.research).toMatchObject({
      id: "research",
      access: "read",
      anchorStrategy: "parallel",
      backend: { type: "builtin" },
      builtin: true,
    });
    expect(byId.coding).toMatchObject({
      id: "coding",
      access: "write",
      anchorStrategy: "git-repo",
      backend: { type: "builtin" },
      builtin: true,
    });
    expect(byId.browser).toMatchObject({
      id: "browser",
      access: "write",
      anchorStrategy: "singleton",
      singletonKey: "global:browser",
      backend: { type: "builtin" },
      builtin: true,
    });
    expect(byId.computer_use).toMatchObject({
      id: "computer_use",
      access: "write",
      anchorStrategy: "singleton",
      singletonKey: "global:desktop",
      toolFilter: ["computer"],
      builtinFilter: [],
      backend: { type: "builtin" },
      builtin: true,
    });
  });

  it("validates and normalizes builtin and cli backend role profiles", () => {
    const cliRole = normalizeSubagentRoleProfile({
      id: "codex-cli",
      name: "  Codex CLI Worker ",
      description: " Runs headless Codex CLI in a git worktree ",
      systemPrompt: "Follow TDD strictly.",
      access: "write",
      toolFilter: ["read", "read", " edit "],
      builtinFilter: [],
      anchorStrategy: "git-worktree",
      backend: { type: "cli", driverId: "codex" },
    });

    expect(cliRole).toEqual({
      id: "codex-cli",
      name: "Codex CLI Worker",
      description: "Runs headless Codex CLI in a git worktree",
      systemPrompt: "Follow TDD strictly.",
      access: "write",
      toolFilter: ["read", "edit"],
      builtinFilter: [],
      anchorStrategy: "git-worktree",
      backend: { type: "cli", driverId: "codex" },
      builtin: false,
      enabled: true,
      singletonKey: null,
      profileId: null,
      maxConcurrency: null,
      timeoutMs: null,
    });
  });

  it("rejects invalid role ids, prototype-polluting keys, invalid access/strategy, and missing cli driverId", () => {
    expect(() =>
      normalizeSubagentRoleProfile({
        id: "__proto__",
        name: "Bad",
        description: "Bad",
        systemPrompt: "Bad",
        access: "read",
        anchorStrategy: "parallel",
        backend: { type: "builtin" },
      }),
    ).toThrowError(expect.objectContaining({ code: SUBAGENT_ROLE_ERRORS.INVALID_PROFILE }));

    expect(() =>
      normalizeSubagentRoleProfile({
        id: "constructor",
        name: "Bad",
        description: "Bad",
        systemPrompt: "Bad",
        access: "read",
        anchorStrategy: "parallel",
        backend: { type: "builtin" },
      }),
    ).toThrowError(expect.objectContaining({ code: SUBAGENT_ROLE_ERRORS.INVALID_PROFILE }));

    expect(() =>
      normalizeSubagentRoleProfile({
        id: "bad-cli",
        name: "Bad CLI",
        description: "Missing driverId",
        systemPrompt: "Prompt",
        access: "write",
        anchorStrategy: "git-repo",
        backend: { type: "cli", driverId: "   " },
      }),
    ).toThrowError(expect.objectContaining({ code: SUBAGENT_ROLE_ERRORS.INVALID_PROFILE }));

    expect(() =>
      normalizeSubagentRoleProfile({
        id: "bad-access",
        name: "Bad Access",
        description: "desc",
        systemPrompt: "Prompt",
        access: "admin" as unknown as "read",
        anchorStrategy: "parallel",
        backend: { type: "builtin" },
      }),
    ).toThrowError(expect.objectContaining({ code: SUBAGENT_ROLE_ERRORS.INVALID_PROFILE }));
  });

  it("supports upsert, override, delete, reset, and safe persistence round-trip", () => {
    const registry = new SubagentRoleRegistry();

    // Add a custom role
    const custom = registry.upsert({
      id: "reviewer",
      name: "Code Reviewer",
      description: "Read-only code review specialist",
      systemPrompt: "Review diffs carefully.",
      access: "read",
      anchorStrategy: "parallel",
      backend: { type: "builtin", model: "claude-sonnet" },
    });
    expect(custom.id).toBe("reviewer");
    expect(custom.builtin).toBe(false);
    expect(registry.get("reviewer")?.backend).toEqual({ type: "builtin", model: "claude-sonnet" });

    // Override a built-in role
    const customCoding = registry.upsert({
      ...registry.get("coding")!,
      systemPrompt: "Always write vitest tests first.",
      backend: { type: "cli", driverId: "opencode" },
    });
    expect(customCoding.builtin).toBe(true);
    expect(customCoding.backend).toEqual({ type: "cli", driverId: "opencode" });

    // Export customizations and restore in a fresh registry
    const persisted = registry.exportCustomizations();
    expect(Object.getPrototypeOf(persisted)).toBeNull();
    expect(Object.keys(persisted).sort()).toEqual(["coding", "reviewer"]);

    const restored = new SubagentRoleRegistry({ customizations: persisted });
    expect(restored.get("reviewer")?.name).toBe("Code Reviewer");
    expect(restored.get("coding")?.backend).toEqual({ type: "cli", driverId: "opencode" });

    // Deleting an overridden built-in role restores the built-in default
    const deleteBuiltinOverride = restored.delete("coding");
    expect(deleteBuiltinOverride).toEqual({ deleted: true, restoredBuiltin: true });
    expect(restored.get("coding")?.backend).toEqual({ type: "builtin" });

    // Deleting an un-customized built-in role is rejected
    expect(() => restored.delete("coding")).toThrowError(
      expect.objectContaining({ code: SUBAGENT_ROLE_ERRORS.CANNOT_DELETE_BUILTIN }),
    );

    // Deleting a custom role removes it completely
    expect(restored.delete("reviewer")).toEqual({ deleted: true, restoredBuiltin: false });
    expect(restored.get("reviewer")).toBeNull();
  });

  it("returns defensive clones so external mutations cannot corrupt registry state", () => {
    const registry = new SubagentRoleRegistry();
    const role = registry.get("research")!;
    role.name = "Mutated";
    role.toolFilter?.push("exec_command");

    const fresh = registry.get("research")!;
    expect(fresh.name).not.toBe("Mutated");
    expect(fresh.toolFilter).not.toContain("exec_command");
  });

  it("persists and reloads subagent_roles customizations via PreferencesManager", () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "hana-subagent-roles-"));
    const userDir = path.join(tmpRoot, "user");
    const agentsDir = path.join(tmpRoot, "agents");
    fs.mkdirSync(userDir, { recursive: true });
    fs.mkdirSync(agentsDir, { recursive: true });

    try {
      const prefs = new PreferencesManager({ userDir, agentsDir });
      expect(Object.keys(prefs.getSubagentRoleCustomizations())).toEqual([]);

      const registry = new SubagentRoleRegistry();
      registry.upsert({
        id: "qa",
        name: "QA Runner",
        description: "Runs verification suites",
        systemPrompt: "Verify changes thoroughly.",
        access: "read",
        toolFilter: ["read_file"],
        builtinFilter: null,
        anchorStrategy: "parallel",
        backend: { type: "builtin" },
      });
      prefs.setSubagentRoleCustomizations(registry.exportCustomizations());

      const reloadedPrefs = new PreferencesManager({ userDir, agentsDir });
      const reloadedRegistry = new SubagentRoleRegistry({
        customizations: reloadedPrefs.getSubagentRoleCustomizations(),
      });
      expect(reloadedRegistry.get("qa")).toMatchObject({
        id: "qa",
        name: "QA Runner",
        builtin: false,
      });

      // Clearing customizations removes subagent_roles cleanly
      reloadedPrefs.setSubagentRoleCustomizations({});
      const clearedPrefs = new PreferencesManager({ userDir, agentsDir });
      expect(Object.keys(clearedPrefs.getSubagentRoleCustomizations())).toEqual([]);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
