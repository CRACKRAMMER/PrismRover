#!/usr/bin/env node
// Local deterministic JSONL and plain stdin fixtures. No network or login.
import { createInterface } from "node:readline";
import { setTimeout as wait } from "node:timers/promises";
const args = process.argv.slice(2);
const send = (data) => process.stdout.write(JSON.stringify(data) + "\n");
const option = (key) => (args.includes(key) ? args[args.indexOf(key) + 1] : "");
if (args.includes("--list-models")) {
  console.log("provider     model         context  max-out  thinking  images");
  console.log("fixture      small         128K     16K      yes       no");
  console.log("fixture      large         256K     16K      no        yes");
  process.exit(0);
}
if (args.includes("text")) {
  if (args.join(" ").includes("-TEXT")) process.exit(6);
  let data = "";
  for await (const part of process.stdin) data += part;
  if (data.includes("TERM-CONTROL")) console.log("\x1b[2JInteractive screen");
  else if (data.includes("FAIL-CLI")) {
    console.error("fake stderr should stay hidden");
    process.exit(9);
  } else {
    console.log("Plain response · " + option("--select"));
    console.log(
      data.includes("START-TEXT") && data.includes("FOLLOW-TEXT")
        ? "history retained"
        : "fresh",
    );
  }
  process.exit(0);
}
if (
  option("--mode") !== "rpc" ||
  !args.includes("--no-session") ||
  process.env.PRISM_ROVER_AUTH_TOKEN ||
  process.env.FAKE_SECRET
) {
  process.exit(5);
}
const stdin = createInterface({ input: process.stdin, crlfDelay: Infinity });
const delta = (type, delta) =>
  send({ type: "message_update", assistantMessageEvent: { type, delta } });
function end(text, reason = "stop") {
  send({
    type: "message_end",
    message: {
      role: "assistant",
      stopReason: reason,
      content: [
        { type: "thinking", thinking: "NEVER_RENDER_THINKING" },
        { type: "text", text },
      ],
      usage: { input: 16, output: 4, cacheRead: 3, cacheWrite: 1 },
    },
  });
}
const final = (text) => {
  delta("text_delta", text);
  end(text);
  send({ type: "agent_end", willRetry: false });
  send({ type: "agent_settled", aborted: false });
};
for await (const line of stdin) {
  const req = JSON.parse(line);
  if (req.type === "extension_ui_response") {
    if (req.id === "which" && req.value === "Calendar") {
      send({
        type: "extension_ui_request",
        id: "save",
        method: "confirm",
        title: "Use calendar?",
        message: "Confirm selection.",
      });
    } else if (req.id === "save")
      final(req.confirmed === true ? "Calendar confirmed" : "Calendar denied");
    else final("Cancelled");
    continue;
  }
  if (req.type !== "prompt") process.exit(1);
  send({
    type: "response",
    id: req.id,
    command: "prompt",
    success: true,
    data: { disposition: "started" },
  });
  send({ type: "agent_start" });
  send({
    type: "message_end",
    message: { role: "user", content: "NEVER_RENDER_ECHO" },
  });
  delta("thinking_delta", "NEVER_RENDER_THINKING");
  const prompt = req.message;
  if (prompt.includes("FOLLOW-PI")) {
    final(
      prompt.includes("START-PI") && prompt.includes("Calendar confirmed")
        ? "history retained"
        : "history lost",
    );
  } else if (prompt.includes("START-PI")) {
    send({
      type: "extension_ui_request",
      method: "select",
      id: "which",
      title: "Select a source",
      options: ["Calendar", "Inbox"],
    });
  } else if (prompt.includes("PLAN-PI")) {
    if (
      !["--no-tools", "--no-mcp", "--no-extensions"].every((flag) =>
        args.includes(flag),
      )
    )
      process.exit(13);
    final("1. Inspect the request.\n2. Summarize.");
  } else if (prompt.includes("DISCONNECT-PI")) {
    delta("text_delta", "Not the final answer");
    process.exit(0);
  } else if (prompt.includes("CANCEL-PI")) {
    delta("text_delta", "Waiting here");
    await wait(25_000);
    final("DO NOT ACCEPT LATE REPLY");
  } else {
    end("First attempt", "error");
    send({ type: "agent_end", willRetry: true });
    send({ type: "auto_retry_start" });
    send({ type: "agent_start" });
    delta("text_delta", "Checking files");
    end("Checking files", "toolUse");
    send({
      type: "tool_execution_start",
      toolCallId: "tool1",
      toolName: "read",
      args: { path: "NEVER_RENDER_ARG" },
    });
    send({
      type: "tool_execution_end",
      toolCallId: "tool1",
      toolName: "read",
      result: "NEVER_RENDER_RESULT",
      isError: false,
    });
    send({ type: "agent_end", willRetry: false });
    await wait(200);
    send({ type: "agent_start" });
    final("**Verified** · " + option("--model") + " · " + option("--thinking"));
  }
}
