import { expect, test } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { writeFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { withChat } from "../fixtures/chat";
import type { DurableWorkflowRunView as Run, DurableWorkflowView as Workflow } from "../../packages/protocol/schema";

const gate = {id:"ask",kind:"human_signal",title:"Confirm delivery",prompt:"Ship now?"};
const verify = {id:"verify",kind:"shell_verify",title:"Inspect Git status",command:"git status --short"};
const commit = {id:"deliver",kind:"git_commit",title:"Commit staged changes",commitMessage:"reviewed output"};
const decision = ({run}:Run) => ({runId:run.id, approved:true, expectedRevision:run.runRevision,
  attempt:run.activeAttempt, requestId:run.activeRequestId, decisionId:"fixture_"+run.id});

test("19 · frozen workflows commit only the reviewed index and never auto-stage other files",async ({page})=>{
  await withChat(page,async ({host,repoPath})=>{
    const {worktrees:[tree]}=await host.rpcCall<{worktrees:{id:string;repoId:string}[]}>("worktree.list");
    const define=(steps:object[],patch={})=>host.rpcCall<{workflow:Workflow}>("workflow.upsert",{
      name:"Deliver",repoId:tree.repoId,steps,...patch,
    });
    const start=(workflow:Workflow)=>host.rpcCall<Run>("workflow.start",{
      workflowId:workflow.id,expectedVersion:workflow.version,worktreeId:tree.id,
    });
    const git=(...args:string[])=>execFileSync("git",args,{cwd:repoPath,encoding:"utf8"}).trim();
    await expect(define([gate,gate])).rejects.toThrow();
    await expect(define([commit])).rejects.toThrow();
    await expect(start((await define([gate],{enabled:false})).workflow)).rejects.toThrow();
    await expect(start((await define([gate],{repoId:"unrelated"})).workflow)).rejects.toThrow();
    const {workflow}=await define([gate,commit]);
    await writeFile(join(repoPath,"notes.md"),"unsaved original");
    await writeFile(join(repoPath,"review.md"),"initial");
    git("add","--","review.md");
    const staged=async ()=>{
      const {branch,headSha,indexTree}=await host.rpcCall<{branch:string;headSha:string;indexTree:string}>("git.status",{worktreeId:tree.id});
      return {branch,headSha,indexTree};
    };
    const first=await staged();
    const run=await start(workflow);
    expect(run.run.status).toBe("waiting_signal");
    const id=workflow.id;
    await define([gate,verify],{id,expectedVersion:workflow.version});
    await expect(start(workflow)).rejects.toThrow();
    await expect(define([verify],{id,expectedVersion:workflow.version})).rejects.toThrow();
    await expect(host.rpcCall("workflow.delete",{id,expectedVersion:workflow.version})).rejects.toThrow();
    await expect(host.rpcCall("workflow.signal",{runId:run.run.id,approved:true})).rejects.toThrow();
    await expect(host.rpcCall("workflow.signal",decision(run))).rejects.toThrow();
    await writeFile(join(repoPath,"review.md"),"approved");
    git("add","--","review.md");
    await expect(host.rpcCall("workflow.signal",{...decision(run),expected:first})).rejects.toThrow();
    const expected=await staged();
    await expect(host.rpcCall("workflow.signal",{...decision(run),expectedIndexTree:expected.indexTree})).rejects.toThrow();
    const signal={...decision(run),expected};
    git("switch","-c","temporary");
    expect((await staged()).indexTree).toEqual(expected.indexTree);
    await expect(host.rpcCall("workflow.signal",signal)).rejects.toThrow(/changed/);
    await expect(host.rpcCall("git.diff",{worktreeId:tree.id,expected,staged:true,path:"review.md"})).rejects.toThrow(/changed/);
    git("switch",expected.branch);
    const moved=git("commit-tree","HEAD^{tree}","-p","HEAD","-m","New base");
    git("update-ref","HEAD",moved,expected.headSha);
    expect((await staged()).indexTree).toEqual(expected.indexTree);
    await expect(host.rpcCall("workflow.signal",signal)).rejects.toThrow(/changed/);
    expect(git("log","-1","--format=%s")).toBe("New base");
    signal.expected=await staged();
    await host.rpcCall("workflow.signal",signal);
    const replay=await host.rpcCall<Run>("workflow.signal",signal);
    expect(replay.run.status).toBe("completed");
    for (const stale of [{expected:first},{expected},{expected:{...signal.expected,branch:"temporary"}},{expectedRevision:0},{stepId:"other"},{attempt:9},{response:"changed"}])
      await expect(host.rpcCall("workflow.signal",{...signal,...stale})).rejects.toThrow();
    expect(replay.steps[1].stepKind).toBe("git_commit");
    expect(git("show","HEAD:review.md")).toBe("approved");
    expect(git("log","--oneline","--","review.md").split("\n")).toHaveLength(1);
    expect(git("status","--short")).toContain("?? notes.md");
    expect(await readFile(join(repoPath,"notes.md"),"utf8")).toBe("unsaved original");
  });
});

test("19 · workflow run returns early, can cancel a streaming turn and refuses changed profiles",async ({page})=>{
  await withChat(page,async ({host,api,profileId})=>{
    const {worktrees:[tree]}=await host.rpcCall<{worktrees:{id:string;repoId:string}[]}>("worktree.list");
    const prompt={id:"inspect",kind:"agent_prompt",title:"Inspect sources",provider:"api",model:"fixture",profileId,prompt:"Wait for cancellation"};
    const create=async (first:object)=>(await host.rpcCall<{workflow:Workflow}>("workflow.upsert",{
      repoId:tree.repoId,name:"Inspect",steps:[first,verify],
    })).workflow;
    const run=(wf:Workflow)=>host.rpcCall<Run>("workflow.start",{workflowId:wf.id,worktreeId:tree.id});
    const list=async (id:string)=>(await host.rpcCall<{runs:Run[]}>("workflow.runs",{workflowId:id})).runs[0];
    await expect(create({...prompt,profileId:""})).rejects.toThrow();
    const wf=await create(prompt);
    let finish!:()=>void;
    api.enqueue({kind:"sse_text",chunks:["IN_FLIGHT"],waitBeforeFinish:new Promise<void>(r=>{finish=r})});
    try {
      const r=await run(wf);
      expect(r.run.status).toBe("running");
      await expect.poll(()=>api.requests.length).toBe(1);
      const stopped=await host.rpcCall<Run>("workflow.cancel",{runId:r.run.id});
      expect(stopped.run.status).toBe("cancelled");
      await expect.poll(async ()=>(await host.rpcCall<{activeTurns:number}>("engine.status")).activeTurns).toBe(0);
    } finally { finish(); }
    expect((await list(wf.id)).steps.map(s=>s.status)).toEqual(["cancelled","pending"]);
    await host.rpcCall("provider.upsertProfile",{id:profileId,name:"Changed",protocol:"openai_compat",model:"new",baseUrl:api.baseUrl,apiKey:"dummy"});
    const drift=await run(wf);
    expect(drift.run.status).toBe("failed");
    expect(drift.run.lastError).toContain("changed");
    expect(api.requests).toHaveLength(1);
  });
});


test("19 · design, reorder, review, deliver and inspect on a narrow screen without a model",async ({page})=>{
  await withChat(page,async ({api,repoPath})=>{
    const git=(...args:string[])=>execFileSync("git",args,{cwd:repoPath,encoding:"utf8"}).trim();
    await writeFile(join(repoPath,"scope.md"),"approved selection");
    git("add","--","scope.md");
    await page.getByTestId("nav-automations").click();
    await page.getByTestId("automations-subtabs").getByText("Workflows",{exact:true}).click();
    const panel=page.getByTestId("workflow-studio");
    const click=(name:string)=>panel.getByRole("button",{name,exact:true}).click();
    await page.getByTestId("orchestration-new").click();
    await page.getByTestId("create-workflows").click();
    await panel.getByLabel("Workflow name",{exact:true}).fill("Review before release");
    await click("Add step");
    await click("Add Commit staged files");
    await expect(panel.locator(".flow-node")).toHaveCount(2);
    await click("Move down · Review");
    await expect(panel.getByRole("button",{name:"Save workflow"})).toBeDisabled();
    await click("Move up · Review");
    await panel.getByLabel("Commit message",{exact:true}).fill("checked scope");
    const save=panel.getByRole("button",{name:"Save workflow",exact:true});
    const centerGap = (btn:typeof save)=>btn.evaluate(el=>{
      const icon=el.querySelector("svg")!.getBoundingClientRect();
      const range=document.createRange();
      range.selectNodeContents(el.lastChild!);
      const text=range.getBoundingClientRect();
      return Math.abs(icon.y+icon.height/2-text.y-text.height/2);
    });
    expect(await centerGap(save)).toBeLessThan(4);
    expect(await save.evaluate(e=>getComputedStyle(e).backgroundColor)).not.toBe("rgba(0, 0, 0, 0)");
    expect(await panel.getByLabel("Workflow name",{exact:true}).evaluate(e=>e.clientHeight)).toBeGreaterThan(30);
    if(process.env.PRISM_EVIDENCE)await panel.screenshot({path:join(process.env.PRISM_EVIDENCE,"workflow.png")});
    await click("Save workflow");
    await click("Run");
    await expect(panel.locator(".flow-preview")).toContainText("scope.md");
    await page.setViewportSize({width:390,height:812});
    await expect(panel).toBeVisible();
    await expect.poll(()=>panel.evaluate(el=>el.scrollWidth-el.clientWidth)).toBeLessThan(4);
    await expect(panel.locator(".flow-preview")).toContainText("scope.md");
    expect(await centerGap(panel.getByRole("button",{name:"Review changes"}))).toBeLessThan(4);
    const field=panel.getByLabel("Review note",{exact:true});
    await field.fill("checked staged files");
    await click("Review changes");
    const preview=page.getByTestId("workflow-patch");
    await expect(preview).toContainText("approved selection");
    await expect.poll(()=>panel.evaluate(el=>el.scrollWidth-el.clientWidth)).toBeLessThan(4);
    await expect(preview.getByRole("button",{name:"Unstage",exact:true})).toHaveCount(0);
    await expect(field).toHaveValue("checked staged files");
    await click("Refresh staged files");
    await expect(preview).toContainText("approved selection");
    await expect(field).toHaveValue("checked staged files");
    if(process.env.PRISM_EVIDENCE)await page.screenshot({path:join(process.env.PRISM_EVIDENCE,"workflow-narrow.png")});
    await click("Approve and commit");
    await expect(panel.locator(".flow-run[data-status=completed]")).toHaveCount(1);
    expect(git("log","-1","--format=%s")).toBe("checked scope");
    await page.setViewportSize({width:1250,height:840});
    await click("Delete · Review before release");
    await click("Delete workflow");
    await expect(panel.locator(".flow-template")).toHaveCount(0);
    await expect(panel.locator(".flow-run")).toHaveCount(1);
    expect(api.requests).toHaveLength(0);
  });
});
