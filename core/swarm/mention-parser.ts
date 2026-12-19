import type { SwarmMember } from "./types.ts";

export const SWARM_COORDINATOR_NAME = "coordinator";
export const SWARM_BROADCAST_MENTION = "all";

const WORKER_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,23}$/;
const SWARM_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;

export interface WorkerNameValidationResult {
  valid: boolean;
  normalized: string;
  error?: string;
}

export function validateSwarmId(swarmId: string): string {
  const normalized = String(swarmId || "").trim();
  if (!SWARM_ID_PATTERN.test(normalized)) {
    throw new Error(
      `Invalid swarmId "${swarmId}": must match ${SWARM_ID_PATTERN.source} (1-64 ASCII letters, digits, '-' or '_').`,
    );
  }
  return normalized;
}

export function validateWorkerName(rawName: string): WorkerNameValidationResult {
  const normalized = String(rawName || "").trim().toLowerCase();
  if (!normalized) {
    return { valid: false, normalized, error: "Worker name must not be empty." };
  }
  if (!WORKER_NAME_PATTERN.test(normalized)) {
    return {
      valid: false,
      normalized,
      error: `Invalid worker name "${rawName}": must be lowercase, start with a letter or digit, and be 1-24 characters of [a-z0-9_-].`,
    };
  }
  if (
    normalized === SWARM_BROADCAST_MENTION
    || normalized === SWARM_COORDINATOR_NAME
    || normalized.startsWith(`${SWARM_COORDINATOR_NAME}-`)
  ) {
    return {
      valid: false,
      normalized,
      error: `Worker name "${normalized}" is reserved.`,
    };
  }
  return { valid: true, normalized };
}

/**
 * Strip fenced code blocks and inline code spans while preserving character boundaries
 * so code snippets like `` `@worker` `` do not accidentally trigger reactive wakeups.
 */
function stripCodeRegions(text: string): string {
  // Replace fenced code blocks (```...```) with spaces
  let stripped = text.replace(/```[\s\S]*?```/g, " ");
  // Replace inline code spans (`...`) with spaces
  stripped = stripped.replace(/`[^`\n]*`/g, " ");
  return stripped;
}

/**
 * Extract unique lowercase `@mention` targets from a board message.
 * Ignores email addresses (e.g. `user@example.com`) and mentions inside code blocks/spans.
 */
export function parseMentions(content: string): string[] {
  if (typeof content !== "string" || !content.includes("@")) return [];
  const cleaned = stripCodeRegions(content);
  const mentions: string[] = [];
  const seen = new Set<string>();

  // Match @name only when NOT preceded by an ASCII identifier char, dot, or '@',
  // and NOT followed by an identifier char or domain-like ".tld" suffix (while allowing trailing sentence punctuation like "@reviewer.").
  const pattern = /(?:^|[^a-zA-Z0-9_.@])@([a-zA-Z0-9][a-zA-Z0-9_-]{0,23})(?=$|[^a-zA-Z0-9_-])(?!\.[a-zA-Z0-9])/g;
  let match: RegExpExecArray | null = pattern.exec(cleaned);
  while (match !== null) {
    const candidate = match[1].toLowerCase();
    if (
      (candidate === SWARM_BROADCAST_MENTION
        || candidate === SWARM_COORDINATOR_NAME
        || WORKER_NAME_PATTERN.test(candidate))
      && !seen.has(candidate)
    ) {
      seen.add(candidate);
      mentions.push(candidate);
    }
    match = pattern.exec(cleaned);
  }
  return mentions;
}

export interface ResolvedMentionTargets {
  targets: SwarmMember[];
  broadcast: boolean;
  unknownMentions: string[];
  skippedKilled: string[];
  skippedSelf: string[];
}

/**
 * Resolve raw parsed mentions against the current SwarmRoster.
 * - `@all` expands to every non-killed member except `author`.
 * - Self-mentions are recorded in `skippedSelf` and never self-wake.
 * - Killed members are recorded in `skippedKilled` and never revived.
 */
export function resolveMentionTargets(
  mentions: readonly string[],
  rosterMembers: readonly SwarmMember[],
  author: string,
): ResolvedMentionTargets {
  const normalizedAuthor = String(author || "").trim().toLowerCase();
  const byName = new Map<string, SwarmMember>();
  for (const member of rosterMembers) {
    byName.set(member.name.toLowerCase(), member);
  }

  const targets: SwarmMember[] = [];
  const targetNames = new Set<string>();
  const unknownMentions: string[] = [];
  const skippedKilled: string[] = [];
  const skippedSelf: string[] = [];
  let broadcast = false;

  const pushUnique = (list: string[], value: string) => {
    if (!list.includes(value)) list.push(value);
  };

  for (const rawMention of mentions) {
    const mention = String(rawMention || "").trim().toLowerCase();
    if (!mention) continue;

    if (mention === SWARM_BROADCAST_MENTION) {
      broadcast = true;
      for (const member of rosterMembers) {
        const lower = member.name.toLowerCase();
        if (lower === normalizedAuthor) {
          pushUnique(skippedSelf, member.name);
          continue;
        }
        if (member.state === "killed") {
          pushUnique(skippedKilled, member.name);
          continue;
        }
        if (!targetNames.has(lower)) {
          targetNames.add(lower);
          targets.push(member);
        }
      }
      continue;
    }

    if (mention === normalizedAuthor) {
      pushUnique(skippedSelf, mention);
      continue;
    }

    const member = byName.get(mention);
    if (!member) {
      pushUnique(unknownMentions, mention);
      continue;
    }
    if (member.state === "killed") {
      pushUnique(skippedKilled, member.name);
      continue;
    }
    if (!targetNames.has(mention)) {
      targetNames.add(mention);
      targets.push(member);
    }
  }

  return {
    targets,
    broadcast,
    unknownMentions,
    skippedKilled,
    skippedSelf,
  };
}
