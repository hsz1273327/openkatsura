import fs from "fs";
import path from "path";
import {
  SWARM_COORDINATOR_NAME,
  validateSwarmId,
  validateWorkerName,
} from "./mention-parser.ts";
import {
  DEFAULT_SWARM_GUARDRAILS,
  type SwarmMember,
  type SwarmMemberRole,
  type SwarmMemberState,
  type SwarmRosterEvent,
  type SwarmRosterSnapshot,
  type SwarmWorkspaceMode,
} from "./types.ts";

export interface SwarmRosterOptions {
  swarmId: string;
  /** Optional root directory (e.g. hanakoHome). When omitted, roster runs in-memory only. */
  baseDir?: string | null;
  title?: string;
  coordinatorModel?: string | null;
  coordinatorBackendId?: string | null;
  defaultMaxTurnsPerWorker?: number;
  now?: () => Date;
}

export interface AddSwarmWorkerInput {
  name: string;
  brief: string;
  roleProfileId?: string | null;
  model?: string | null;
  backendId?: string | null;
  workspaceMode?: SwarmWorkspaceMode;
  workspacePath?: string | null;
  ownerName?: string;
  maxTurns?: number;
  initialState?: "waiting" | "working";
  metadata?: Record<string, unknown>;
}

export interface ListSwarmMembersFilter {
  state?: SwarmMemberState;
  role?: SwarmMemberRole;
  ownerName?: string;
  excludeKilled?: boolean;
}

export type SwarmRosterListener = (event: SwarmRosterEvent) => void;

const VALID_STATES = new Set<SwarmMemberState>(["waiting", "working", "stopped", "killed"]);

/**
 * Persisted Swarm roster state store (`swarms/<swarmId>/roster.json`).
 * Manages coordinator + named workers and enforces member lifecycle transitions.
 */
export class SwarmRoster {
  readonly swarmId: string;
  readonly rosterFilePath: string | null;
  private readonly defaultMaxTurnsPerWorker: number;
  private readonly now: () => Date;
  private title: string;
  private createdAt: string;
  private updatedAt: string;
  private totalTurnsUsed = 0;
  private members = new Map<string, SwarmMember>();
  private listeners = new Set<SwarmRosterListener>();

  constructor(options: SwarmRosterOptions) {
    this.swarmId = validateSwarmId(options.swarmId);
    this.defaultMaxTurnsPerWorker = Math.max(
      1,
      options.defaultMaxTurnsPerWorker ?? DEFAULT_SWARM_GUARDRAILS.maxTurnsPerWorker,
    );
    this.now = options.now || (() => new Date());
    this.title = String(options.title || "").trim();
    const ts = this.now().toISOString();
    this.createdAt = ts;
    this.updatedAt = ts;
    this.rosterFilePath = options.baseDir
      ? path.join(path.resolve(options.baseDir), "swarms", this.swarmId, "roster.json")
      : null;

    if (this.rosterFilePath && fs.existsSync(this.rosterFilePath)) {
      this.reload();
    }

    if (!this.members.has(SWARM_COORDINATOR_NAME)) {
      const coordinator: SwarmMember = {
        name: SWARM_COORDINATOR_NAME,
        role: "coordinator",
        roleProfileId: "coordinator",
        state: "waiting",
        model: options.coordinatorModel ?? null,
        backendId: options.coordinatorBackendId ?? null,
        workspaceMode: "inherit",
        workspacePath: null,
        ownerName: SWARM_COORDINATOR_NAME,
        brief: "Swarm coordinator",
        turnsUsed: 0,
        maxTurns: Number.MAX_SAFE_INTEGER,
        createdAt: ts,
        updatedAt: ts,
        lastActiveAt: ts,
        lastWakeupAt: null,
      };
      this.members.set(SWARM_COORDINATOR_NAME, coordinator);
      this.persist();
    }
  }

  getTitle(): string {
    return this.title;
  }

  setTitle(title: string): string {
    const normalized = String(title || "").trim();
    this.title = normalized;
    this.updatedAt = this.now().toISOString();
    this.persist();
    this.emit({
      type: "title_changed",
      swarmId: this.swarmId,
      title: normalized,
      timestamp: this.updatedAt,
    });
    return normalized;
  }

