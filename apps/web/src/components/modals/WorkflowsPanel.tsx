import { DraftLibrary, useDesignDraft } from "../automation/DesignDraft";
import { useCreateIntent } from "../automation/orchestration";
import { useCallback, useEffect, useRef, useState } from "react";
import { ChevronRight, GitBranch, ListChecks, Pencil, RefreshCw, Trash2, Workflow } from "lucide-react";
import type { DurableWorkflowView } from "@prism-rover/protocol";
import { Action, Choice } from "@/components/ui/Controls";
import { useWorkbenchStore as useStore } from "@/store/useWorkbenchStore";
import { WorkflowDesigner,stepIcons } from "../automation/WorkflowDesigner";
import {RemoteScheduleLine,ScheduleLine,UnconfirmedWrites,useScheduleBook} from "../automation/WorkflowSchedule";
import { WorkflowTarget } from "../automation/WorkflowTarget";
import { useWorkflowTarget } from "../automation/workflowInbox";
import { connectedHost } from "@/store/hostStatus.logic";
import { ManualWorkflowRun } from "../automation/ManualWorkflowRun";
import { WorkflowRunCard } from "../automation/WorkflowRunCard";
import { isWorkflowDraft,isWaiting,mergeRun,runOrder,newStep,type Draft,type Run } from "../automation/workflow.logic";
import "../automation/workflow.css";
import {scopeOf} from "@/store/documents";
import {usePluginRecipe} from "../plugins/catalog";

export function WorkflowsPanel() {
  const host=useStore(s=>s.activeNodeId);
  return <WorkflowRoute key={host} />;
}

function WorkflowRoute(){
  const target=useWorkflowTarget();
  const [opened,open]=useState(!target);
  // Preserve a designer already open in this workspace, but do not load
  // all templates, schedules or history merely to review one request.
  useEffect(()=>{if(!target)open(true);},[target]);
  return <>
    {target&&<WorkflowTarget key={target.requestId} target={target}/>}
    {opened&&<div hidden={!!target}><HostWorkflows/></div>}
  </>;
}

