import {it,expect} from "vitest";
import { acceptedRun, draftIssue, moveStep, newStep, mergeRun, workflowRunTarget, decisionKey, type Run, type Draft } from "./workflow.logic";

const approval = newStep([], "human_signal",false);
const commit = newStep([approval], "git_commit",false);
const draft:Draft = {name:"Deliver", description:"", enabled:true,repoId:"one",baseBranch:"main",steps:[approval,commit]};

it("preserves node IDs and requires explicit review immediately before a commit",()=>{
  const reversed=moveStep(draft.steps,0,1);
  expect(draft.steps[0]).toBe(approval);
  expect(reversed[0].id).toBe(commit.id);
  expect(draftIssue(draft,false)).toBeUndefined();
  expect(draftIssue({...draft,steps:reversed},false)).toContain("review");
  expect(newStep([commit],"shell_verify",false).id).not.toBe(commit.id);
  expect(draftIssue({...draft,steps:[approval,approval]},false)).toBeTruthy();
});
it("does not launch against a fallback repository or a missing checkout",()=>{
  expect(workflowRunTarget(draft,{id:"w",repoId:"two",status:"ready"})).toBeNull();
  expect(workflowRunTarget(draft,{id:"w",repoId:"one",status:"missing"})).toBeNull();
  expect(workflowRunTarget(draft,{id:"w",repoId:"one",status:"ready"})).toEqual({worktreeId:"w"});
  expect(workflowRunTarget({...draft,steps:[newStep([],"worktree_create",true)]})).toEqual({worktreeId:undefined});
});
it("late pushes cannot reopen a resolved workflow or replace the current answer",()=>{
  const asRun=(id:string,status:string,revision:number)=>({run:{id,status,runRevision:revision,updatedAt:"1"}} as Run);
  const cancelled=asRun("a","cancelled",3);
  const pending=asRun("a","waiting_signal",2);
  expect(decisionKey(pending)).not.toBe(decisionKey(cancelled));
  expect(mergeRun([cancelled],pending)).toEqual([cancelled]);
  const waiting=asRun("b","waiting_signal",4);
  expect(mergeRun([cancelled],waiting)).toEqual([waiting,cancelled]);
});

it("does not reuse the id of an input that a later step still depends on",()=>{
  const remnant = {...commit,id:"later",flow:{needs:["step_2"]}};
  expect(newStep([remnant],"human_signal",false).id).not.toBe("step_2");
});
it("checks sequential names before publication, including implicit decision destinations",()=>{
  const legacy={...approval,flow:undefined};
  for(const id of ["__trigger","__activeMs","signal_a","constructor","bad key"]) {
    expect(draftIssue({...draft,steps:[{...legacy,id}]},false)).toBeTruthy();
  }
  expect(draftIssue({...draft,steps:[legacy,{...legacy,id:"other",signalName:legacy.id}]},false)).toContain("decision");
});


it("a lost manual run ack requires the exact operation, actor-scoped command and original run",()=>{
  const receipt={commandId:"a",operation:"workflow.start",status:"accepted" as const,target:{workflowId:"flow"},effectId:"wfr_one",result:{runId:"wfr_one"},createdAt:"t",updatedAt:"t"};
  const reply=(patch={})=>acceptedRun("flow","a",{found:true,receipt:{...receipt,...patch}});
  expect(reply()).toBe("accepted");
  for(const patch of [{operation:"thread.prompt"},{commandId:"b"},{target:{workflowId:"other"}},{effectId:"wfr_two"},{result:{runId:"wfr_other"}},{status:"failed"}])
    expect(reply(patch)).toBe("unconfirmed");
  expect(acceptedRun("flow","a",{found:false})).toBe("missing");
  expect(acceptedRun("flow","a",{found:false,receipt})).toBe("unconfirmed");
});

