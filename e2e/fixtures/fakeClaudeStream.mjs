#!/usr/bin/env node
// Deterministic stream-json replay, no workspace or network access.
if (!process.argv.includes("-p")) process.exit(0);
if (process.argv.some(a=>a.includes("CLAUDE_") || a.includes("Moss-816"))) process.exit(42);
let prompt = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) prompt += chunk;
const message = (frame) =>
  process.stdout.write(
    JSON.stringify({ session_id: "root-session", ...frame }) + "\n",
  );
const text = (text) => ({ type: "text", text });
if (prompt.includes("CLAUDE_HISTORY")) {
  const count = prompt.split("Moss-816").length - 1;
  const binding = process.argv.includes("--resume") ? "continued" : "fresh";
  message({ type:"result", subtype:"success", result: binding+" with "+count+" earlier answers." });
  process.exit(0);
}
if (!prompt.includes("CLAUDE_CHILD_TEST")) process.exit(0);
const task = {
  type: "system",
  subtype: "task_started",
  task_id: "sub-a",
  task_type: "local_agent",
  description: "Compare margins",
  is_backgrounded: true,
  spawn_depth: 1,
  tool_use_id: "agent-one",
};
message({
  type: "assistant",
  message: {
    model: "fixture",
    content: [
      {
        type: "tool_use",
        name: "Agent",
        id: "agent-one",
        input: {
          description: "Compare margins",
          prompt: "HIDDEN_AGENT_PROMPT",
          run_in_background: true,
        },
      },
    ],
  },
});
message({
  ...task,
  task_id: "a-command",
  tool_use_id: "command-a",
  task_type: "local_bash",
  description: "Not a subagent",
});
message(task);
message({
  type: "user",
  message: {
    content: [
      {
        type: "tool_result",
        tool_use_id: "agent-one",
        content: "PRIVATE_RUN_HANDLE",
      },
    ],
  },
});
message({
  type: "assistant",
  parent_tool_use_id: "agent-one",
  session_id: "native-child-session",
  message: {
    content: [
      { type: "thinking", thinking: "NEVER_DISPLAY" },
      text("Agent result is scoped"),
    ],
  },
});
message({
  type: "assistant",
  parent_tool_use_id: "unknown",
  message: { content: [text("UNRELATED_MESSAGE")] },
});
message({
  type: "system",
  subtype: "task_notification",
  task_id: "sub-a",
  tool_use_id: "agent-one",
  status: "completed",
  summary: "First report",
});
message({ ...task, tool_use_id: "resume-a" });
message({
  type: "system",
  subtype: "task_notification",
  task_id: "sub-a",
  tool_use_id: "agent-one",
  status: "failed",
  summary: "STALE_RESULT",
});
message({
  type: "system",
  subtype: "task_notification",
  task_id: "sub-a",
  tool_use_id: "resume-a",
  status: "completed",
  summary: "Updated report",
});
message({
  type: "assistant",
  message: { content: [text("Margins reviewed.")] },
});
message({ type: "result", subtype: "success", result: "Margins reviewed." });
