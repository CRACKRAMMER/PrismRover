import type { RpcResult, DurableWorkflowRunView, DurableWorkflowView, WorkflowStepSpec } from "@prism-rover/protocol";

import {actionFor, graphError, link, validLabel} from "./graph.logic";

export type Step = WorkflowStepSpec;
export type Run = DurableWorkflowRunView;
export type Draft = Pick<DurableWorkflowView, "name"|"repoId"|"steps"|"enabled"|"baseBranch"|"description"> &
  {id?:string;version?:number};

export const stepNames = {
  local_artifact:["Local summary","本地汇总"],
  condition:["Condition","条件判断"],
  join:["Join","汇合"],
  plugin_tool:["BI chart","BI 图表"],
  worktree_create: ["Isolated worktree", "隔离工作树"],
  agent_prompt: ["Agent task", "助手任务"],
  shell_verify: ["Verify", "验证命令"],
  human_signal: ["Review", "人工确认"],
  git_commit: ["Commit staged files", "提交已暂存文件"],
} satisfies Record<Step["kind"],string[]>;

export function isWorkflowDraft(v: object): v is Draft {
  const d = v as Partial<Draft>;
  return typeof d.name==="string" && typeof d.repoId==="string" && typeof d.enabled==="boolean" &&
    (!d.id||typeof d.id==="string" && Number.isInteger(d.version)) &&
    Array.isArray(d.steps) && d.steps.every(s=>s && typeof s.id==="string" && typeof s.title==="string" &&
      Object.hasOwn(stepNames,s.kind) && (!s.flow || Array.isArray(s.flow.needs) && s.flow.needs.every((n:unknown)=>typeof n==="string")));
}

export function newStep(steps: Step[], kind: Step["kind"], zh: boolean): Step {
  let n = steps.length + 1;
  // Keep broken edges visible after deletion. Reusing a referenced id
  // would reconnect a different source or decision after a reorder.
  const reserved = new Set<string>();
  for (const step of steps) {
    reserved.add(step.id);
    if (step.signalName) reserved.add(step.signalName);
    if (!step.flow) continue;
    for (const id of step.flow.needs) reserved.add(id);
    if (step.flow.when) reserved.add(step.flow.when.step);
    const action = step.flow.action;
    if (action && "source" in action) reserved.add(action.source);
  }
  while (reserved.has("step_" + n)) n++;
  const step: Step = { id:"step_"+n, kind, title:stepNames[kind][Number(zh)] };
  if (kind === "human_signal") step.signalTimeoutHours = 24;
  if (steps.every(v=>v.flow)) {
     const action=actionFor(steps,kind,zh);
     step.flow={...link(kind==="worktree_create"?undefined:steps.at(-1)?.id),action};
     if(action&&"source" in action&&action.source&&!step.flow.needs.includes(action.source))step.flow.needs.push(action.source);
  }
  return step;
}

export function moveStep(steps: Step[], index: number, by: -1|1) {
  const next = index+by;
  if (!steps[index] || !steps[next]) return steps;
  const copy = steps.slice();
  [copy[index],copy[next]] = [copy[next],copy[index]];
  return copy;
}

// Both the builder and the run button use the same safety checks. The host
// revalidates versions, actual checkout identity and provider credentials.
export function draftIssue(draft:Draft, zh:boolean) {
  if (!draft.repoId) return zh?"先选择项目":"Choose a project";
  if (!draft.name.trim()) return zh?"填写工作流名称":"Name the workflow";
  if (!draft.steps.length) return zh?"添加一个步骤":"Add a step";
  const ids = new Set<string>();
  const decisions = new Set<string>();
  for (const [index,s] of draft.steps.entries()){
    const prefix = String(index+1)+" · ";
    if (!s.title.trim()) return prefix+(zh?"填写步骤名称":"Name the step");
    if (ids.has(s.id) || !/^[a-zA-Z0-9._-]{1,96}$/.test(s.id) || /^(?:__|signal_|constructor$|prototype$)/.test(s.id) || !Object.hasOwn(stepNames,s.kind))
      return prefix+(zh?"步骤标识无效或重复":"Invalid or duplicate step ID");
    ids.add(s.id);
    if (s.kind==="human_signal") {
      const key=s.signalName||s.id;
      if (decisions.has(key)||!validLabel(key,128))
        return prefix+(zh?"确认名称无效或重复":"Invalid or duplicate decision name");
      decisions.add(key);
    }
    if (s.kind==="worktree_create" && index!==0) return zh?"隔离工作树必须是第一步":"Create the worktree first";
    if (s.kind==="human_signal" && (s.signalTimeoutHours!==undefined && (!Number.isInteger(s.signalTimeoutHours) || s.signalTimeoutHours<1 || s.signalTimeoutHours>168)))
      return prefix+(zh?"请设置 1 到 168 小时的等待时间":"Set a timeout of 1–168 hours");
    if (s.kind==="agent_prompt") {
      if (!s.provider || (s.provider==="api" && !s.profileId && !s.instanceId)) return prefix+(zh?"选择助手和模型配置":"Choose an agent and profile");
      if (!s.prompt?.trim()) return prefix+(zh?"描述任务":"Describe the task");
    }
    if (s.kind==="shell_verify" && !s.command?.trim()) return prefix+(zh?"填写验证命令":"Enter a command");
    if (s.kind==="git_commit" && draft.steps[index-1]?.kind!=="human_signal")
      return prefix+(zh?"提交前需要人工确认暂存区":"Add a review immediately before committing");
  }
  return graphError(draft.steps,zh);
}

export function isWaiting(r:Run) { return r.run.status==="waiting_signal"; }
export function pendingCommit(r:Run) {
  return isWaiting(r) && r.steps.some(s=>s.stepIndex===r.run.currentStep+1 && s.stepKind==="git_commit");
}
export function runOrder(a:Run,b:Run) {
  const rank=(r:Run)=>isWaiting(r)?0:r.run.status==="running"?1:2;
  return rank(a)-rank(b) || b.run.updatedAt.localeCompare(a.run.updatedAt);
}
export function mergeRun(items:Run[], incoming:Run) {
  const old=items.find(r=>r.run.id===incoming.run.id);
  if (old && (old.run.runRevision??0)>=(incoming.run.runRevision??0)) return items;
  return [incoming,...items.filter(r=>r!==old)].sort(runOrder).slice(0,100);
}
export function decisionKey({run}:Run) {
  return [run.id,run.activeRequestId,run.runRevision].join(".");
}
export function workflowRunTarget(draft:Draft,worktree?:{id:string;repoId:string;status:string}){
  if (draft.steps[0]?.kind==="worktree_create") return {worktreeId:undefined};
  if (worktree?.repoId === draft.repoId && worktree.status==="ready")return {worktreeId:worktree.id};
  return null;
}


// A receipt acknowledges admission only. Completion comes from the original
// run journal, and must never be inferred from a previous "Run" click.
export function acceptedRun(workflowId:string,requestId:string,reply:RpcResult<"command.lookup">){
  const r=reply.receipt;
  const runId=r?.result?.runId;
  if(reply.found===false&&!r)return "missing";
  if(reply.found!==true||r?.commandId!==requestId||r.operation!=="workflow.start"||
    r.status!=="accepted"||r.target?.workflowId!==workflowId||
    typeof runId!=="string"||!runId.startsWith("wfr_")||runId!==r.effectId)return "unconfirmed";
  return "accepted";
}

