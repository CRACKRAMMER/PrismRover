import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { startFakeLlmServer } from "../fixtures/fakeLlmServer";
import { createTempGitRepo } from "../fixtures/gitRepo";
import { startIsolatedProverd, type IsolatedProverd } from "../fixtures/proverd";

async function events(daemon: IsolatedProverd, threadId: string) {
  return (await daemon.rpcCall<{events: Array<{kind: string;payload: {text?: string;message?:string}}>}>(
    "thread.events", { threadId },
  )).events;
}

const calls = [
  { id: "a", name: "read_file", args: { path: "README.md" } },
  { id: "b", name: "read_file", args: { path: "src/app.ts" } },
];

for (const protocol of ["openai_compat", "anthropic", "gemini"]) {
  test("14 · " + protocol + " replays parallel tools in order without exposing internal blocks", async ({}, info) => {
    const d = await startIsolatedProverd();
    const llm = await startFakeLlmServer();
    try {
      const repo = await createTempGitRepo(d.home);
      await d.rpcCall("repo.add", { path: repo.path });
      const { worktrees: [wt] } = await d.rpcCall<{worktrees:{id:string}[]}>("worktree.list");
      const { profile } = await d.rpcCall<{profile:{id:string}}>("provider.upsertProfile", {
        name: "Fixture", protocol, baseUrl: protocol === "gemini" ? new URL(llm.baseUrl).origin + "/v1beta" : llm.baseUrl, model: "fixture", apiKey: "fixture-only",
      });
      const { thread } = await d.rpcCall<{thread:{id:string}}>("thread.create", {
        worktreeId: wt.id, provider: "api", profileId: profile.id, model: "fixture",
        title: "API contract test", policy: "request_review",
      });
      const geminiParts = [
        { thought: true, text: "private-fixture" },
        ...calls.map((functionCall, i) => ({ functionCall, ...(i ? {} : {thoughtSignature:"opaque-fixture"}) })),
      ];
      const claudeBlocks = calls.map(c => ({ type: "tool_use", id: c.id, name: c.name, input: c.args }));
      const openaiCalls = calls.map(c => ({ type: "function", id: c.id,
        function: { name: c.name, arguments: JSON.stringify(c.args) } }));
      const [first, last] = protocol === "openai_compat" ? [
        { choices: [{finish_reason:"tool_calls",message:{role:"assistant",tool_calls:openaiCalls}}] },
        { choices: [{finish_reason:"stop",message:{role:"assistant",content:"COMPLETE"}}] },
      ] : protocol === "anthropic" ? [
        { content: claudeBlocks, stop_reason: "tool_use" },
        { content: [{ type:"text", text:"COMPLETE" }], stop_reason: "end_turn" },
      ] : [
        { candidates:[{content:{role:"model",parts:geminiParts}, finishReason:"STOP"}] },
        { candidates:[{content:{role:"model",parts:[{text:"COM"},{text:"PLETE"}]}, finishReason:"STOP"}] },
      ];
      llm.enqueue({kind:"json", body:first}, {kind:"json",body:last});
      const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=";
      const image = {type:"image", refId:"tiny", label:"sample.png", mime:"image/png",content:png};
      const request = {threadId:thread.id, text:"Read two project files. 之前 [[ref:tiny]] 之后"};
      await expect(d.rpcCall("thread.prompt", {...request, attachments:[{...image,mime:"image/jpeg"}]})).rejects.toThrow(/image/);
      await d.rpcCall("thread.prompt", {...request, attachments:[image]});
      await expect.poll(async () => (await events(d, thread.id)).find(e => e.kind === "assistant_message")?.payload.text)
        .toBe("COMPLETE");
      expect(llm.requests).toHaveLength(2);
      const [initial, continuation] = llm.requests;
      // Inline image stays in place on every tool iteration, including non-ASCII text boundaries.
      for (const envelope of [initial, continuation]) {
        const seq = (envelope.body.messages ?? envelope.body.contents) as {role:string;parts?:unknown[];content?:unknown[]}[];
        const user = seq.find(m => m.role==="user")!;
        const blocks = user.parts ?? user.content!;
        expect(blocks).toHaveLength(3);
        expect(blocks[0]).toMatchObject({text:expect.stringContaining("之前")});
        expect(blocks[2]).toMatchObject({text:expect.stringContaining("之后")});
        expect(blocks[1]).toMatchObject(protocol === "openai_compat"
          ? {type:"image_url",image_url:{url:"data:image/png;base64,"+png}}
          : protocol === "gemini" ? {inlineData:{mimeType:"image/png",data:png}}
            : {type:"image",source:{type:"base64",media_type:"image/png",data:png}});
      }
      const tools = JSON.stringify(initial.body.tools);
      expect(tools).toContain("read_file");
      expect(tools).not.toContain("swarm_board_read");
      expect(JSON.stringify(await events(d, thread.id))).not.toMatch(/private-fixture|opaque-fixture|fixture-only/);
      const messages = (continuation.body.messages ?? continuation.body.contents) as unknown[];
      if (protocol === "openai_compat") {
        expect(messages.at(-3)).toMatchObject({role:"assistant", tool_calls:openaiCalls});
        expect(messages.at(-2)).toMatchObject({role:"tool", tool_call_id:"a",content:expect.stringContaining("PrismRover E2E")});
        expect(messages.at(-1)).toMatchObject({role:"tool", tool_call_id:"b",content:expect.stringContaining("VERSION")});
      } else if (protocol === "anthropic") {
        expect(tools).toContain("input_schema");
        expect(messages.at(-2)).toEqual({role:"assistant",content:claudeBlocks});
        expect(messages.at(-1)).toMatchObject({role:"user",content:[
          {type:"tool_result",tool_use_id:"a",content:expect.stringContaining("PrismRover E2E")},
          {type:"tool_result",tool_use_id:"b",content:expect.stringContaining("VERSION")},
        ]});
      } else {
        expect(initial.url).toBe("/v1beta/models/fixture:generateContent");
        expect(initial.headers["x-goog-api-key"]).toBe("fixture-only");
        expect(tools).toContain("functionDeclarations");
        expect(messages.at(-2)).toEqual({role:"model", parts:geminiParts});
        expect(messages.at(-1)).toMatchObject({role:"user",parts:[
          {functionResponse:{id:"a",name:"read_file",response:{output:expect.stringContaining("PrismRover E2E")}}},
          {functionResponse:{id:"b",name:"read_file",response:{output:expect.stringContaining("VERSION")}}},
        ]});
      }
    } finally {
      await llm.close();
      await d.cleanup(info);
    }
  });
}

