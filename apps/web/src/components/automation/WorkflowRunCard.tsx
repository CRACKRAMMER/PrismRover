import { Fragment, useEffect, useState } from "react";
import { Minus, Check, ChevronRight, Circle, CircleDashed, FileDiff, RefreshCw, Square, X } from "lucide-react";
import type {GitStatusResult} from "@prism-rover/protocol";
import { Action, Field } from "@/components/ui/Controls";
import { useWorkbenchStore as useStore } from "@/store/useWorkbenchStore";
import {commitSnapshot,reviewIdentity,type WorkspaceDiff} from "../inspector/gitReview.logic";
import {connectedHost} from "@/store/hostStatus.logic";
import {refreshWorkflowInbox} from "./workflowInbox";
import {WorkflowScope} from "./WorkflowScope";
import {reviewScope,scopeRecipient} from "./workflowInbox.logic";
import {WorkflowReply} from "./WorkflowReply";
import {replyAnchor, workflowError} from "./workflowReply.logic";
import {WorkflowPatch} from "./WorkflowPatch";
import {describe} from "./graph.logic";
import { isWaiting,pendingCommit, type Run } from "./workflow.logic";

const labels = {
  waiting_signal:["Needs review","待确认"],running:["Running","运行中"],completed:["Completed","已完成"],
  failed:["Failed","失败"],cancelled:["Cancelled","已取消"],rejected:["Rejected","已拒绝"],
  expired:["Expired","已过期"],pending:["Pending","待执行"],skipped:["Skipped","已跳过"],
};

