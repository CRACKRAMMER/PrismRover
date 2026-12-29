#!/usr/bin/env node
// In-process stdio only. No subprocess, network, session directory or credentials.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
const ledger = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "native-actions.jsonl",
);
if (process.argv[2] !== "app-server") process.exit(0);
const threadId = "fixture-thread",
  turnId = "fixture-turn";
function send(value) {
  process.stdout.write(JSON.stringify(value) + "\n");
}
function delta(text, turn = turnId) {
  send({
    method: "item/agentMessage/delta",
    params: { threadId, turnId: turn, itemId: "answer", delta: text },
  });
}
function finish() {
  send({
    method: "turn/completed",
    params: { threadId, turn: { id: turnId, status: "completed" } },
  });
}
let mode = "", binding = "";
const received = new Set();
function activity(parent, turn, agent, agentPath, kind = "started") {
  for (const state of ["started", "completed"])
    send({
      method: "item/" + state,
      params: {
        threadId: parent,
        turnId: turn,
        item: {
          type: "subAgentActivity",
          id: "op-" + kind + "-" + agent,
          kind,
          agentThreadId: agent,
          agentPath,
        },
      },
    });
}
function child(threadId, turnId, status = "inProgress") {
  send({
    method: status === "inProgress" ? "turn/started" : "turn/completed",
    params: { threadId, turn: { id: turnId, status } },
  });
}
function childItem(threadId, turnId, text) {
  send({
    method: "item/completed",
    params: {
      threadId,
      turnId,
      item: { type: "agentMessage", id: "final", text },
    },
  });
}
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params, result, error } = JSON.parse(line);
  if (method === "initialize") send({ id, result: { userAgent: "fixture" } });
  else if (method === "thread/start" || method === "thread/resume") {
    binding = method;
    send({ id, result: { thread: { id: threadId } } });
  } else if (method === "turn/start") {
    const text = params.input[0].text;
    if (!text.includes("STEERING_TEST")) process.exit(1);
    mode = text.split("STEERING_TEST").at(-1).trim().split(/\s/)[0];
    appendFileSync(ledger, JSON.stringify({ kind: "start", mode }) + "\n");
    send({ id, result: { turn: { id: turnId, status: "inProgress" } } });
    delta("WRONG_TURN_SHOULD_NOT_APPEAR", "other-turn");
    if(mode==="history") {
      // Report only local sentinel counts, never the prompt or tool context.
      delta([binding, "Orchard-532", "Moss-816", "Pink-235"].map((part,i)=>i ? text.split(part).length-1:part).join(" · "));
      finish();
    } else if (mode === "gallery") {
      const done = (item) =>
        send({ method: "item/completed", params: { threadId, turnId, item } });
      done({
        id: "command",
        type: "commandExecution",
        status: "completed",
        exitCode: 0,
        command: "test --token fixture-private-argument",
        aggregatedOutput: "api_key=fixture-private-output",
      });
      done({
        id: "pictures",
        type: "mcpToolCall",
        tool: "export_plots",
        status: "completed",
        arguments: { authorization: "fixture-private-argument" },
        result: {
          content: [
            { type: "text", text: "Two plot previews" },
            {
              type: "image",
              data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
              mimeType: "image/png",
              alt: "Daily",
            },
            {
              type: "image",
              data: "R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==",
              mimeType: "image/gif",
              alt: "Weekly.png",
            },
            {
              type: "image",
              data: "AAAA",
              mimeType: "image/svg+xml",
              alt: "UNSAFE_FORMAT",
            },
            {
              type: "image",
              data: "data:text/html;base64,AAAA",
              alt: "UNSAFE_FORMAT",
            },
          ],
        },
      });
      delta("Plots are ready.");
      finish();
    } else if (mode === "overlap") {
      const notify = (method, detail) =>
        send({ method, params: { threadId, turnId, ...detail } });
      const done = (item) => notify("item/completed", { item });
      send({
        method: "item/agentMessage/delta",
        params: { itemId: "other", delta: "UNSCOPED" },
      });
      send({
        method: "turn/completed",
        params: { turn: { status: "completed" } },
      });
      notify("turn/completed", { turn: { id: "stale", status: "completed" } });
      const notes = Array.from({ length: 10 }, (_, i) => ({
        type: "agentMessage",
        id: "note-" + i,
        phase: "commentary",
      }));
      for (const item of notes) notify("item/started", { item });
      notify("item/agentMessage/delta", {
        itemId: "note-9",
        delta: "DROPPED_PROGRESS",
      });
      for (const item of notes) done({ ...item, text: "Status " + item.id });
      notify("item/plan/delta", { itemId: "plan", delta: "INCOMPLETE_PLAN" });
      notify("item/plan/delta", {
        itemId: "plan",
        delta: "x".repeat(64 * 1024),
      });
      notify("item/plan/delta", { itemId: "plan", delta: " skipped" });
      done({ id: "plan", type: "plan", text: "" });
      done({ type: "agentMessage", text: "MISSING_ID" });
      delta("Final");
      done({
        type: "agentMessage",
        id: "answer",
        text: "Final reply **with suffix**.",
      });
      delta("LATE_APPEND");
      done({ type: "agentMessage", id: "answer", text: "DUPLICATE" });
      finish();
    } else if (mode === "timeline" || mode === "proposal") {
      const notify = (method, detail = {}) =>
        send({ method, params: { threadId, turnId, ...detail } });
      const done = (item) => notify("item/completed", { item });
      notify("turn/plan/updated", {
        turnId: "stale",
        plan: [{ step: "STALE_PLAN", status: "inProgress" }],
      });
      send({
        method: "thread/compacted",
        params: { threadId: "another", turnId },
      });
      notify("turn/plan/updated", {
        explanation: "Check exports",
        plan: [
          { step: "Inspect the module", status: "inProgress" },
          { step: "Test the change", status: "pending" },
        ],
      });
      const progress = {
        id: "note",
        type: "agentMessage",
        phase: "commentary",
      };
      notify("item/started", { item: progress });
      notify("item/agentMessage/delta", {
        itemId: "note",
        delta: "Reading **exports**.",
      });
      done({ ...progress, text: "Reading **exports**." });
      done({
        type: "reasoning",
        id: "private",
        summary: ["Compared public interfaces."],
        content: ["RAW_PRIVATE_NOTES"],
        text: "RAW_PRIVATE_NOTES",
      });
      notify("item/started", {
        item: {
          id: "execute",
          type: "commandExecution",
          command: "check exports",
          status: "inProgress",
        },
      });
      done({
        id: "patch",
        type: "fileChange",
        status: "declined",
        changes: [{ path: "lib.rs", diff: "OMIT_PATCH_BODY" }],
      });
      const command = {
        id: "execute",
        type: "commandExecution",
        command: "check exports",
        status: "completed",
        exitCode: 7,
        durationMs: 45,
        aggregatedOutput: "exports unavailable",
      };
      done(command);
      done(command);
      done({
        id: "plugin",
        type: "mcpToolCall",
        tool: "lookup_exports",
        server: "fixture",
        status: "completed",
        arguments: { private: "OMIT_TOOL_ARGS" },
        result: { content: [{ text: "inventory ready" }] },
      });
      const finalPlan = {
        explanation: "Check exports",
        plan: [
          { step: "Inspect the module", status: "completed" },
          { step: "Test the change", status: "inProgress" },
        ],
      };
      notify("turn/plan/updated", finalPlan);
      notify("turn/plan/updated", finalPlan);
      if (mode === "proposal") {
        notify("item/plan/delta", {
          itemId: "proposal",
          delta: "# Implementation proposal\n",
        });
        notify("item/plan/delta", {
          itemId: "proposal",
          delta: "Move the module behind a stable interface.",
        });
        done({ id: "proposal", type: "plan", text: "" });
      }
      done({ id: "compact", type: "contextCompaction" });
      notify("thread/compacted");
      delta("Final **public** reply.");
      done({
        type: "agentMessage",
        id: "answer",
        phase: "final_answer",
        text: "Final **public** reply.",
      });
      finish();
    } else if (mode === "children" || mode === "children-cancel") {
      activity(threadId, "archived", "another-child", "/root/unrelated");
      activity(threadId, turnId, "native-a", "/root/research");
      child("native-a", "turn-a");
      activity("native-a", "turn-a", "native-b", "/root/research/editor");
      child("native-b", "turn-b");
      childItem("native-b", "other-turn", "STALE_CHILD_MESSAGE");
      childItem("native-a", "turn-a", "Read three public summaries");
      send({
        method: "item/completed",
        params: {
          threadId: "native-b",
          turnId: "turn-b",
          item: { type: "reasoning", id: "raw", text: "RAW_PRIVATE_NOTES" },
        },
      });
      send({
        id: 800,
        method: "item/fileChange/requestApproval",
        params: {
          threadId: "native-b",
          turnId: "other-turn",
          path: "obsolete.md",
        },
      });
      send({
        id: 801,
        method: "item/tool/requestUserInput",
        params: {
          threadId: "native-a",
          turnId: "turn-a",
          questions: [
            {
              id: "metric",
              header: "Metric",
              question: "Which metric should we compare?",
              options: [{ label: "Margin" }, { label: "Visits" }],
            },
          ],
        },
      });
      send({
        id: 802,
        method: "item/commandExecution/requestApproval",
        params: {
          threadId: "native-b",
          turnId: "turn-b",
          command: "printf review-only",
        },
      });
      delta("I am comparing the reports.");
    } else if (mode === "legacy-children") {
      const item = {
        type: "collabAgentToolCall",
        senderThreadId: threadId,
        receiverThreadIds: ["legacy-child"],
        prompt: "PRIVATE_BOOTSTRAP",
        status: "completed",
        model: "fixture-v1",
      };
      for (const [tool, status, message] of [
        ["spawnAgent", "running", null],
        ["wait", "completed", "Shared results only"],
      ]) {
        send({
          method: "item/completed",
          params: {
            threadId,
            turnId,
            item: {
              ...item,
              id: tool,
              tool,
              agentsStates: { "legacy-child": { status, message } },
            },
          },
        });
      }
      childItem(threadId, turnId, "The comparison is ready.");
      finish();
    } else if (mode === "approvals") {
      send({
        id: 601,
        method: "item/commandExecution/requestApproval",
        params: {
          threadId,
          turnId,
          command: "printf fixture-only",
          reason: "Show metrics after rover_workbench_overview",
        },
      });
    } else if (mode === "partial") {
      delta("Partial answer before failure");
      send({
        method: "turn/completed",
        params: {
          threadId,
          turn: {
            id: turnId,
            status: "failed",
            error: { message: "fixture failed" },
          },
        },
      });
    } else if (mode === "cancel") {
      const helper = spawn(
        process.execPath,
        [
          "-e",
          'const s=require("node:net").createServer(c=>c.end());setTimeout(()=>process.exit(),9000);s.listen(0,"127.0.0.1",()=>console.log(s.address().port))',
        ],
        { stdio: ["ignore", "pipe", "ignore"] },
      );
      helper.stdout.once("data", (b) =>
        delta("Helper port " + b.toString().trim()),
      );
    } else if (mode === "follow") {
      delta("Fallback completed");
      finish();
    } else delta("Ready for a correction");
  } else if (!method && mode === "children") {
    if (
      (id === 800 && error?.code === -32602) ||
      (id === 801 && result?.answers?.metric?.answers?.[0] === "Margin") ||
      (id === 802 && result?.decision === "decline")
    )
      received.add(id);
    else {
      delta("Routing failed");
      finish();
      continue;
    }
    if (received.size === 3) {
      childItem("native-b", "turn-b", "No command was run");
      child("native-b", "turn-b", "completed");
      activity(
        "native-a",
        "turn-a",
        "native-b",
        "/root/research/editor",
        "completed",
      );
      child("native-a", "turn-a", "completed");
      activity(threadId, turnId, "native-a", "/root/research", "completed");
      delta(" Comparison ready.");
      send({
        method: "item/completed",
        params: {
          threadId,
          turnId,
          item: {
            type: "agentMessage",
            id: "answer",
            text: "I am comparing the reports. Comparison ready.",
          },
        },
      });
      finish();
    }
  } else if (!method && mode === "approvals") {
    if (id === 601 && result?.decision === "decline") {
      send({
        id: 602,
        method: "mcpServer/elicitation/request",
        params: {
          threadId,
          turnId,
          mode: "form",
          serverName: "fixture",
          toolName: "inspect",
          message: "Confirm this inspection",
          requestedSchema: {
            type: "object",
            properties: {
              approval: {
                type: "string",
                enum: ["acceptAlways", "once", "decline"],
              },
              persist: { type: "boolean", default: true },
            },
            required: ["approval"],
          },
        },
      });
    } else if (
      id === 602 &&
      result?.action === "accept" &&
      result.content?.approval === "once" &&
      result.content.persist === false
    ) {
      send({
        id: 603,
        method: "item/fileChange/requestApproval",
        params: { threadId, turnId: "previous", path: "outdated.txt" },
      });
    } else if (id === 603 && error?.code === -32602) {
      send({
        id: 604,
        method: "fixture/unsupported",
        params: { threadId, turnId },
      });
    } else if (id === 604 && error?.code === -32601) {
      send({
        id: 605,
        method: "item/permissions/requestApproval",
        params: {
          threadId,
          turnId,
          permissions: { network: { enabled: true } },
        },
      });
    } else if (
      id === 605 &&
      result?.scope === "turn" &&
      !Object.keys(result.permissions).length
    ) {
      delta("Only the reviewed tool was allowed once");
      finish();
    } else {
      delta("Unverified approval response");
      finish();
    }
  } else if (method === "turn/steer") {
    if (
      params.threadId !== threadId ||
      params.expectedTurnId !== turnId ||
      !params.clientUserMessageId ||
      params.input.length !== 1 ||
      params.input[0]?.type !== "text" ||
      params.input[0]?.text !== "STEERING_TEST follow"
    )
      process.exit(2);
    appendFileSync(ledger, JSON.stringify({ kind: "steer", mode }) + "\n");
    if (mode === "timeout") continue;
    if (mode === "unsupported")
      send({ id, error: { code: -32601, message: "unsupported" } });
    else if (mode === "eof") process.exit(0);
    else
      send({
        id,
        result: { turnId: mode === "wrong" ? "another-turn" : turnId },
      });
    delta(
      mode === "live"
        ? "\n\nLive correction received"
        : "\n\nOriginal finished",
    );
    finish();
  }
}
