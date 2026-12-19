/**
 * Swarm Manager (`core/swarm/manager.ts`)
 *
 * Central lifecycle manager for all active and persisted Swarms in OpenKatsura.
 * Bridges `SwarmBoard`, `SwarmRoster`, and `SwarmWorkerRuntime` to the server's
 * REST API, WebSocket `app_event` stream, and Coordinator `swarm` tool.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { GitWorktreeService } from "../git/worktree-service.ts";
import type {
  AnchorQueueScheduler,
  SubagentBackendRegistry,
  SubagentExecutionArtifact,
  SubagentProgressEvent,
  SubagentRoleRegistry,
} from "../subagent/index.ts";
import { SwarmBoard, type AppendSwarmMessageInput, type ListSwarmMessagesOptions } from "./board.ts";
import { validateSwarmId } from "./mention-parser.ts";
import { SwarmRoster } from "./roster.ts";
import type {
  SwarmGuardrailsConfig,
  SwarmMember,
  SwarmMessage,
  SwarmRosterEvent,
  SwarmRosterSnapshot,
  SwarmRouteOutcome,
} from "./types.ts";
import {
  SwarmWorkerRuntime,
  type KillSwarmWorkerOptions,
  type KillSwarmWorkerResult,
  type ManagedSwarmWorktree,
  type SpawnSwarmWorkerInput,
  type SpawnSwarmWorkerResult,
  type SwarmRuntimeEvent,
} from "./worker-runtime.ts";

export interface SwarmArtifactTimelineEntry {
  seq: number;
  workerName: string;
  taskId: string | null;
  createdAt: string;
  artifact: SubagentExecutionArtifact;
}

export interface SwarmSummary {
  swarmId: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  totalTurnsUsed: number;
  memberCounts: {
    total: number;
    working: number;
    waiting: number;
    stopped: number;
    killed: number;
  };
  messageCount: number;
  activeWorkers: string[];
  pendingWakeups: number;
}

export interface SwarmSnapshot {
  swarmId: string;
  title: string;
  roster: SwarmRosterSnapshot;
  messages: SwarmMessage[];
  artifacts: SwarmArtifactTimelineEntry[];
  managedWorktrees: ManagedSwarmWorktree[];
  activeWorkers: string[];
  pendingWakeups: number;
}

export interface CreateOrGetSwarmInput {
  swarmId?: string | null;
  title?: string;
  cwd?: string | null;
  sessionId?: string | null;
  sessionPath?: string | null;
  approvalSessionPath?: string | null;
  agentId?: string | null;
  coordinatorModel?: string | null;
  guardrails?: Partial<SwarmGuardrailsConfig>;
}

export interface SwitchWorkerModelInput {
  model?: string | null;
  roleProfileId?: string | null;
  reason?: string;
}

export type SwarmStreamEvent =
  | {
      type: "swarm_created";
      swarmId: string;
      title: string;
      sessionPath: string | null;
      timestamp: string;
    }
  | {
      type: "swarm_title_changed";
      swarmId: string;
      title: string;
      timestamp: string;
    }
  | {
      type: "swarm_board_message";
      swarmId: string;
      message: SwarmMessage;
      timestamp: string;
    }
  | {
      type: "swarm_roster_event";
      swarmId: string;
      event: SwarmRosterEvent;
      member: SwarmMember | null;
      timestamp: string;
    }
  | {
      type: "swarm_runtime_event";
      swarmId: string;
      event: SwarmRuntimeEvent;
      timestamp: string;
    }
  | {
      type: "swarm_worker_progress";
      swarmId: string;
      workerName: string;
      event: SubagentProgressEvent;
      timestamp: string;
    }
  | {
      type: "swarm_disposed";
      swarmId: string;
      timestamp: string;
    };

export interface SwarmManagerOptions {
  /** Base data directory (e.g. hanakoHome). Swarms persist under `<baseDir>/swarms/<swarmId>/`. */
  baseDir?: string | null;
  roleRegistry: SubagentRoleRegistry;
  backendRegistry: SubagentBackendRegistry;
  scheduler: AnchorQueueScheduler;
  worktreeService?: GitWorktreeService | null;
  defaultGuardrails?: Partial<SwarmGuardrailsConfig>;
  onEvent?: (event: SwarmStreamEvent) => void;
  now?: () => Date;
}

