import { describe, expect, it } from "vitest";
import type {
  NeedsYouItem,
  PermissionRequest,
  QuestionRequest,
  Thread,
} from "@prism-rover/protocol";
import {
  answerPayload,
  chooseDecision,
  decisionOwner,
  pickAnswer,
  requestIdentity,
  writeAnswer,
  type AnswerDraft,
  collectUnifiedNeedsYou,
  isDelegatedThread,
} from "./needsYou.logic";

describe("needsYou.logic", () => {
  const perm = {
    id: "perm_1",
    threadId: "th_a",
    status: "pending",
    title: "Run cargo test",
    command: "cargo test",
    createdAt: "2026-12-24T10:00:00Z",
  } as PermissionRequest;

  const question = {
    id: "q_1",
    threadId: "th_b",
    status: "pending",
    source: "mcp",
    title: "Choose DB",
    questions: [{ id: "q1", prompt: "SQLite or Postgres?", options: [], multiSelect: false }],
    createdAt: "2026-12-24T10:05:00Z",
  } as unknown as QuestionRequest;

  const quotaAlert: NeedsYouItem = {
    id: "blk_th_c",
    kind: "quota_429",
    threadId: "th_c",
    worktreeId: "wt_1",
    repoId: "r_1",
    title: "Rate limited on th_c",
    detail: "429 Too Many Requests",
    severity: "warning",
    createdAt: "2026-12-24T10:02:00Z",
  };

  const threads = [
    { id: "th_a", title: "Thread A", status: "blocked", provider: "codex" },
    { id: "th_b", title: "Thread B", status: "blocked", provider: "codex" },
    { id: "th_c", title: "Thread C", status: "blocked", provider: "api" },
  ] as Thread[];

  it("collects and deduplicates pending permissions, questions, and 429 alerts without duplicating blocked threads", () => {
    const items = collectUnifiedNeedsYou({
      permissions: [perm],
      questions: [question],
      needsYou: [quotaAlert],
      threads,
    });
    expect(items.map((i) => i.id)).toEqual(["q_1", "blk_th_c", "perm_1"]);
  });

  it("keeps the current request selected, regardless of arrival order or a host switch", () => {
    const [a, b] = collectUnifiedNeedsYou({permissions: [perm, perm], questions: [question], threads: [], needsYou: []});
    const key = requestIdentity("host-a", a);
    expect(key).not.toBe(requestIdentity("host-b", a));
    expect(key).not.toBe(requestIdentity("host-a", {...a, createdAt: "later"}));
    const entries = [{key: requestIdentity("host-a", b)}, {key}];
    expect(chooseDecision(entries, key)).toBe(entries[1]);
    expect(chooseDecision(entries.slice(0, 1), key)).toBe(entries[0]);
    expect(chooseDecision([], key)).toBeUndefined();
  });

  it("routes side decisions to the source until promotion, without treating them as delegated",()=>{
    const root={id:"root",worktreeId:"w",repoId:"r"} as Thread;
    const side={...root,id:"child",sideChatParentId:"root",parentThreadId:"root"};
    expect(decisionOwner(side.id,[root,side])).toBe(root.id);
    expect(isDelegatedThread(side)).toBe(false);
    for(const patch of [{worktreeId:"other"},{repoId:"x"},{sideChatParentId:""},{parentThreadId:"other"}]){
      expect(decisionOwner(side.id,[root,{...side,...patch}])).toBe(side.id);
    }
  });

  it("only routes explicit local delegations to their owner, never independent forks", () => {
    const group = [
      {id: "a", repoId: "r"},
      {id: "b", repoId: "r", parentThreadId: "a", roleId:"delegate:a:run"},
      {id: "c", repoId: "r", parentThreadId: "b", roleId:"consult:b:read"},
      {id: "d", repoId: "r", parentThreadId: "b"},
      {id: "e", repoId: "r2", parentThreadId: "a", roleId:"consult:a:query"},
    ] as Thread[];
    expect(decisionOwner("c", group)).toBe("a");
    expect(decisionOwner("d", group)).toBe("d");
    expect(decisionOwner("e", group)).toBe("e");
    expect(isDelegatedThread({parentThreadId:"a", roleId:"consult:b:read"})).toBe(false);
    group[1].parentThreadId = "c";
    group[1].roleId = "delegate:c";
    expect(decisionOwner("c", group)).toBe("c");
  });

  it("requires each reply, deduplicates multi-select and keeps a custom answer exclusive", () => {
    const single = {...question.questions[0], id:"__proto__", options:[{ id:"a", label:"A" }]};
    const multi = {...single, id:"constructor", multiSelect:true};
    const q = {...question, questions: [single, multi]};
    let draft: AnswerDraft = {picks:{}, custom:{}, reason:"", denying:false};
    expect(answerPayload(q, draft)).toBeNull();
    draft = pickAnswer(draft, single, "A");
    expect(answerPayload(q, draft)).toBeNull();
    draft = writeAnswer(draft, single, " B ");
    draft = pickAnswer(draft, multi, "A");
    draft = writeAnswer(draft, multi, "A");
    expect(answerPayload(q, draft)?.[single.id]).toEqual(["B"]);
    expect(answerPayload(q, draft)?.[multi.id]).toEqual(["A"]);
    draft = writeAnswer(draft, multi, "C");
    expect(answerPayload(q, draft)?.[multi.id]).toEqual(["A", "C"]);
    draft = pickAnswer(draft, single, "A");
    expect(answerPayload(q, draft)?.[single.id]).toEqual(["A"]);
    expect(answerPayload({...q, questions:[single, single]}, draft)).toBeNull();
  });
});