export function WorkflowRunCard({item,update,canAct,focused=false,checking=false}:{item:Run;update:(run:Run)=>void;canAct:boolean;focused?:boolean;checking?:boolean}){
  const zh=useStore(s=>s.locale==="zh");
  const transport=useStore(s=>s.transport);
  const {run,steps}=item;
  const tree=useStore(s=>s.worktrees.find(t=>t.id===run.worktreeId));
  const project=useStore(s=>s.repos.find(r=>r.id===run.repoId));
  const waiting=isWaiting(item);
  const requiresIndex=pendingCommit(item);
  const [open,expand]=useState(focused||waiting||run.status==="running"||run.status==="failed");
  const [answer,setAnswer]=useState("");
  const [snapshot,setSnapshot]=useState<GitStatusResult>();
  const [request,setRequest]=useState(0);
  const [reviewOpen,showReview]=useState(false);
  const [diff,setDiff]=useState<WorkspaceDiff>();
  const [error,setError]=useState("");
  const [busy,setBusy]=useState(false);
  const valid=waiting&&!checking&&run.activeRequestId&&run.runRevision;
  const staged=snapshot?.files?.filter(f=>f.staged)??[];
  const label=(status:string)=>labels[status as keyof typeof labels]?.[Number(zh)]??status;
  const current=snapshot&&commitSnapshot(snapshot);
  const detail=reviewScope(item);
  const profiles=useStore(s=>s.apiProfiles);
  const recipient=scopeRecipient(detail,profiles);
  const ready=!!valid && detail!=="invalid" && !recipient?.blocked && (!requiresIndex || !!current && (!reviewOpen||!!diff));
  useEffect(()=>{
    if(!requiresIndex || !open)return;
    let live=true;
    setSnapshot(undefined);
    setDiff(undefined);
    void transport.call("git.status",{worktreeId:run.worktreeId}).then(status=>{
      if(live && status.worktreeId===run.worktreeId)setSnapshot(status);
    }).catch(()=>{if(live)setError(zh?"无法读取暂存区":"Cannot load staged changes");});
    return ()=>{live=false;};
  },[request,open,transport,requiresIndex,run.worktreeId,zh]);

  useEffect(()=>{
    if(!snapshot || !reviewOpen || !open || !requiresIndex)return;
    const stagedSnapshot=commitSnapshot(snapshot);
    if(!stagedSnapshot)return;
    let live=true;
    setDiff(undefined);
    void transport.call("git.diff",{worktreeId:snapshot.worktreeId,staged:true,
      expected:reviewIdentity(stagedSnapshot),summaryOnly:snapshot.files.length>48}).then(result=>{
      if(!live||transport!==useStore.getState().transport)return;
      if(result.worktreeId!==snapshot.worktreeId||!result.files.length||!result.staged)throw new Error("Staged diff unavailable");
      setDiff({...result,stagedSnapshot});
    }).catch(()=>{
      if(!live||transport!==useStore.getState().transport)return;
      setSnapshot(undefined);
      setError(zh?"暂存内容已变化或无法读取。请刷新后重新核对。":"Staged changes unavailable or out of date. Refresh to review again.");
    });
    return ()=>{live=false};
  },[open,reviewOpen,requiresIndex,snapshot,transport,zh]);
  async function resolve(choice:"approve"|"reject"|"cancel"){
    const state=useStore.getState();
    if(!canAct || busy || checking || (choice==="approve"&&!ready) || transport!==state.transport ||
       !connectedHost(state) || state.access!=="control")return;
    setBusy(true);
    setError("");
    try {
      const next=choice==="cancel"?
        await transport.call("workflow.cancel",{runId:run.id}):
        await transport.call("workflow.signal",{
          runId:run.id, requestId:run.activeRequestId!, stepId:steps[run.currentStep]?.stepId,
          attempt:run.activeAttempt,expectedRevision:run.runRevision!,response:answer,
          decisionId:crypto.randomUUID(),approved:choice==="approve",
          expected:choice==="approve"&&requiresIndex&&current?reviewIdentity(current):undefined,
        });
      update(next);
    }catch(e){
      setError(e instanceof Error?e.message:String(e));
      if(requiresIndex)setSnapshot(undefined);
      if(transport!==useStore.getState().transport)return;
      refreshWorkflowInbox();
      try {
        const {runs}=await transport.call("workflow.runs",{workflowId:run.workflowId,runId:run.id,limit:1});
        const checked=runs[0];
        if(checked?.run?.id===run.id&&checked.run.workflowId===run.workflowId&&
          transport===useStore.getState().transport)update(checked);
      }catch{ /* Keep the inline error. A lost acknowledgement is not a retry. */ }
    }finally{setBusy(false);}
  }
  async function review(){
    const s=useStore.getState();
    if(!tree||tree.repoId!==run.repoId||s.transport!==transport)return;
    if(current){showReview(!reviewOpen);return;}
    await s.selectWorktree(tree.id,true);
    const now=useStore.getState();
    if(now.transport===transport&&now.activeWorktreeId===tree.id){
      now.setDiffScope("base");
      now.setInspectorTab("diff");
      now.setInspectorOpen(true);
    }
  }
  const rows=open&&steps.map(step=>{
        const Icon=step.status==="skipped"?Minus:step.status==="completed"?Check:step.status==="pending"?Circle:step.status==="running"||step.status==="waiting_signal"?CircleDashed:X;
        let summary="";
        if(step.status==="completed"){
          try{summary=describe(JSON.parse(step.outputJson),zh)}catch{/* old plain output */}
        }
        const anchor=replyAnchor(step);
        return <Fragment key={step.stepId}>
          <div data-status={step.status} className="flow-line">
          <Icon size={14}/><span className="flow-spacer">{step.title}{summary&&<small className="flow-result">{summary}</small>}</span><small>{label(step.status)}</small>
          </div>
          {anchor&&<WorkflowReply anchor={anchor} worktreeId={run.worktreeId}/>}
        </Fragment>;
      });
  return <article className="flow-run" data-status={run.status} data-run={run.id}>
    <button type="button" aria-expanded={open} onClick={()=>expand(!open)} className="flow-summary">
      <ChevronRight size={14} className={open?"rotate-90":""}/>
      <span className="flow-spacer"><strong>{run.workflowName}</strong>
        <small>{[project?.name,tree?.branch,"v"+run.definitionVersion,focused?null:new Date(run.createdAt).toLocaleString()].filter(Boolean).join(" · ")}</small>
      </span>
      <span className="flow-state" data-status={run.status}>{label(run.status)}</span>
    </button>
    {open&&<div className="flow-run-body">
      {focused?<details className="flow-review-steps">
        <summary>{zh?"查看步骤":"View steps"} · {run.currentStep+1} / {steps.length}</summary>
        <div>{rows}</div>
      </details>:rows}
      {run.lastError&&<p className="flow-error">{workflowError(run.lastError,zh)}</p>}
      {waiting&&<div className="flow-answer">
        <WorkflowScope detail={detail} zh={zh} prompt={run.signalPrompt} recipient={recipient}/>
        <small>{zh?"截至 ":"Due "}{new Date(run.signalDeadline).toLocaleString(zh?"zh-CN":"en",{month:"short",day:"numeric",hour:"2-digit",minute:"2-digit"})}</small>
        {requiresIndex&&<div className="flow-preview">
          <div className="flow-line"><strong>{zh?"已暂存":"Staged"} · {staged.length}</strong>
            <span className="flow-spacer"/>
            <Action variant="text" size="small" onClick={()=>void review()} disabled={!tree||busy||!snapshot} aria-expanded={!!current&&reviewOpen}><FileDiff size={14}/>{!current?(zh?"前往 Git":"Open Git"):reviewOpen?(zh?"收起差异":"Hide changes"):(zh?"审查变更":"Review changes")}</Action>
            <Action variant="text" size="small" disabled={busy} onClick={()=>{setError("");setSnapshot(undefined);setDiff(undefined);setRequest(n=>n+1);}} aria-label={zh?"刷新暂存区":"Refresh staged files"}><RefreshCw size={14}/></Action>
          </div>
          {snapshot&&staged.length===0&&<small>{zh?"请在 Git 面板暂存要提交的文件，再回来确认。":"Stage files in Git and return to confirm."}</small>}
          {snapshot&&staged.length>0&&!current&&<small>{zh?"先切换到分支并解决冲突，再刷新。":"Check out a branch and resolve conflicts, then refresh."}</small>}
          {current&&<p className="flow-commit-summary"><span>{current.branch}</span> · <code>{current.headSha?.slice(0,8)||(zh?"首次提交":"Initial commit")}</code></p>}
          {current&&reviewOpen&&snapshot ? (diff?<WorkflowPatch snapshot={snapshot} diff={diff}/>:<small role="status">{zh?"正在读取变更…":"Loading changes…"}</small>) :
            <ul>{staged.slice(0,24).map(f=><li key={f.path}>{f.oldPath&&f.oldPath+" → "}{f.path}</li>)}{staged.length>24&&<li>+{staged.length-24}</li>}</ul>}
        </div>}
        {canAct&&<><Field value={answer} placeholder={zh?"补充说明（可选）":"Optional review note"} aria-label={zh?"审批说明":"Review note"} maxLength={4000} onChange={e=>setAnswer(e.target.value)} disabled={busy}/>
          <div className="flow-actions"><span className="flow-spacer"/>
            <Action disabled={busy||!valid} onClick={()=>void resolve("reject")} variant="outlined">{zh?"拒绝":"Reject"}</Action>
            <Action variant="solid" disabled={!ready||busy} onClick={()=>void resolve("approve")}>{requiresIndex?(zh?"确认并提交":"Approve and commit"):(zh?"确认并继续":"Approve and continue")}</Action>
          </div></>}
      </div>}
      {canAct&&run.status==="running"&&<div className="flow-actions"><span className="flow-spacer"/><Action variant="outlined" disabled={busy} onClick={()=>void resolve("cancel")}><Square size={12}/>{zh?"停止运行":"Stop run"}</Action></div>}
      {error&&<p role="alert" className="flow-error">{error}</p>}
    </div>}
  </article>;
}
