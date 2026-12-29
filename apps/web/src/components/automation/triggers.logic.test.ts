import { describe, it, expect } from "vitest";
import type { Worktree, Thread, BotConfig } from "@prism-rover/protocol";
import { acceptsTrigger, targetFields, choicesFor, webhookExample } from "./triggers.logic";
const tree = {
  id: "wt",
  repoId: "pr",
  status: "ready",
  targetId: "local",
  branch: "main",
} as Worktree;
const model = {
  provider: "api",
  profileId: "prod",
  instanceId: "shop",
  model: "org/code",
  reasoningEffort: "medium",
};
const session = { id: "t", repoId: "pr", worktreeId: "wt", ...model } as Thread;
describe("Automation drafts", () => {
  it("preserves each model field and never treats a label as the provider", () => {
    expect(targetFields("tree", model, tree)).toMatchObject({
      ...model,
      mode: "tree",
      repoId: "pr",
      worktreeId: "wt",
    });
    expect(
      targetFields("reuse", { provider: "claude_code" }, tree, session),
    ).toMatchObject({ ...model, threadId: "t" });
    expect(
      targetFields("bot", model, tree, session, {
        id: "ci",
        enabled: true,
        provider: "codex",
      } as BotConfig),
    ).toEqual({ ownerId: "bot:ci", provider: "", mode: "reuse" });
  });
  it("removes ineligible or moved recipients instead of guessing", () => {
    const sessions = [
      session,
      ...[
        { roleId: "delegate:a" },
        { roleId: "bot:b" },
        { worktreeId: "2" },
        { sideChatParentId: "x" },
        { lifecycle: "trashed" },
        { profileId: "" },
      ].map((change) => ({ ...session, ...change }) as Thread),
    ];
    expect(choicesFor(session, sessions)).toEqual([session]);
    expect(targetFields("session", { provider: "api" }, tree)).toBeUndefined();
    expect(targetFields("reuse", model, tree, sessions[1])).toBeUndefined();
    expect(targetFields("bot", model, tree, session)).toBeUndefined();
    expect(
      targetFields("tree", model, { ...tree, status: "removing" }),
    ).toBeUndefined();
  });
  it("only generates a loopback example with a terminal key prompt", () => {
    const url = "http://127.0.0.1:45678/api/v1/webhooks/local";
    for (const bad of [url + "'echo", url.replace("127.0.0.1", "example.org")])
      expect(webhookExample(bad, "sig")).toBeUndefined();
    expect(webhookExample(url, "sig\nbody")).toBeUndefined();
    expect(webhookExample(url, "sig")).toContain("getpass");
    expect(webhookExample(url, "sig")).toContain("--noproxy");
  });
});

it("only reopens recognized trigger drafts with a typed, revision-bound baseline",()=>{
  const draft={mode:"session",treeId:"wt",repoId:"pr",threadId:"",botId:"",runtime:model,
    kind:"cron",spec:"0 * * * *",missed:"skip",name:"Schedule",prompt:"Check"};
  expect(acceptsTrigger(draft)).toBe(true);
  expect(acceptsTrigger({...draft,kind:"__proto__"})).toBe(false);
  expect(acceptsTrigger({...draft,runtime:{...model,profileId:{}}})).toBe(false);
  const initial={id:"old",revision:"v1",createdAt:"2026-12-01",maxBudgetUsd:"20"};
  expect(acceptsTrigger({...draft,initial})).toBe(true);
  expect(acceptsTrigger({...draft,initial:{...initial,revision:""}})).toBe(false);
});