interface ManagedSwarmEntry {
  runtime: SwarmWorkerRuntime;
  unsubBoard: () => void;
  unsubRoster: () => void;
  sessionPath: string | null;
}

function nonEmpty(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function generateSwarmId(): string {
  return `swarm-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`;
}

function extractArtifactsFromBoard(messages: SwarmMessage[]): SwarmArtifactTimelineEntry[] {
  const timeline: SwarmArtifactTimelineEntry[] = [];
  for (const msg of messages) {
    const rawArtifacts = msg.metadata?.artifacts;
    if (!Array.isArray(rawArtifacts)) continue;
    const taskId = typeof msg.metadata?.taskId === "string" ? msg.metadata.taskId : null;
    for (const item of rawArtifacts) {
      if (!item || typeof item !== "object") continue;
      const art = item as Partial<SubagentExecutionArtifact>;
      if (typeof art.kind !== "string" || typeof art.label !== "string") continue;
      timeline.push({
        seq: msg.seq,
        workerName: msg.author,
        taskId,
        createdAt: msg.createdAt,
        artifact: {
          kind: art.kind,
          label: art.label,
          ...(art.path !== undefined ? { path: art.path } : {}),
          ...(art.content !== undefined ? { content: art.content } : {}),
          ...(art.mimeType !== undefined ? { mimeType: art.mimeType } : {}),
          ...(art.metadata ? { metadata: art.metadata } : {}),
        },
      });
    }
  }
  return timeline;
}

export class SwarmManager {
  private readonly baseDir: string | null;
  private readonly roleRegistry: SubagentRoleRegistry;
  private readonly backendRegistry: SubagentBackendRegistry;
  private readonly scheduler: AnchorQueueScheduler;
  private readonly worktreeService: GitWorktreeService | null;
  private readonly defaultGuardrails?: Partial<SwarmGuardrailsConfig>;
  private readonly onEvent?: (event: SwarmStreamEvent) => void;
  private readonly now: () => Date;

  private readonly swarms = new Map<string, ManagedSwarmEntry>();
  private readonly listeners = new Set<(event: SwarmStreamEvent) => void>();

  constructor(options: SwarmManagerOptions) {
    this.baseDir = nonEmpty(options.baseDir) ? path.resolve(String(options.baseDir)) : null;
    this.roleRegistry = options.roleRegistry;
    this.backendRegistry = options.backendRegistry;
    this.scheduler = options.scheduler;
    this.worktreeService = options.worktreeService ?? null;
    this.defaultGuardrails = options.defaultGuardrails;
    this.onEvent = options.onEvent;
    this.now = options.now || (() => new Date());
  }

  subscribe(listener: (event: SwarmStreamEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  createOrGetSwarm(input: CreateOrGetSwarmInput = {}): SwarmWorkerRuntime {
    const swarmId = nonEmpty(input.swarmId)
      ? validateSwarmId(String(input.swarmId))
      : generateSwarmId();

    const existing = this.swarms.get(swarmId);
    if (existing) {
      if (nonEmpty(input.title) && !existing.runtime.roster.getTitle()) {
        existing.runtime.roster.setTitle(String(input.title));
      }
      return existing.runtime;
    }

    const board = new SwarmBoard({
      swarmId,
      baseDir: this.baseDir,
      maxMessages: input.guardrails?.maxBoardMessages ?? this.defaultGuardrails?.maxBoardMessages,
      now: this.now,
    });
    const roster = new SwarmRoster({
      swarmId,
      baseDir: this.baseDir,
      title: input.title,
      coordinatorModel: input.coordinatorModel ?? null,
      defaultMaxTurnsPerWorker:
        input.guardrails?.maxTurnsPerWorker ?? this.defaultGuardrails?.maxTurnsPerWorker,
      now: this.now,
    });

    const runtime = new SwarmWorkerRuntime({
      board,
      roster,
      roleRegistry: this.roleRegistry,
      backendRegistry: this.backendRegistry,
      scheduler: this.scheduler,
      worktreeService: this.worktreeService,
      defaultCwd: input.cwd ?? null,
      guardrails: {
        ...(this.defaultGuardrails || {}),
        ...(input.guardrails || {}),
      },
      parentSessionId: input.sessionId ?? null,
      parentSessionPath: input.sessionPath ?? null,
      approvalSessionPath: input.approvalSessionPath ?? input.sessionPath ?? null,
      agentId: input.agentId ?? null,
      now: this.now,
      onEvent: (event) => {
        this.emit({
          type: "swarm_runtime_event",
          swarmId,
          event,
          timestamp: event.timestamp,
        });
      },
      onProgress: (workerName, event) => {
        this.emit({
          type: "swarm_worker_progress",
          swarmId,
          workerName,
          event,
          timestamp: event.timestamp,
        });
      },
    });

    const unsubBoard = board.subscribe((message) => {
      this.emit({
        type: "swarm_board_message",
        swarmId,
        message,
        timestamp: message.createdAt,
      });
    });

    const unsubRoster = roster.subscribe((event) => {
      if (event.type === "title_changed") {
        this.emit({
          type: "swarm_title_changed",
          swarmId,
          title: event.title || "",
          timestamp: event.timestamp,
        });
      }
      this.emit({
        type: "swarm_roster_event",
        swarmId,
        event,
        member: event.memberName ? roster.get(event.memberName) : null,
        timestamp: event.timestamp,
      });
    });

    this.swarms.set(swarmId, {
      runtime,
      unsubBoard,
      unsubRoster,
      sessionPath: nonEmpty(input.sessionPath),
    });

    this.emit({
      type: "swarm_created",
      swarmId,
      title: roster.getTitle(),
      sessionPath: nonEmpty(input.sessionPath),
      timestamp: this.now().toISOString(),
    });

    return runtime;
  }

  getSwarm(swarmId: string): SwarmWorkerRuntime | null {
    const normalized = validateSwarmId(swarmId);
    const active = this.swarms.get(normalized);
    if (active) return active.runtime;

    // Lazy-hydrate persisted swarm from disk if present
    if (this.baseDir) {
      const rosterPath = path.join(this.baseDir, "swarms", normalized, "roster.json");
      if (fs.existsSync(rosterPath)) {
        return this.createOrGetSwarm({ swarmId: normalized });
      }
    }
    return null;
  }

  listSwarms(): SwarmSummary[] {
    this.discoverPersistedSwarms();
    const summaries: SwarmSummary[] = [];
    for (const { runtime } of this.swarms.values()) {
      summaries.push(this.buildSummary(runtime));
    }
    summaries.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
    return summaries;
  }

  getSwarmSnapshot(swarmId: string, opts: ListSwarmMessagesOptions = {}): SwarmSnapshot | null {
    const runtime = this.getSwarm(swarmId);
    if (!runtime) return null;
    const allMessages = runtime.board.list();
    const filteredMessages =
      opts.afterSeq !== undefined || opts.limit !== undefined || opts.author || opts.kind
        ? runtime.board.list(opts)
        : allMessages;

    return {
      swarmId: runtime.swarmId,
      title: runtime.roster.getTitle(),
      roster: runtime.roster.snapshot(),
      messages: filteredMessages,
      artifacts: extractArtifactsFromBoard(allMessages),
      managedWorktrees: runtime.listManagedWorktrees(),
      activeWorkers: runtime.getActiveWorkerNames(),
      pendingWakeups: runtime.router.getPendingCount(),
    };
  }

  setTitle(swarmId: string, title: string): string {
    const runtime = this.requireSwarm(swarmId);
    return runtime.roster.setTitle(title);
  }

  async addWorker(swarmId: string, input: SpawnSwarmWorkerInput): Promise<SpawnSwarmWorkerResult> {
    const runtime = this.requireSwarm(swarmId);
    return await runtime.spawnWorker(input);
  }

  postMessage(swarmId: string, input: AppendSwarmMessageInput): SwarmRouteOutcome {
    const runtime = this.requireSwarm(swarmId);
    return runtime.postMessage(input);
  }

  switchWorkerModel(
    swarmId: string,
    workerName: string,
    input: SwitchWorkerModelInput,
  ): SwarmMember {
    const runtime = this.requireSwarm(swarmId);
    const model = nonEmpty(input.model);
    if (!model) {
      throw new Error("A non-empty model name is required to switch worker model.");
    }
    const updated = runtime.roster.setModel(workerName, model);
    const reasonSuffix = nonEmpty(input.reason) ? ` (${nonEmpty(input.reason)})` : "";
    runtime.board.append({
      author: "system",
      kind: "system",
      content: `Switched worker "${updated.name}" model to "${model}"${reasonSuffix}.`,
      metadata: {
        action: "model_switch",
        workerName: updated.name,
        model,
        ...(nonEmpty(input.reason) ? { reason: nonEmpty(input.reason) } : {}),
      },
    });
    return updated;
  }

  async stopWorker(swarmId: string, workerName: string, reason?: string): Promise<SwarmMember> {
    const runtime = this.requireSwarm(swarmId);
    const member = await runtime.stopWorker(workerName, reason);
    runtime.board.append({
      author: "system",
      kind: "status",
      content: `Worker "${member.name}" paused/stopped${nonEmpty(reason) ? `: ${nonEmpty(reason)}` : "."}`,
      metadata: {
        action: "worker_stopped",
        workerName: member.name,
        ...(nonEmpty(reason) ? { reason: nonEmpty(reason) } : {}),
      },
    });
    return member;
  }

  async killWorker(
    swarmId: string,
    workerName: string,
    options: KillSwarmWorkerOptions = {},
  ): Promise<KillSwarmWorkerResult> {
    const runtime = this.requireSwarm(swarmId);
    const result = await runtime.killWorker(workerName, options);
    runtime.board.append({
      author: "system",
      kind: "status",
      content: `Worker "${result.member.name}" permanently killed${nonEmpty(options.reason) ? `: ${nonEmpty(options.reason)}` : "."}`,
      metadata: {
        action: "worker_killed",
        workerName: result.member.name,
        worktreeRemoved: result.worktreeRemoved,
        deletedBranch: result.deletedBranch,
        ...(nonEmpty(options.reason) ? { reason: nonEmpty(options.reason) } : {}),
      },
    });
    return result;
  }

  async disposeSwarm(
    swarmId: string,
    options: { cleanupWorktrees?: boolean; deleteBranches?: boolean } = {},
  ): Promise<boolean> {
    const normalized = validateSwarmId(swarmId);
    const entry = this.swarms.get(normalized);
    if (!entry) return false;
    entry.unsubBoard();
    entry.unsubRoster();
    await entry.runtime.dispose(options);
    this.swarms.delete(normalized);
    this.emit({
      type: "swarm_disposed",
      swarmId: normalized,
      timestamp: this.now().toISOString(),
    });
    return true;
  }

  async disposeAll(options: { cleanupWorktrees?: boolean; deleteBranches?: boolean } = {}): Promise<void> {
    for (const swarmId of [...this.swarms.keys()]) {
      await this.disposeSwarm(swarmId, options);
    }
  }

  private requireSwarm(swarmId: string): SwarmWorkerRuntime {
    const runtime = this.getSwarm(swarmId);
    if (!runtime) {
      throw new Error(`Swarm "${swarmId}" not found.`);
    }
    return runtime;
  }

  private discoverPersistedSwarms(): void {
    if (!this.baseDir) return;
    const swarmsDir = path.join(this.baseDir, "swarms");
    if (!fs.existsSync(swarmsDir)) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(swarmsDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const dirent of entries) {
      if (!dirent.isDirectory()) continue;
      if (this.swarms.has(dirent.name)) continue;
      const rosterPath = path.join(swarmsDir, dirent.name, "roster.json");
      if (!fs.existsSync(rosterPath)) continue;
      try {
        this.createOrGetSwarm({ swarmId: dirent.name });
      } catch {
        // Skip invalid or corrupted swarm directories
      }
    }
  }

  private buildSummary(runtime: SwarmWorkerRuntime): SwarmSummary {
    const snap = runtime.roster.snapshot();
    const counts = { total: 0, working: 0, waiting: 0, stopped: 0, killed: 0 };
    for (const member of snap.members) {
      if (member.role !== "worker") continue;
      counts.total += 1;
      counts[member.state] += 1;
    }
    return {
      swarmId: snap.swarmId,
      title: snap.title,
      createdAt: snap.createdAt,
      updatedAt: snap.updatedAt,
      totalTurnsUsed: snap.totalTurnsUsed,
      memberCounts: counts,
      messageCount: runtime.board.list().length,
      activeWorkers: runtime.getActiveWorkerNames(),
      pendingWakeups: runtime.router.getPendingCount(),
    };
  }

  private emit(event: SwarmStreamEvent): void {
    try {
      this.onEvent?.(event);
    } catch {
      // Non-fatal
    }
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch {
        // Non-fatal
      }
    }
  }
}
