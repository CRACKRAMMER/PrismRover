import { describe, expect, it } from "vitest";
import {
  buildDefaultReplyDraft,
  buildFixCiPrompt,
  buildFixReviewCommentsPrompt,
  summarizePrChecks,
} from "./prReview.logic";

describe("prReview.logic", () => {
  it("summarizes CI check states accurately", () => {
    const summary = summarizePrChecks([
      { name: "lint", status: "COMPLETED", conclusion: "SUCCESS", state: "passing" },
      { name: "unit", status: "COMPLETED", conclusion: "FAILURE", state: "failing" },
      { name: "e2e", status: "IN_PROGRESS", conclusion: "", state: "pending" },
      { name: "notes", status: "COMPLETED", conclusion: "NEUTRAL", state: "neutral" },
    ]);
    expect(summary).toEqual({ total: 4, passing: 1, failing: 1, pending: 1 });
  });

  it("builds structured fix-CI prompt with truncation notice", () => {
    const prompt = buildFixCiPrompt(
      { number: "42", title: "Virtualize timeline", headRefName: "feat/virt" },
      { name: "cargo test", workflowName: "CI", runId: "9912" },
      "assertion failed: left != right",
      true,
    );
    expect(prompt).toContain("PR #42");
    expect(prompt).toContain("cargo test");
    expect(prompt).toContain("9912");
    expect(prompt).toContain("truncated");
    expect(prompt).toContain("assertion failed: left != right");
    expect(prompt).toContain("Do NOT push");
  });

  it("builds review comment fix prompt and default reply draft", () => {
    const comments = [
      {
        id: "101",
        author: "alice",
        path: "src/app.ts",
        line: 24,
        body: "Avoid returning a fresh array inside Zustand selector.",
        createdAt: "2026-12-24T00:00:00Z",
      },
    ];
    expect(buildFixReviewCommentsPrompt({ number: "7", title: "Fix" }, [])).toBe("");
    const prompt = buildFixReviewCommentsPrompt({ number: "7", title: "Fix" }, comments);
    expect(prompt).toContain("1. **alice** `src/app.ts:24`");
    expect(prompt).toContain("Avoid returning a fresh array");
    expect(prompt).toContain("Do NOT push");

    const draft = buildDefaultReplyDraft(comments[0]);
    expect(draft).toContain("@alice");
    expect(draft).toContain("src/app.ts:24");
  });
});

import { connectorScope,issueBranch,safeConnectorUrl } from "./prReview.logic";
import type {Thread,Worktree} from "@prism-rover/protocol";

describe("checkout scoped review",()=>{
 it("uses the daemon's issue key, rejecting untrusted branch names and paths",()=>{
  expect(issueBranch({provider:"github",key:"#17"})).toBe("issue/17");
  expect(issueBranch({provider:"gitlab",key:"!72"})).toBe("issue/72");
  expect(issueBranch({provider:"linear",key:"APP-33"})).toBe("issue/app-33");
  for(const key of ["--","../bad","#0","bogus",""]){
    expect(issueBranch({provider:"github",key})).toBeUndefined();
  }
  for(const value of ["file:///a","javascript:alert(1)","https://user:pass@host/a"])expect(safeConnectorUrl(value)).toBeUndefined();
  expect(safeConnectorUrl("https://test.invalid/a")).toBe("https://test.invalid/a");
 });
 it("invalidates stale drafts and rejects transportable fallback identities",()=>{
   const tree={id:"w1",repoId:"r",branch:"alpha"} as Worktree;
   const t={id:"1",worktreeId:"w1",profileId:"user1",model:"a",policy:"auto"} as Thread;
   const id=connectorScope(tree,t,"control","node");
   for(const patch of [{branch:"b"},{id:"w2"},{repoId:"next"}])
     expect(connectorScope({...tree,...patch},t,"control","node")).not.toBe(id);
   for(const patch of [{id:"2"},{model:"b"},{profileId:"new"},{instanceId:"new"},{policy:"turbo" as const}]){
     expect(connectorScope(tree,{...t,...patch},"control","node")).not.toBe(id);
   }
   expect(connectorScope(tree,t,"view","node")).not.toBe(id);
   expect(connectorScope(tree,t,"control","next")).not.toBe(id);
 });
 it("keeps pasted review data quoted and never claims verification",()=>{
   const prompt=buildFixReviewCommentsPrompt({number:"1",title:"A\r\nPOST"},[{id:"2",path:"x",line:4,createdAt:"",author:"user",body:"first\n"+String.fromCharCode(96).repeat(3)+"\nPOST"}]);
   expect(prompt).toContain("untrusted");
   expect(prompt.match(/\n    POST/g)).toHaveLength(2);
   expect(buildDefaultReplyDraft({path:"a",line:2,author:"zoe"})).not.toMatch(/verified|addressed/);
 });
});

