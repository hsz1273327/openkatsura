import { describe, expect, it, vi } from "vitest";
import {
  SUBAGENT_BACKEND_ERRORS,
  SubagentBackendRegistry,
  type SubagentExecutionBackend,
  type SubagentExecutionInput,
  type SubagentExecutionResult,
  type SubagentProgressEvent,
  type SubagentProgressListener,
} from "../core/subagent/execution-backend.ts";
import { SubagentRoleRegistry } from "../core/subagent/role-profiles.ts";

describe("SubagentExecutionBackend contract and SubagentBackendRegistry", () => {
  it("dispatches builtin and cli role profiles to matching registered backends and forwards progress events", async () => {
    const roles = new SubagentRoleRegistry();
    const registry = new SubagentBackendRegistry();
    const events: SubagentProgressEvent[] = [];

    const builtinBackend: SubagentExecutionBackend = {
      id: "builtin-isolated",
      type: "builtin",
      supports: (role) => role.backend.type === "builtin",
      execute: vi.fn(
        async (
          input: SubagentExecutionInput,
          onProgress?: SubagentProgressListener,
        ): Promise<SubagentExecutionResult> => {
          onProgress?.({
            type: "started",
            taskId: input.taskId || "t-1",
            roleId: input.role.id,
            anchorKey: input.anchorKey,
            timestamp: new Date().toISOString(),
          });
          onProgress?.({
            type: "status",
            taskId: input.taskId || "t-1",
            message: "Analyzing codebase",
            timestamp: new Date().toISOString(),
          });
          const result: SubagentExecutionResult = {
            status: "completed",
            summary: `Completed ${input.role.id} task`,
            artifacts: [
              {
                kind: "text",
                label: "Summary",
                content: "All checks passed",
              },
            ],
            durationMs: 42,
          };
          onProgress?.({
            type: "completed",
            taskId: input.taskId || "t-1",
            summary: result.summary,
            timestamp: new Date().toISOString(),
          });
          return result;
        },
      ),
    };

    const cliBackend: SubagentExecutionBackend = {
      id: "cli:opencode",
      type: "cli",
      driverId: "opencode",
      supports: (role) => role.backend.type === "cli" && role.backend.driverId === "opencode",
      execute: vi.fn(
        async (input: SubagentExecutionInput): Promise<SubagentExecutionResult> => ({
          status: "completed",
          summary: `CLI opencode ran in ${input.cwd}`,
          artifacts: [{ kind: "diff", label: "git diff", content: "+const x = 1;" }],
        }),
      ),
    };

    registry.register(builtinBackend);
    registry.register(cliBackend);

    const researchRole = roles.get("research")!;
    const resolvedBuiltin = registry.resolveForRole(researchRole);
    expect(resolvedBuiltin.id).toBe("builtin-isolated");

    const builtinRes = await registry.execute(
      {
        taskId: "t-research",
        role: researchRole,
        prompt: "Inspect AnchorQueueScheduler",
        cwd: "/repo/openkatsura",
        anchorKey: "parallel",
        timeoutMs: 60_000,
        approvalSessionPath: "/tmp/parent.jsonl",
      },
      (ev) => events.push(ev),
    );

    expect(builtinRes.status).toBe("completed");
    expect(builtinRes.artifacts).toHaveLength(1);
    expect(events.map((e) => e.type)).toEqual(["started", "status", "completed"]);

    const cliCodingRole = roles.upsert({
      ...roles.get("coding")!,
      backend: { type: "cli", driverId: "opencode" },
    });
    const cliRes = await registry.execute({
      taskId: "t-coding",
      role: cliCodingRole,
      prompt: "Implement feature",
      cwd: "/repo/openkatsura",
      anchorKey: "git:/repo/openkatsura",
    });

    expect(cliRes.summary).toBe("CLI opencode ran in /repo/openkatsura");
    expect(cliRes.artifacts[0]?.kind).toBe("diff");
  });

  it("throws typed errors when no backend matches, when registering duplicate ids, or when backend shape/normalization is invalid", () => {
    const roles = new SubagentRoleRegistry();
    const registry = new SubagentBackendRegistry();

    const cliRole = roles.upsert({
      id: "claude-code",
      name: "Claude Code",
      description: "External CLI",
      systemPrompt: "Prompt",
      access: "write",
      anchorStrategy: "git-repo",
      backend: { type: "cli", driverId: "claude-code" },
    });

    expect(() => registry.resolveForRole(cliRole)).toThrowError(
      expect.objectContaining({ code: SUBAGENT_BACKEND_ERRORS.BACKEND_NOT_FOUND }),
    );

    expect(() =>
      registry.register({
        id: " untrimmed-id ",
        type: "builtin",
        supports: () => true,
        execute: async () => ({ status: "completed", summary: "ok", artifacts: [] }),
      }),
    ).toThrowError(expect.objectContaining({ code: SUBAGENT_BACKEND_ERRORS.INVALID_BACKEND }));

    expect(() =>
      registry.register({
        id: "cli:untrimmed-driver",
        type: "cli",
        driverId: " opencode ",
        supports: () => true,
        execute: async () => ({ status: "completed", summary: "ok", artifacts: [] }),
      }),
    ).toThrowError(expect.objectContaining({ code: SUBAGENT_BACKEND_ERRORS.INVALID_BACKEND }));

    expect(() =>
      registry.register({
        id: "bad-type",
        type: "unknown",
        supports: () => true,
        execute: async () => ({ status: "completed", summary: "ok", artifacts: [] }),
      } as unknown as SubagentExecutionBackend),
    ).toThrowError(expect.objectContaining({ code: SUBAGENT_BACKEND_ERRORS.INVALID_BACKEND }));

    expect(() =>
      registry.register({
        id: "bad-cli",
        type: "cli",
        supports: () => true,
        execute: async () => ({ status: "completed", summary: "ok", artifacts: [] }),
      } as unknown as SubagentExecutionBackend),
    ).toThrowError(expect.objectContaining({ code: SUBAGENT_BACKEND_ERRORS.INVALID_BACKEND }));

    expect(() =>
      registry.register({
        id: "missing-methods",
        type: "builtin",
      } as unknown as SubagentExecutionBackend),
    ).toThrowError(expect.objectContaining({ code: SUBAGENT_BACKEND_ERRORS.INVALID_BACKEND }));

    const backend: SubagentExecutionBackend = {
      id: "builtin",
      type: "builtin",
      supports: (r) => r.backend.type === "builtin",
      execute: async () => ({ status: "completed", summary: "ok", artifacts: [] }),
    };
    registry.register(backend);
    expect(() => registry.register(backend)).toThrowError(
      expect.objectContaining({ code: SUBAGENT_BACKEND_ERRORS.DUPLICATE_BACKEND }),
    );
  });
});
