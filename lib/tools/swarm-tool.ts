/**
 * Coordinator `swarm` tool (`lib/tools/swarm-tool.ts`)
 *
 * Exposes Swarm Multi-Subagent Collaboration actions (`status`, `add`, `post`,
 * `model`, `stop`, `kill`, `title`) to Coordinator sessions in Engineering Mode.
 */
import crypto from "node:crypto";
import { Type } from "../pi-sdk/index.ts";
import { SWARM_COORDINATOR_NAME, type SwarmManager, type SwarmWorkspaceMode } from "../../core/swarm/index.ts";
import { getToolSessionPath } from "./tool-session.ts";

export interface SwarmToolDeps {
  getSwarmManager: () => SwarmManager | null | undefined;
  getSessionIdForPath?: (sessionPath: string) => string | null | undefined;
  getCwd?: () => string | null | undefined;
  getAgentId?: () => string | null | undefined;
  getCoordinatorModel?: () => string | null | undefined;
}

interface SwarmToolParams {
  action: "status" | "add" | "post" | "model" | "stop" | "kill" | "title";
  swarm_id?: string;
  name?: string;
  brief?: string;
  content?: string;
  title?: string;
  role_profile?: string;
  model?: string;
  workspace_mode?: SwarmWorkspaceMode;
  workspace_path?: string;
  max_turns?: number;
  auto_wake?: boolean;
  reply_to_seq?: number;
  delete_branch?: boolean;
  reason?: string;
  limit?: number;
}

