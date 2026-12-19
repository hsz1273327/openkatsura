/**
 * Shared types for OpenKatsura Swarm Multi-Subagent Collaboration (Milestone #6).
 */

export type SwarmMemberRole = "coordinator" | "worker";

export type SwarmMemberState = "waiting" | "working" | "stopped" | "killed";

export type SwarmWorkspaceMode = "inherit" | "share" | "branch";

export type SwarmMessageKind = "post" | "brief" | "status" | "system" | "intervention";

export interface SwarmMember {
  name: string;
  role: SwarmMemberRole;
  roleProfileId: string | null;
  state: SwarmMemberState;
  model: string | null;
  backendId: string | null;
  workspaceMode: SwarmWorkspaceMode;
  workspacePath: string | null;
  ownerName: string;
  brief: string;
  turnsUsed: number;
  maxTurns: number;
  createdAt: string;
  updatedAt: string;
  lastActiveAt: string;
  lastWakeupAt: string | null;
  metadata?: Record<string, unknown>;
}

export interface SwarmMessage {
  seq: number;
  id: string;
  swarmId: string;
  author: string;
  kind: SwarmMessageKind;
  content: string;
  mentions: string[];
  replyToSeq: number | null;
  createdAt: string;
  metadata?: Record<string, unknown>;
}

export interface SwarmGuardrailsConfig {
  maxTurnsPerWorker: number;
  maxTotalTurns: number;
  maxPingPongDepth: number;
  minWakeupCooldownMs: number;
  idleSleepTimeoutMs: number;
  maxBoardMessages: number;
}

export const DEFAULT_SWARM_GUARDRAILS: Readonly<SwarmGuardrailsConfig> = Object.freeze({
  maxTurnsPerWorker: 24,
  maxTotalTurns: 120,
  maxPingPongDepth: 6,
  minWakeupCooldownMs: 250,
  idleSleepTimeoutMs: 120_000,
  maxBoardMessages: 2000,
});

export interface SwarmRosterSnapshot {
  schemaVersion: 1;
  swarmId: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  totalTurnsUsed: number;
  members: SwarmMember[];
}

export type SwarmRosterEventType =
  | "member_added"
  | "member_state_changed"
  | "member_model_changed"
  | "member_killed"
  | "member_turn_recorded"
  | "title_changed";

export interface SwarmRosterEvent {
  type: SwarmRosterEventType;
  swarmId: string;
  memberName?: string;
  previousState?: SwarmMemberState;
  nextState?: SwarmMemberState;
  title?: string;
  timestamp: string;
}

export type SwarmWakeupBlockReason =
  | "worker_turn_budget_exceeded"
  | "swarm_turn_budget_exceeded"
  | "ping_pong_loop_detected"
  | "wakeup_cooldown_active";

export interface SwarmWakeupDispatch {
  swarmId: string;
  targetName: string;
  targetMember: SwarmMember;
  triggerMessages: SwarmMessage[];
  revivedFromStopped: boolean;
  hopDepth: number;
  dispatchedAt: string;
}

export interface SwarmBlockedWakeup {
  targetName: string;
  reason: SwarmWakeupBlockReason;
  detail: string;
  messageSeq: number;
}

export interface SwarmRouteOutcome {
  message: SwarmMessage;
  dispatched: SwarmWakeupDispatch[];
  queued: string[];
  blocked: SwarmBlockedWakeup[];
  skippedKilled: string[];
  skippedSelf: string[];
  unknownMentions: string[];
  broadcast: boolean;
}