function HostWorkflows() {
  const zh=useStore(s=>s.locale==="zh");
  const canAct=useStore(s=>s.access==="control"&&!!connectedHost(s));
  const owner=useStore(s=>s.canManageAgents && s.access==="control");
  const repos=useStore(s=>s.repos);
  const trees=useStore(s=>s.worktrees);
  const selected=useStore(s=>s.activeWorktreeId);
  const transport=useStore(s=>s.transport);
  const activeRepo=repos.find(r=>r.id===trees.find(t=>t.id===selected)?.repoId);
  const [templates,setTemplates]=useState<DurableWorkflowView[]>([]);
  const [reading,reloadBook]=useState(0);
  const book=useScheduleBook(owner,reading);
  const [runs,setRuns]=useState<Run[]>([]);
  const [busy,setBusy]=useState(false);
  const [loading,setLoading]=useState(true);
  const [error,setError]=useState("");
  const scope=useStore(scopeOf);
  const shelf=useDesignDraft("workflow",owner,isWorkflowDraft,d=>d.name);
  const {value:draft,open:edit}=shelf;
  const recipe=usePluginRecipe(s=>s.recipe);
  useEffect(()=>{
    if(!owner||!activeRepo||!recipe||recipe.scope!==scope||draft)return;
    edit({name:recipe.name,repoId:activeRepo.id,baseBranch:activeRepo.defaultBranch,
      description:recipe.source,enabled:false,steps:[{...newStep([],"agent_prompt",zh),prompt:recipe.prompt}]});
    usePluginRecipe.setState({recipe:undefined});
  },[owner,activeRepo,scope,recipe,draft,zh]);
  const [confirm,remove]=useState<string>();
  const [targets,choose]=useState<Record<string,string>>({});
  const seq=useRef(0);
  const current=()=>useStore.getState().transport===transport;
  const update=useCallback((r:Run)=>{
    if (useStore.getState().transport===transport) setRuns(items=>mergeRun(items,r));
  },[transport]);

  const refresh=useCallback(async()=>{
    const id=++seq.current;
    setLoading(true);
    try {
      const [w,r]=await Promise.all([transport.call("workflow.list",undefined),transport.call("workflow.runs",{limit:100})]);
      if(id!==seq.current||useStore.getState().transport!==transport)return;
      setTemplates(w.workflows??[]);
      reloadBook(n=>n+1);
      setRuns(old=>old.reduce((acc,view)=>mergeRun(acc,view),[...(r.runs??[])].sort(runOrder)));
      setError("");
    }catch(e){
      if(id===seq.current)setError(e instanceof Error?e.message:String(e));
    }finally{
      if(id===seq.current)setLoading(false);
    }
  },[transport]);

  useEffect(()=>{
    const off=transport.on("workflow.updated",(view,meta)=>{
      if(meta.nodeId===useStore.getState().activeNodeId && view?.run?.id && Array.isArray(view.steps)) update(view);
    });
    const wake=()=>{if(document.visibilityState==="visible"&&current())void refresh();};
    document.addEventListener("visibilitychange",wake);
    void refresh();
    return ()=>{seq.current++;off();document.removeEventListener("visibilitychange",wake);};
  },[transport,refresh,update]);
  const startDraft=(preset=false)=>{
    remove(undefined);
    const next:Draft={name:preset?(zh?"审查暂存内容":"Review staged changes"):"",repoId:activeRepo?.id??"",
      baseBranch:activeRepo?.defaultBranch??"",description:"",enabled:true,steps:[]};
    if(preset){
      next.steps.push({...newStep([],"human_signal",zh),prompt:zh?"确认本次提交的文件？":"Confirm the staged files for this commit?"});
      next.steps.push(newStep(next.steps,"git_commit",zh));
    }
    edit(next);
  };
  useCreateIntent("workflows",owner&&!busy,()=>{if(!draft)startDraft()});
  async function apply(fn:()=>Promise<void>){
    if(busy||!current()||!canAct)return;
    setBusy(true);setError("");
    try { await fn(); if(current())await refresh(); }
    catch(e){ if(current())setError(e instanceof Error?e.message:String(e)); }
    finally {setBusy(false);}
  }
  const save=()=>void apply(async()=>{
    if(!draft||!owner)return;
    await transport.call("workflow.upsert",{id:draft.id,name:draft.name.trim(),steps:draft.steps,
      description:draft.description,repoId:draft.repoId,baseBranch:draft.baseBranch,enabled:draft.enabled,expectedVersion:draft.version??0});
    if(current())shelf.finish();
  });

  const waiting=runs.filter(isWaiting);
  const history=runs.filter(r=>!isWaiting(r));
  const card=(r:Run)=><WorkflowRunCard key={r.run.id+"."+r.run.activeRequestId} item={r} update={update} canAct={canAct}/>;
  if(owner&&draft) return <div className="workflow-studio" data-testid="workflow-studio">
    <WorkflowDesigner draft={draft} update={shelf.update} submit={save} ui={shelf.ui} local={shelf.local} busy={busy}
      offline={!canAct} error={error} stale={!!draft.id&&!loading&&!error&&!templates.some(t=>t.id===draft.id&&t.version===draft.version)} />
  </div>;
  return <div className="workflow-studio" data-testid="workflow-studio">
    <header className="flow-heading">
      <div className="flow-spacer"><h2>{zh?"工作流":"Workflows"}</h2>
        <small>{zh?"连接步骤、预览分支，在需要时暂停确认。":"Connect steps, preview paths and pause for review."}</small>
      </div>
      <Action variant="text" aria-label={zh?"刷新工作流":"Refresh workflows"} disabled={loading}
        onClick={()=>void refresh()}><RefreshCw size={15} className={loading?"animate-spin":""}/></Action>
    </header>
    {error&&<p className="flow-error" role="alert">{error}</p>}
    <DraftLibrary ui={shelf.ui} items={shelf.items} disabled={busy}/>
    {owner&&<UnconfirmedWrites controller={book} zh={zh}/>}
    {waiting.length>0&&<section><h3>{zh?"待确认":"Needs review"} · {waiting.length}</h3>{waiting.map(card)}</section>}
      <section>
        {!loading&&!templates.length&&<div className="flow-empty">
          <Workflow size={26}/>
          <strong>{zh?"把重复的步骤保存为工作流":"Turn repeatable steps into a workflow"}</strong>
          <p>{owner?(zh?"从空白流程开始，或先试试不调用模型的提交审查。":"Start from scratch or try a staged review without a model."):(zh?"在本机创建工作流后，可从这里查看运行情况。":"Workflows created on the host will appear here.")}</p>
          {owner&&<Action variant="outlined" onClick={()=>startDraft(true)}><ListChecks size={16}/>{zh?"使用提交审查模板":"Use review template"}</Action>}
        </div>}
        {templates.length>0&&<h3>{zh?"已保存":"Saved"} · {templates.length}</h3>}
        {templates.map(w=>{
          const repo=repos.find(r=>r.id===w.repoId);
          const candidates=trees.filter(t=>t.status==="ready"&&t.repoId===w.repoId);
          const tree=candidates.find(t=>t.id===(targets[w.id]??selected));
          const isolated=w.steps[0]?.kind==="worktree_create";
          const dropping=confirm===w.id;
          return <article className="flow-template" key={w.id} data-template={w.id}>
            <div className="flow-line">
              <div className="flow-spacer"><strong>{w.name}</strong>
                <small>{[repo?.name??(zh?"项目不可用":"Project unavailable"),"v"+(w.version??1),!w.enabled&&(zh?"已停用":"Disabled")].filter(Boolean).join(" · ")}</small>
              </div>
              {owner&&<>
                <Action variant="text" size="small" disabled={busy} aria-label={(zh?"编辑":"Edit")+" · "+w.name}
                  onClick={()=>{edit({...w});remove(undefined);}}><Pencil size={15}/></Action>
                <Action variant="text" size="small" disabled={busy} aria-label={(zh?"删除":"Delete")+" · "+w.name}
                  onClick={()=>remove(dropping?undefined:w.id)}><Trash2 size={15}/></Action>
              </>}
            </div>
            <ol className="flow-chain">{w.steps.map((s,i)=>{
              const Icon=stepIcons[s.kind]??Workflow;
              return <li key={s.id}>{i>0&&<ChevronRight size={13}/>}<Icon size={14}/>{s.title}</li>;
            })}</ol>
            {dropping&&owner?<div className="flow-actions"><small>{zh?"删除定义，保留正在运行的任务和历史记录？":"Delete this definition? Runs and history are kept."}</small>
              <span className="flow-spacer"/>
              <Action variant="text" onClick={()=>remove(undefined)}>{zh?"取消":"Cancel"}</Action>
              <Action variant="outlined" disabled={busy} onClick={()=>void apply(async()=>{
                await transport.call("workflow.delete",{id:w.id,expectedVersion:w.version??1});remove(undefined);
              })}>{zh?"删除工作流":"Delete workflow"}</Action>
            </div>:<div className="flow-actions">
              <GitBranch size={14}/>
              {isolated?<small>{zh?"新工作树":"New worktree"} · {w.baseBranch||"HEAD"}</small>:
                <Choice aria-label={zh?"运行工作树":"Run checkout"} value={tree?.id??""} disabled={!canAct||busy}
                  onChange={e=>choose({...targets,[w.id]:e.target.value})}>
                  <option disabled value="">{zh?"选择工作树":"Select checkout"}</option>
                  {candidates.map(t=><option key={t.id} value={t.id}>{t.branch||t.name||t.path}</option>)}
                </Choice>}
              <span className="flow-spacer"/>
              {canAct&&<ManualWorkflowRun workflow={w} tree={tree} available={!!repo} busy={busy} apply={apply} update={update}/>}
            </div>}
            {!owner && <RemoteScheduleLine id={w.id} controller={book} zh={zh}/>}
            {owner&&!dropping&&<ScheduleLine workflow={w} tree={tree?.id} controller={book} zh={zh}/>}
          </article>
        })}
      </section>
    {history.length>0&&<section><h3>{zh?"运行记录":"Run history"} · {history.length}</h3>{history.map(card)}</section>}
  </div>
}