function textOrNull(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

export interface SwarmToolResult {
  isError?: boolean;
  content: Array<{ type: "text"; text: string }>;
  details: Record<string, unknown>;
}

function swarmToolError(text: string, errorCode: string, details: Record<string, unknown> = {}): SwarmToolResult {
  return {
    isError: true,
    content: [{ type: "text", text }],
    details: { errorCode, ...details },
  };
}

function deriveSwarmId(explicitId: string | null, sessionId: string | null, sessionPath: string | null): string {
  if (explicitId) return explicitId;
  if (sessionId) {
    const cleaned = sessionId.replace(/[^a-zA-Z0-9._-]/g, "-").slice(0, 48);
    if (cleaned) return `session-${cleaned}`;
  }
  if (sessionPath) {
    const hash = crypto.createHash("sha256").update(sessionPath).digest("hex").slice(0, 12);
    return `session-${hash}`;
  }
  return "default-swarm";
}

export function createSwarmTool(deps: SwarmToolDeps) {
  return {
    name: "swarm",
    label: "Swarm Collaboration",
    description:
      "Coordinate a multi-subagent Swarm on a shared message board. " +
      "Actions: `status` (inspect roster & recent board posts), `add` (spawn a named worker with role profile and optional git worktree isolation), " +
      "`post` (post a coordinator message with @mentions to wake workers), `model` (switch a waiting/stopped worker's model), " +
      "`stop` (pause a running worker and release its anchor lock), `kill` (permanently terminate a worker and clean up its worktree), " +
      "`title` (set the swarm title).",
    parameters: Type.Object({
      action: Type.Union(
        [
          Type.Literal("status"),
          Type.Literal("add"),
          Type.Literal("post"),
          Type.Literal("model"),
          Type.Literal("stop"),
          Type.Literal("kill"),
          Type.Literal("title"),
        ],
        { description: "Swarm action to perform." },
      ),
      swarm_id: Type.Optional(
        Type.String({ description: "Optional swarm identifier. Defaults to the current session's swarm." }),
      ),
      name: Type.Optional(
        Type.String({ description: "Worker roster name (lowercase a-z, 0-9, -, _). Required for add/model/stop/kill." }),
      ),
      brief: Type.Optional(
        Type.String({ description: "Initial assignment brief for `add`. Posted publicly on the board." }),
      ),
      content: Type.Optional(
        Type.String({ description: "Board message content for `post`. Use @<name> or @all to wake workers." }),
      ),
      title: Type.Optional(
        Type.String({ description: "Swarm display title for `title` (or initial title on first action)." }),
      ),
      role_profile: Type.Optional(
        Type.String({ description: "Subagent role profile id for `add` (e.g. research, coding, browser, or custom CLI role)." }),
      ),
      model: Type.Optional(
        Type.String({ description: "Model override for `add` or target model for `model` switch." }),
      ),
      workspace_mode: Type.Optional(
        Type.Union(
          [Type.Literal("inherit"), Type.Literal("share"), Type.Literal("branch")],
          { description: "Workspace isolation mode for `add`: inherit (shared repo), share/branch (isolated git worktree)." },
        ),
      ),
      workspace_path: Type.Optional(
        Type.String({ description: "Optional explicit workspace directory path for `add`." }),
      ),
      max_turns: Type.Optional(
        Type.Number({ description: "Optional per-worker turn budget for `add`." }),
      ),
      auto_wake: Type.Optional(
        Type.Boolean({ description: "Whether `add` posts the brief immediately to wake the worker (default true)." }),
      ),
      reply_to_seq: Type.Optional(
        Type.Number({ description: "Optional board message sequence number being replied to in `post`." }),
      ),
      delete_branch: Type.Optional(
        Type.Boolean({ description: "For `kill`, whether to also delete the worker's temporary git worktree branch." }),
      ),
      reason: Type.Optional(
        Type.String({ description: "Optional human-readable reason for `model`, `stop`, or `kill`." }),
      ),
      limit: Type.Optional(
        Type.Number({ description: "Maximum number of recent board messages to return for `status` (default 20)." }),
      ),
    }),
    sessionPermission: {
      resolveInvocation: (params: Partial<SwarmToolParams> | undefined) => {
        const action = textOrNull(params?.action) || "status";
        return {
          action,
          kind: action === "status" ? "read" : "routine",
          capability: `swarm.${action}`,
          ...(textOrNull(params?.name)
            ? { target: { type: "swarm_worker", id: textOrNull(params?.name)! } }
            : {}),
        };
      },
    },
    execute: async (
      _toolCallId: string,
      params: SwarmToolParams,
      _signal: AbortSignal | undefined,
      _onUpdate: unknown,
      ctx: unknown,
    ): Promise<SwarmToolResult> => {
      const manager = deps.getSwarmManager?.();
      if (!manager) {
        return swarmToolError("SwarmManager is unavailable in this runtime.", "SWARM_UNAVAILABLE");
      }

      const sessionPath = getToolSessionPath(ctx);
      const sessionId = sessionPath ? textOrNull(deps.getSessionIdForPath?.(sessionPath)) : null;
      const swarmId = deriveSwarmId(textOrNull(params.swarm_id), sessionId, sessionPath);

      try {
        const runtime = manager.createOrGetSwarm({
          swarmId,
          title: textOrNull(params.title) || undefined,
          cwd: textOrNull(deps.getCwd?.()),
          sessionId,
          sessionPath,
          approvalSessionPath: sessionPath,
          agentId: textOrNull(deps.getAgentId?.()),
          coordinatorModel: textOrNull(deps.getCoordinatorModel?.()),
        });

        switch (params.action) {
          case "status": {
            const limit = typeof params.limit === "number" && params.limit > 0 ? Math.min(200, Math.floor(params.limit)) : 20;
            const snapshot = manager.getSwarmSnapshot(runtime.swarmId, { limit });
            return {
              content: [
                {
                  type: "text",
                  text: JSON.stringify(snapshot, null, 2),
                },
              ],
              details: { action: "status", swarmId: runtime.swarmId, snapshot },
            };
          }

          case "title": {
            const title = textOrNull(params.title);
            if (!title) {
              return swarmToolError("`title` is required for action \"title\".", "SWARM_TITLE_REQUIRED");
            }
            const updated = manager.setTitle(runtime.swarmId, title);
            return {
              content: [{ type: "text", text: `Swarm "${runtime.swarmId}" title updated to "${updated}".` }],
              details: { action: "title", swarmId: runtime.swarmId, title: updated },
            };
          }

          case "add": {
            const name = textOrNull(params.name);
            const brief = textOrNull(params.brief);
            if (!name || !brief) {
              return swarmToolError(
                "`name` and `brief` are required for action \"add\".",
                "SWARM_ADD_ARGS_REQUIRED",
              );
            }
            const spawned = await manager.addWorker(runtime.swarmId, {
              name,
              brief,
              roleProfileId: textOrNull(params.role_profile),
              model: textOrNull(params.model),
              workspaceMode: params.workspace_mode || "inherit",
              workspacePath: textOrNull(params.workspace_path),
              maxTurns: typeof params.max_turns === "number" ? params.max_turns : undefined,
              autoWake: params.auto_wake,
            });
            return {
              content: [
                {
                  type: "text",
                  text: JSON.stringify(
                    {
                      swarmId: runtime.swarmId,
                      worker: spawned.member,
                      role: spawned.role.id,
                      backendId: spawned.backendId,
                      worktree: spawned.worktree,
                      briefSeq: spawned.briefMessage?.seq ?? null,
                    },
                    null,
                    2,
                  ),
                },
              ],
              details: { action: "add", swarmId: runtime.swarmId, spawned },
            };
          }

          case "post": {
            const content = textOrNull(params.content);
            if (!content) {
              return swarmToolError("`content` is required for action \"post\".", "SWARM_POST_CONTENT_REQUIRED");
            }
            const outcome = manager.postMessage(runtime.swarmId, {
              author: SWARM_COORDINATOR_NAME,
              kind: "post",
              content,
              replyToSeq: typeof params.reply_to_seq === "number" ? params.reply_to_seq : null,
            });
            return {
              content: [
                {
                  type: "text",
                  text: JSON.stringify(
                    {
                      swarmId: runtime.swarmId,
                      seq: outcome.message.seq,
                      dispatched: outcome.dispatched.map((d) => d.targetName),
                      queued: outcome.queued,
                      blocked: outcome.blocked,
                      unknownMentions: outcome.unknownMentions,
                    },
                    null,
                    2,
                  ),
                },
              ],
              details: { action: "post", swarmId: runtime.swarmId, outcome },
            };
          }

          case "model": {
            const name = textOrNull(params.name);
            const model = textOrNull(params.model);
            if (!name || !model) {
              return swarmToolError(
                "`name` and `model` are required for action \"model\".",
                "SWARM_MODEL_ARGS_REQUIRED",
              );
            }
            const member = manager.switchWorkerModel(runtime.swarmId, name, {
              model,
              roleProfileId: textOrNull(params.role_profile),
              reason: textOrNull(params.reason) || undefined,
            });
            return {
              content: [
                {
                  type: "text",
                  text: `Switched worker "${member.name}" model to "${member.model}".`,
                },
              ],
              details: { action: "model", swarmId: runtime.swarmId, member },
            };
          }

          case "stop": {
            const name = textOrNull(params.name);
            if (!name) {
              return swarmToolError("`name` is required for action \"stop\".", "SWARM_STOP_NAME_REQUIRED");
            }
            const member = await manager.stopWorker(runtime.swarmId, name, textOrNull(params.reason) || undefined);
            return {
              content: [
                {
                  type: "text",
                  text: `Worker "${member.name}" is now stopped (mention @${member.name} to revive).`,
                },
              ],
              details: { action: "stop", swarmId: runtime.swarmId, member },
            };
          }

          case "kill": {
            const name = textOrNull(params.name);
            if (!name) {
              return swarmToolError("`name` is required for action \"kill\".", "SWARM_KILL_NAME_REQUIRED");
            }
            const killed = await manager.killWorker(runtime.swarmId, name, {
              deleteBranch: params.delete_branch === true,
              reason: textOrNull(params.reason) || undefined,
            });
            return {
              content: [
                {
                  type: "text",
                  text: JSON.stringify(
                    {
                      swarmId: runtime.swarmId,
                      worker: killed.member.name,
                      state: killed.member.state,
                      worktreeRemoved: killed.worktreeRemoved,
                      deletedBranch: killed.deletedBranch,
                    },
                    null,
                    2,
                  ),
                },
              ],
              details: { action: "kill", swarmId: runtime.swarmId, killed },
            };
          }

          default:
            return swarmToolError(`Unsupported swarm action "${String(params.action)}".`, "SWARM_INVALID_ACTION");
        }
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        return swarmToolError(message, "SWARM_EXECUTION_ERROR", { action: params.action, swarmId });
      }
    },
  };
}