test("14 · changing the endpoint cannot replay a stored key, even for probes or redirects", async ({}, info) => {
  const d = await startIsolatedProverd();
  const first = await startFakeLlmServer();
  const other = await startFakeLlmServer();
  try {
    const config = {name:"Endpoint",protocol:"gemini",model:"fixture",baseUrl:first.baseUrl};
    const {profile} = await d.rpcCall<{profile:{id:string}}>("provider.upsertProfile", {
      ...config, apiKey:"only-for-first",
    });
    const changed = {...config, id:profile.id, baseUrl:new URL(other.baseUrl).origin + "/capture"};
    for (const rpc of ["provider.testProfile","provider.probeProfileModels"]) {
      expect(await d.rpcCall(rpc, changed)).toMatchObject({ok:false});
    }
    await expect(d.rpcCall("provider.upsertProfile", changed)).rejects.toThrow(/endpoint/);
    expect(other.requests).toHaveLength(0);
    // A new, explicit key can be tested. A 403 must not retry with a query string.
    expect(await d.rpcCall("provider.testProfile", {...changed, apiKey:"different"})).toMatchObject({ok:false});
    expect(other.requests).toHaveLength(1);
    expect(other.requests[0].url).toBe("/capture/v1beta/models");
    expect(other.requests[0].headers["x-goog-api-key"]).toBe("different");
    other.resetRequests();
    const repo = await createTempGitRepo(d.home);
    await d.rpcCall("repo.add", { path: repo.path });
    const { worktrees: [wt] } = await d.rpcCall<{worktrees:{id:string}[]}>("worktree.list");
    const {thread} = await d.rpcCall<{thread:{id:string}}>("thread.create", {
      worktreeId:wt.id, provider:"api", profileId:profile.id, model:"fixture", title:"redirect",
    });
    first.enqueue({kind:"json",status:307,headers:{Location:other.baseUrl + "/messages"},body:{error:"only-for-first"}});
    await d.rpcCall("thread.prompt", {threadId:thread.id, text:"test redirect binding"});
    await expect.poll(async () => (await events(d, thread.id)).find(e => e.kind === "error")?.payload.message).toContain("307");
    expect(JSON.stringify(await events(d, thread.id))).not.toContain("only-for-first");
    expect(other.requests).toHaveLength(0);
  } finally {
    await Promise.all([first.close(),other.close()]);
    await d.cleanup(info);
  }
});

test("14 · an invalid batch is refused before its first write", async ({}, info) => {
  const host = await startIsolatedProverd();
  const llm = await startFakeLlmServer();
  try {
    const repo = await createTempGitRepo(host.home);
    const file = join(repo.path, "README.md");
    const before = await readFile(file, "utf8");
    await host.rpcCall("repo.add", { path: repo.path });
    const { worktrees: [wt] } = await host.rpcCall<{worktrees:{id:string}[]}>("worktree.list");
    const { profile } = await host.rpcCall<{profile:{id:string}}>("provider.upsertProfile", {
      name: "Fixture", protocol: "openai_compat", baseUrl: llm.baseUrl, model: "fixture", apiKey: "dummy",
    });
    const { thread } = await host.rpcCall<{thread:{id:string}}>("thread.create", {
      worktreeId: wt.id, provider: "api", profileId: profile.id, title: "Atomic tools", policy: "turbo",
    });
    const tool = (name: string, args: object) => ({
      type: "function", id: name, function: { name, arguments: JSON.stringify(args) },
    });
    llm.enqueue({ kind: "json", body: { choices: [{
      finish_reason: "tool_calls", message: { role: "assistant", tool_calls: [
        tool("edit_file", { path: "README.md", content: "not allowed" }),
        tool("rover_unknown_internal", {}),
      ] },
    }] } });
    await host.rpcCall("thread.prompt", { threadId: thread.id, text: "Exercise declared tools" });
    await expect.poll(async () => (await events(host, thread.id)).find(e => e.kind === "error")?.payload.message)
      .toContain("unavailable tool");
    expect(JSON.stringify(llm.requests[0].body.tools)).toContain("edit_file");
    expect(await readFile(file, "utf8")).toBe(before);
    expect(llm.requests).toHaveLength(1);
  } finally {
    await llm.close();
    await host.cleanup(info);
  }
});
