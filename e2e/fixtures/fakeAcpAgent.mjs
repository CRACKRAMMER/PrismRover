#!/usr/bin/env node
// Deterministic cross-platform Fake ACP (Agent Client Protocol, JSON-RPC 2.0 over stdio) agent
// for PrismRover E2E tests. Injected solely via standard cli_overrides / binary_override.

import { createInterface } from "node:readline";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { execFile } from "node:child_process";

const send = (obj) => {
  process.stdout.write(JSON.stringify(obj) + "\n");
};

const rl = createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

let pendingPerm = null;
let mcp;
function checkContract(frame, patch = false) {
  const finish = (text) => {
    send({jsonrpc:"2.0",method:"session/update",params:{update:{sessionUpdate:"agent_message_chunk",content:{text}}}});
    send({jsonrpc:"2.0",id:frame.id,result:{stopReason:"end_turn"}});
  };
  if(!mcp?.command) return finish("MISSING_MCP_SERVER");
  const env = Object.fromEntries(mcp.env.map(({name,value})=>[name,value]));
  const child=execFile(mcp.command,mcp.args,{env:{HOME:process.env.HOME,PATH:process.env.PATH,...env},timeout:35_000},(err,stdout)=>{
    if(err)return finish("MCP_PROCESS_ERROR");
    try{
      const replies=stdout.trim().split("\n").map(JSON.parse);
      const tools=replies.find(r=>r.id===2).result.tools.map(t=>t.name);
      if(!tools.includes("bi__selected")||tools.includes("bi__studio")||tools.includes("bi__save"))return finish("MCP_WRONG_CATALOG");
      const reply=replies.find(r=>r.id===3);
      if(patch){
        if(!tools.includes("bi__patch"))return finish("PATCH_NOT_DECLARED");
        return finish(reply.error || reply.result?.isError ? "ACP_EDIT_DENIED" : "ACP_EDIT_CALLED");
      }
      const result=reply.result;
      if(result.isError)return finish("MCP_CALL_FAILED");
      const data=JSON.parse(result.content[0].text);
      return finish(data.rows[0][0]==="North"&&data.rows[0][1]===122&&!data.internal&&!data.connection?"ACP_CONFIRMED_CHART":"MCP_UNEXPECTED_RESULT");
    }catch{return finish("MCP_INVALID_REPLY")}
  });
  for(const [id,method,params] of [[1,"initialize",{}],[2,"tools/list",{}],[3,"tools/call",patch ? {name:"bi__patch",arguments:{title:"Not approved"}} : {name:"bi__selected",arguments:{}}]]){
    child.stdin.write(JSON.stringify({jsonrpc:"2.0",id,method,params})+"\n");
  }
  child.stdin.end();
}

function handlePrompt(frame) {
  const parts = Array.isArray(frame.params?.prompt) ? frame.params.prompt : [];
  const promptText = parts
    .map((p) => (typeof p?.text === "string" ? p.text : ""))
    .join("\n")
    .trim();

  if (promptText.includes("[ACP_BI_PATCH]")) return checkContract(frame, true);
  if (promptText.includes("[ACP_BI_CHART]")) return checkContract(frame);
  if (promptText.includes("[ACP_STDERR_CRASH]")) {
    process.stderr.write(
      "FAKE_STDERR_DIAG_MARKER: Permission denied for /private/test-file.py\nPROBE_TOKEN=NOT_A_SECRET\nprint(\"private test statement\")\n",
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
        message: "FAKE_ACP_SCRIPTED_ERROR: /private/test-file.py PROBE_TOKEN=NOT_A_SECRET",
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
    mcp = frame.params?.mcpServers?.find(s=>s.name==="prismrover");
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
