#!/usr/bin/env node
// Deterministic cross-platform Fake ACP (Agent Client Protocol, JSON-RPC 2.0 over stdio) agent
// for PrismRover E2E tests. Injected solely via standard cli_overrides / binary_override.

import { createInterface } from "node:readline";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

const send = (obj) => {
  process.stdout.write(JSON.stringify(obj) + "\n");
};

const rl = createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

let pendingPerm = null;

function handlePrompt(frame) {
  const parts = Array.isArray(frame.params?.prompt) ? frame.params.prompt : [];
  const promptText = parts
    .map((p) => (typeof p?.text === "string" ? p.text : ""))
    .join("\n")
    .trim();

  if (promptText.includes("[ACP_STDERR_CRASH]")) {
    process.stderr.write(
      "FAKE_STDERR_DIAG_MARKER: simulated fatal subprocess crash before JSON-RPC response\n",
    );
    setTimeout(() => process.exit(42), 20);
    return;
  }

  if (promptText.includes("[ACP_ERROR]")) {
    send({
      jsonrpc: "2.0",
      id: frame.id,
      error: {
        code: -32000,
        message: "FAKE_ACP_SCRIPTED_ERROR: simulated external agent failure",
      },
    });
    process.exitCode = 2;
    setTimeout(() => process.exit(2), 10);
    return;
  }

  if (promptText.includes("[ACP_APPROVE]")) {
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { text: "FAKE_ACP_PRE_APPROVAL " },
        },
      },
    });
    const permReqId = 101;
    pendingPerm = {
      promptId: frame.id,
      permReqId,
      cwd: process.cwd(),
    };
    send({
      jsonrpc: "2.0",
      id: permReqId,
      method: "session/request_permission",
      params: {
        toolCall: {
          title: "fake_acp_write_marker",
          kind: "edit",
        },
      },
    });
    return;
  }

  send({
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { text: "FAKE_ACP_STREAM_PART_1 " },
      },
    },
  });
  send({
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { text: `FAKE_ACP_STREAM_PART_2 (${promptText})` },
      },
    },
  });
  send({
    jsonrpc: "2.0",
    id: frame.id,
    result: { stopReason: "end_turn" },
  });
}

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let frame;
  try {
    frame = JSON.parse(trimmed);
  } catch {
    return;
  }

  // Response to our session/request_permission call
  if (pendingPerm && frame.id === pendingPerm.permReqId && frame.result) {
    const optionId = frame.result?.outcome?.optionId ?? "reject_once";
    const allowed = optionId === "allow_once" || optionId === "allow_always";
    if (allowed) {
      writeFileSync(
        join(pendingPerm.cwd, "acp-marker.txt"),
        "ACP_PERMISSION_ALLOWED\n",
        "utf8",
      );
    }
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        update: {
          sessionUpdate: "tool_call_update",
          title: "fake_acp_write_marker",
          status: allowed ? "completed" : "failed",
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        update: {
          sessionUpdate: "agent_message_chunk",
          content: {
            text: allowed
              ? "FAKE_ACP_DECISION:ALLOW_ONCE"
              : "FAKE_ACP_DECISION:REJECT_ONCE",
          },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      id: pendingPerm.promptId,
      result: { stopReason: "end_turn" },
    });
    pendingPerm = null;
    return;
  }

  if (frame.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: frame.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "fake-acp-e2e", version: "1.0.0" },
      },
    });
    return;
  }

  if (frame.method === "session/new") {
    send({
      jsonrpc: "2.0",
      id: frame.id,
      result: { sessionId: "fake-acp-session-1" },
    });
    return;
  }

  if (frame.method === "session/prompt") {
    handlePrompt(frame);
  }
});
