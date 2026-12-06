/* global process, console */
const args = process.argv.slice(2);

if (args.includes("--version")) {
  console.log("example-headless-cli 0.1.0");
  process.exit(0);
}

function readFlag(flag, fallback = "") {
  const idx = args.indexOf(flag);
  if (idx !== -1 && idx + 1 < args.length) return args[idx + 1];
  return fallback;
}

const prompt = readFlag("--prompt", "(empty prompt)");
const cwd = readFlag("--cwd", process.cwd());
const role = readFlag("--role", "default");

const emit = (event) => console.log(JSON.stringify(event));

emit({ type: "status", message: `Starting example CLI for role=${role}` });
emit({ type: "tool_call", toolName: "inspect_workspace", summary: cwd });
emit({ type: "tool_result", toolName: "inspect_workspace", ok: true, summary: "Workspace inspected" });
emit({ type: "delta", text: `Processed prompt: ${prompt}` });
emit({
  type: "artifact",
  kind: "text",
  label: "example-report.txt",
  content: `Role: ${role}\nCWD: ${cwd}\nPrompt: ${prompt}\n`,
});
emit({
  type: "result",
  summary: `[example-cli] Completed (${role}): ${prompt}`,
  usage: { inputTokens: 12, outputTokens: 24, totalTokens: 36 },
});
