/**
 * session-mode.ts — Per-session execution mode ("lightweight" | "engineering")
 *
 * - lightweight (default): fast conversational mode with minimal prompt overhead;
 *   allows direct tools as well as non-blocking async research subagents.
 * - engineering: coordinator mode where the main session agent focuses on
 *   requirement clarification, task decomposition, specialized subagent dispatch,
 *   approval handling, and result synthesis, gating direct heavy workspace writes
 *   and shell commands behind dedicated role subagents (e.g. role="coding").
 */

export const SESSION_MODES = Object.freeze({
  LIGHTWEIGHT: "lightweight",
  ENGINEERING: "engineering",
} as const);

export type SessionMode = (typeof SESSION_MODES)[keyof typeof SESSION_MODES];

export const DEFAULT_SESSION_MODE: SessionMode = SESSION_MODES.LIGHTWEIGHT;

const VALID_SESSION_MODES = new Set<string>(Object.values(SESSION_MODES));

/**
 * Heavy workspace mutation and shell execution tools gated off the main
 * coordinator agent when a session is in Engineering mode.
 * Dispatched subagents (context.isSubagent === true) are NOT gated by this set.
 */
export const ENGINEERING_COORDINATOR_BLOCKED_TOOLS = Object.freeze(new Set<string>([
  "write",
  "edit",
  "exec_command",
  "write_stdin",
  "bash",
  "apply_patch",
]));

export function normalizeSessionMode(
  input: unknown,
  fallback: SessionMode = DEFAULT_SESSION_MODE,
): SessionMode {
  const raw =
    input && typeof input === "object"
      ? (input as Record<string, unknown>).sessionMode ?? (input as Record<string, unknown>).mode
      : input;
  if (typeof raw === "string") {
    const normalized = raw.trim().toLowerCase();
    if (VALID_SESSION_MODES.has(normalized)) {
      return normalized as SessionMode;
    }
  }
  return fallback;
}

export function isEngineeringSessionMode(mode: unknown): boolean {
  return normalizeSessionMode(mode, DEFAULT_SESSION_MODE) === SESSION_MODES.ENGINEERING;
}

/**
 * Build mode-specific system prompt guidance appended to main session turns.
 * Lightweight mode keeps prompt overhead empty/minimal; Engineering mode
 * configures the main agent as a conversational coordinator.
 */
export function buildSessionModePrompt(mode: unknown, locale = "en"): string {
  const normalized = normalizeSessionMode(mode, DEFAULT_SESSION_MODE);
  if (normalized !== SESSION_MODES.ENGINEERING) {
    return "";
  }
  const isZh = typeof locale === "string" && locale.toLowerCase().startsWith("zh");
  if (isZh) {
    return [
      "[会话模式：工程协调模式 (Engineering Mode)]",
      "当前会话处于工程协调模式。你作为主对话协调者，专注于需求澄清、任务拆解、派发专用子代理、处理子代理转发的审批请求以及汇总最终结果：",
      "- 禁止在主会话直接执行重型文件写入或终端命令；所有代码修改、构建与测试执行请通过 `subagent({ role: \"coding\", cwd, task })` 派发（同一仓库自动 FIFO 串行，跨仓库并行）。",
      "- 并行调研、代码阅读与资料检索请通过 `subagent({ role: \"research\", task })` 异步派发，避免阻塞主对话。",
      "- 浏览器自动化与桌面操作分别使用 `role: \"browser\"` 与 `role: \"computer_use\"`。",
      "- 你可以直接使用只读检查工具与用户快速对齐需求，并在子代理完成后整合并清晰汇报结果。",
    ].join("\n");
  }
  return [
    "[Session Mode: Engineering Coordinator]",
    "This session is running in Engineering mode. Act as a conversational coordinator focused on requirement clarification, task decomposition, specialized subagent scheduling, approval handling, and result synthesis:",
    "- Do not perform heavy workspace edits or shell commands directly in the main session; delegate coding, build, and test work via `subagent({ role: \"coding\", cwd, task })` (automatically FIFO-serialized per Git repository, parallel across repositories).",
    "- Dispatch non-blocking parallel lookups and codebase exploration via `subagent({ role: \"research\", task })` so the conversation stays responsive.",
    "- Use `role: \"browser\"` for browser automation and `role: \"computer_use\"` for desktop GUI tasks.",
    "- Keep read-only inspection and user alignment in the main session, and synthesize clear summaries as subagents complete.",
  ].join("\n");
}
