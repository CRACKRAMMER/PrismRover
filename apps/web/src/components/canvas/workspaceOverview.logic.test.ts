import { it, expect } from "vitest";
import type {
  ThreadEvent,
  Thread,
  GitDiffResult,
  Worktree,
  PtySession,
  PortForward,
} from "@prism-rover/protocol";
import {
  changeTotals,
  handoffIdentity,
  conversationPlans,
  planTitle,
  currentChildren,
  workspaceActivity,
} from "./workspaceOverview.logic";

it("does not turn a planned input or regular response into a plan", () => {
  const events = [
    { kind: "user_message", turn: 1, payload: { mode: "plan", text: "ask" } },
    {
      kind: "assistant_message",
      turn: 1,
      payload: { text: "Only a question?" },
    },
    {
      kind: "assistant_message",
      turn: 2,
      payload: { text: "# Release\nstuff", isPlan: true },
    },
    { kind: "plan", turn: 2, payload: { steps: [{ title: "Draft" }] } },
    { kind: "plan", turn: 2, payload: { steps: [{ title: "Review" }] } },
    { kind: "plan", turn: 3, payload: { steps: [] } },
  ] as ThreadEvent[];
  const plans = conversationPlans(events);
  expect([...plans.keys()]).toEqual([2]);
  expect(planTitle(plans.get(2)!, false)).toBe("Plan 2 · Release");
  expect(plans.get(2)!.steps!.payload.steps[0].title).toBe("Review");
});
it("uses the latest delegated activity and isolates objects by worktree", () => {
  const events = ["working", "idle"].map(
    (status, i) =>
      ({
        id: "k" + i,
        turn: i,
        kind: "delegation",
        payload: { delegation: { provider: "api", threadId: "c", status } },
      }) as ThreadEvent,
  );
  expect(currentChildren(events).map((t) => t.status)).toEqual(["idle"]);
  const shell = { worktreeId: "here", status: "running" } as PtySession;
  const port = { worktreeId: "here", status: "active" } as PortForward;
  expect(
    workspaceActivity(
      "here",
      [
        shell,
        { ...shell, internalMirror: true },
        { ...shell, worktreeId: "there" },
      ],
      [port, { ...port, worktreeId: "there" }],
    ),
  ).toEqual({ terminals: [shell], ports: [port] });
  const tree = { id: "here", additions: 3, deletions: 1 } as Worktree;
  const diff = {
    worktreeId: "there",
    totalAdditions: 9,
    totalDeletions: 2,
  } as GitDiffResult;
  expect(changeTotals(tree, diff)).toEqual({ plus: 3, minus: 1 });
  const full={...diff,worktreeId:tree.id,baseRef:"HEAD"};
  expect(changeTotals(tree,full)).toEqual({ plus:9,minus:2 });
  expect(changeTotals(tree,{...full,staged:true})).toEqual({ plus:3,minus:1 });
  expect(changeTotals(tree,{...full,ignoreWhitespace:true})).toEqual({ plus:3,minus:1 });
});

it("only offers handoff for controlled idle chats and invalidates confirmation on change", () => {
  const thread={id:"t",worktreeId:"wt",provider:"codex",status:"idle",turnCount:1} as Thread;
  const identity=handoffIdentity(thread,true,false);
  expect(identity).toBeTruthy();
  expect(handoffIdentity(thread,false,false)).toBeNull();
  expect(handoffIdentity(thread,true,true)).toBeNull();
  expect(handoffIdentity(undefined,true,false)).toBeNull();
  for(const extra of [{status:"working"},{status:"blocked"},{provider:"api"},{lifecycle:"archived"},{sideChatParentId:"p"}]){
    expect(handoffIdentity({...thread,...extra} as Thread,true,false)).toBeNull();
  }
  for(const change of [{provider:"claude_code"},{turnCount:2},{instanceId:"x"},{worktreeId:"other"},{stateVersion:4},{model:"other"}]){
    expect(handoffIdentity({...thread,...change} as Thread,true,false)).not.toEqual(identity);
  }
});