  addWorker(input: AddSwarmWorkerInput): SwarmMember {
    const check = validateWorkerName(input.name);
    if (!check.valid) {
      throw new Error(check.error || `Invalid worker name "${input.name}".`);
    }
    if (this.members.has(check.normalized)) {
      throw new Error(`Swarm member "${check.normalized}" already exists in swarm "${this.swarmId}".`);
    }
    const brief = String(input.brief || "").trim();
    if (!brief) {
      throw new Error(`Worker "${check.normalized}" requires a non-empty brief.`);
    }

    const ownerName = String(input.ownerName || SWARM_COORDINATOR_NAME).trim().toLowerCase();
    const owner = this.members.get(ownerName);
    if (!owner || owner.state === "killed") {
      throw new Error(`Worker owner "${ownerName}" does not exist or is killed.`);
    }

    const ts = this.now().toISOString();
    const member: SwarmMember = {
      name: check.normalized,
      role: "worker",
      roleProfileId: input.roleProfileId ?? null,
      state: input.initialState || "waiting",
      model: input.model ?? owner.model ?? null,
      backendId: input.backendId ?? null,
      workspaceMode: input.workspaceMode || "inherit",
      workspacePath: input.workspacePath ?? null,
      ownerName,
      brief,
      turnsUsed: 0,
      maxTurns: Math.max(1, input.maxTurns ?? this.defaultMaxTurnsPerWorker),
      createdAt: ts,
      updatedAt: ts,
      lastActiveAt: ts,
      lastWakeupAt: null,
      ...(input.metadata ? { metadata: { ...input.metadata } } : {}),
    };

    this.members.set(member.name, member);
    this.updatedAt = ts;
    this.persist();
    this.emit({
      type: "member_added",
      swarmId: this.swarmId,
      memberName: member.name,
      nextState: member.state,
      timestamp: ts,
    });
    return { ...member };
  }

  get(name: string): SwarmMember | null {
    const normalized = String(name || "").trim().toLowerCase();
    const member = this.members.get(normalized);
    return member ? { ...member } : null;
  }

  list(filter: ListSwarmMembersFilter = {}): SwarmMember[] {
    let list = [...this.members.values()];
    if (filter.excludeKilled) {
      list = list.filter((m) => m.state !== "killed");
    }
    if (filter.state) {
      list = list.filter((m) => m.state === filter.state);
    }
    if (filter.role) {
      list = list.filter((m) => m.role === filter.role);
    }
    if (filter.ownerName) {
      const owner = filter.ownerName.trim().toLowerCase();
      list = list.filter((m) => m.ownerName === owner);
    }
    return list.map((m) => ({ ...m }));
  }

  setState(name: string, nextState: SwarmMemberState): SwarmMember {
    if (!VALID_STATES.has(nextState)) {
      throw new Error(`Invalid swarm member state "${String(nextState)}".`);
    }
    const normalized = String(name || "").trim().toLowerCase();
    const member = this.members.get(normalized);
    if (!member) {
      throw new Error(`Swarm member "${name}" not found.`);
    }
    if (member.state === "killed" && nextState !== "killed") {
      throw new Error(`Swarm member "${member.name}" is permanently killed and cannot transition to "${nextState}".`);
    }
    if (member.role === "coordinator" && nextState === "killed") {
      throw new Error("Coordinator cannot be killed.");
    }

    const previousState = member.state;
    if (previousState === nextState) {
      return { ...member };
    }

    const ts = this.now().toISOString();
    member.state = nextState;
    member.updatedAt = ts;
    if (nextState === "working") {
      member.lastActiveAt = ts;
      member.lastWakeupAt = ts;
    } else if (nextState === "waiting") {
      member.lastActiveAt = ts;
    }
    this.updatedAt = ts;
    this.persist();
    this.emit({
      type: nextState === "killed" ? "member_killed" : "member_state_changed",
      swarmId: this.swarmId,
      memberName: member.name,
      previousState,
      nextState,
      timestamp: ts,
    });
    return { ...member };
  }

