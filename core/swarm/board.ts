import crypto from "crypto";
import fs from "fs";
import path from "path";
import { parseMentions, validateSwarmId } from "./mention-parser.ts";
import {
  DEFAULT_SWARM_GUARDRAILS,
  type SwarmMessage,
  type SwarmMessageKind,
} from "./types.ts";

export interface SwarmBoardOptions {
  swarmId: string;
  /** Optional root directory (e.g. hanakoHome). When omitted, board runs in-memory only. */
  baseDir?: string | null;
  maxMessages?: number;
  now?: () => Date;
}

export interface AppendSwarmMessageInput {
  author: string;
  content: string;
  kind?: SwarmMessageKind;
  replyToSeq?: number | null;
  mentions?: string[];
  metadata?: Record<string, unknown>;
}

export interface ListSwarmMessagesOptions {
  afterSeq?: number;
  limit?: number;
  author?: string;
  mention?: string;
  kind?: SwarmMessageKind;
}

export type SwarmBoardListener = (message: SwarmMessage) => void;

/**
 * Append-only shared message board persisted per swarm session (`swarms/<swarmId>/board.jsonl`).
 */
export class SwarmBoard {
  readonly swarmId: string;
  readonly boardFilePath: string | null;
  private readonly maxMessages: number;
  private readonly now: () => Date;
  private messages: SwarmMessage[] = [];
  private listeners = new Set<SwarmBoardListener>();

  constructor(options: SwarmBoardOptions) {
    this.swarmId = validateSwarmId(options.swarmId);
    this.maxMessages = Math.max(1, options.maxMessages ?? DEFAULT_SWARM_GUARDRAILS.maxBoardMessages);
    this.now = options.now || (() => new Date());
    this.boardFilePath = options.baseDir
      ? path.join(path.resolve(options.baseDir), "swarms", this.swarmId, "board.jsonl")
      : null;

    if (this.boardFilePath && fs.existsSync(this.boardFilePath)) {
      this.reload();
    }
  }

  /**
   * Append an immutable message to the shared board, persist it as JSONL,
   * and synchronously notify subscribers.
   */
  append(input: AppendSwarmMessageInput): SwarmMessage {
    const author = String(input.author || "").trim().toLowerCase();
    if (!author) {
      throw new Error("SwarmBoard.append requires a non-empty author.");
    }
    const content = typeof input.content === "string" ? input.content : "";
    if (!content.trim()) {
      throw new Error("SwarmBoard.append requires non-empty content.");
    }
    if (this.messages.length >= this.maxMessages) {
      throw new Error(
        `SwarmBoard "${this.swarmId}" reached maxMessages limit (${this.maxMessages}).`,
      );
    }

    const parsedMentions = Array.isArray(input.mentions)
      ? Array.from(new Set(input.mentions.map((m) => String(m || "").trim().toLowerCase()).filter(Boolean)))
      : parseMentions(content);

    const nextSeq = this.messages.length > 0 ? this.messages[this.messages.length - 1].seq + 1 : 1;
    const message: SwarmMessage = {
      seq: nextSeq,
      id: `msg_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`,
      swarmId: this.swarmId,
      author,
      kind: input.kind || "post",
      content,
      mentions: parsedMentions,
      replyToSeq: typeof input.replyToSeq === "number" && Number.isInteger(input.replyToSeq) && input.replyToSeq > 0
        ? input.replyToSeq
        : null,
      createdAt: this.now().toISOString(),
      ...(input.metadata ? { metadata: { ...input.metadata } } : {}),
    };

    if (this.boardFilePath) {
      fs.mkdirSync(path.dirname(this.boardFilePath), { recursive: true });
      fs.appendFileSync(this.boardFilePath, `${JSON.stringify(message)}\n`, "utf8");
    }

    this.messages.push(message);
    for (const listener of [...this.listeners]) {
      listener(message);
    }
    return message;
  }

  list(options: ListSwarmMessagesOptions = {}): SwarmMessage[] {
    let result = this.messages;
    if (typeof options.afterSeq === "number" && Number.isFinite(options.afterSeq)) {
      result = result.filter((msg) => msg.seq > options.afterSeq!);
    }
    if (options.author) {
      const normalizedAuthor = options.author.trim().toLowerCase();
      result = result.filter((msg) => msg.author === normalizedAuthor);
    }
    if (options.mention) {
      const normalizedMention = options.mention.trim().toLowerCase();
      result = result.filter((msg) => msg.mentions.includes(normalizedMention));
    }
    if (options.kind) {
      result = result.filter((msg) => msg.kind === options.kind);
    }
    if (typeof options.limit === "number" && options.limit >= 0) {
      return result.slice(-options.limit);
    }
    return [...result];
  }

  getBySeq(seq: number): SwarmMessage | null {
    if (!Number.isInteger(seq) || seq <= 0) return null;
    const direct = this.messages[seq - 1];
    if (direct && direct.seq === seq) return direct;
    return this.messages.find((msg) => msg.seq === seq) || null;
  }

  getLatestSeq(): number {
    return this.messages.length > 0 ? this.messages[this.messages.length - 1].seq : 0;
  }

  count(): number {
    return this.messages.length;
  }

  subscribe(listener: SwarmBoardListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  reload(): void {
    if (!this.boardFilePath || !fs.existsSync(this.boardFilePath)) {
      this.messages = [];
      return;
    }
    const raw = fs.readFileSync(this.boardFilePath, "utf8");
    const loaded: SwarmMessage[] = [];
    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed) as SwarmMessage;
        if (
          parsed
          && typeof parsed.seq === "number"
          && typeof parsed.author === "string"
          && typeof parsed.content === "string"
        ) {
          loaded.push({
            ...parsed,
            mentions: Array.isArray(parsed.mentions) ? parsed.mentions : [],
          });
        }
      } catch {
        // Ignore a malformed/truncated trailing line during crash recovery
      }
    }
    loaded.sort((a, b) => a.seq - b.seq);
    this.messages = loaded;
  }
}