  setModel(name: string, model: string): SwarmMember {
    const normalized = String(name || "").trim().toLowerCase();
    const member = this.members.get(normalized);
    if (!member) {
      throw new Error(`Swarm member "${name}" not found.`);
    }
    if (member.state === "killed") {
      throw new Error(`Swarm member "${member.name}" is killed and cannot change models.`);
    }
    if (member.role === "worker" && member.state === "working") {
      throw new Error(`Worker "${member.name}" is currently working; wait until it is waiting before switching models.`);
    }
    const nextModel = String(model || "").trim();
    if (!nextModel) {
      throw new Error("Model name must not be empty.");
    }
    const ts = this.now().toISOString();
    member.model = nextModel;
    member.updatedAt = ts;
    this.updatedAt = ts;
    this.persist();
    this.emit({
      type: "member_model_changed",
      swarmId: this.swarmId,
      memberName: member.name,
      timestamp: ts,
    });
    return { ...member };
  }

  kill(name: string): SwarmMember {
    return this.setState(name, "killed");
  }

  recordTurn(name: string): { member: SwarmMember; workerTurnsUsed: number; totalTurnsUsed: number } {
    const normalized = String(name || "").trim().toLowerCase();
    const member = this.members.get(normalized);
    if (!member) {
      throw new Error(`Swarm member "${name}" not found.`);
    }
    if (member.state === "killed") {
      throw new Error(`Swarm member "${member.name}" is killed.`);
    }
    const ts = this.now().toISOString();
    member.turnsUsed += 1;
    member.lastActiveAt = ts;
    member.updatedAt = ts;
    this.totalTurnsUsed += 1;
    this.updatedAt = ts;
    this.persist();
    this.emit({
      type: "member_turn_recorded",
      swarmId: this.swarmId,
      memberName: member.name,
      timestamp: ts,
    });
    return {
      member: { ...member },
      workerTurnsUsed: member.turnsUsed,
      totalTurnsUsed: this.totalTurnsUsed,
    };
  }

  getTotalTurnsUsed(): number {
    return this.totalTurnsUsed;
  }

  /**
   * Idle-sleep guardrail: transition any worker stuck in `working` past `idleSleepTimeoutMs`
   * back to `waiting` so it sleeps without burning resources.
   */
  markIdleWorkersAsWaiting(
    nowMs = this.now().getTime(),
    idleSleepTimeoutMs = DEFAULT_SWARM_GUARDRAILS.idleSleepTimeoutMs,
  ): SwarmMember[] {
    const slept: SwarmMember[] = [];
    for (const member of this.members.values()) {
      if (member.role !== "worker" || member.state !== "working") continue;
      const lastMs = Date.parse(member.lastActiveAt);
      if (Number.isFinite(lastMs) && nowMs - lastMs >= idleSleepTimeoutMs) {
        slept.push(this.setState(member.name, "waiting"));
      }
    }
    return slept;
  }

  snapshot(): SwarmRosterSnapshot {
    return {
      schemaVersion: 1,
      swarmId: this.swarmId,
      title: this.title,
      createdAt: this.createdAt,
      updatedAt: this.updatedAt,
      totalTurnsUsed: this.totalTurnsUsed,
      members: this.list(),
    };
  }

  subscribe(listener: SwarmRosterListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  reload(): void {
    if (!this.rosterFilePath || !fs.existsSync(this.rosterFilePath)) return;
    const raw = JSON.parse(fs.readFileSync(this.rosterFilePath, "utf8")) as Partial<SwarmRosterSnapshot>;
    this.title = typeof raw.title === "string" ? raw.title : "";
    this.createdAt = typeof raw.createdAt === "string" ? raw.createdAt : this.createdAt;
    this.updatedAt = typeof raw.updatedAt === "string" ? raw.updatedAt : this.updatedAt;
    this.totalTurnsUsed = typeof raw.totalTurnsUsed === "number" ? raw.totalTurnsUsed : 0;
    this.members.clear();
    if (Array.isArray(raw.members)) {
      for (const m of raw.members) {
        if (m && typeof m.name === "string") {
          this.members.set(m.name.toLowerCase(), { ...m, name: m.name.toLowerCase() });
        }
      }
    }
  }

  private persist(): void {
    if (!this.rosterFilePath) return;
    const dir = path.dirname(this.rosterFilePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmpPath = `${this.rosterFilePath}.tmp`;
    fs.writeFileSync(tmpPath, `${JSON.stringify(this.snapshot(), null, 2)}\n`, "utf8");
    fs.renameSync(tmpPath, this.rosterFilePath);
  }

  private emit(event: SwarmRosterEvent): void {
    for (const listener of [...this.listeners]) {
      listener(event);
    }
  }
}
