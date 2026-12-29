import { DesignHeader, DraftSave, type DesignControls } from "./DesignDraft";
import { useState } from "react";
import { WorkflowFields } from "./WorkflowFields";
import { WorkflowGraph } from "./WorkflowGraph";
import { emptyRead, isSource, weekly } from "./graph.logic";
import "./graph.css";
import { BarChart3, GitMerge, Split, Table2, ShieldCheck, FileDown, ArrowDown, ArrowUp, Bot, ChevronDown, Check, GitBranch, GitCommitHorizontal, ListChecks, Plus, Terminal, Trash2 } from "lucide-react";
import { Action, Choice, Field } from "@/components/ui/Controls";
import { ModelPicker } from "@/components/ui/ModelPicker";
import { useWorkbenchStore as useStore } from "@/store/useWorkbenchStore";
import {newStep,moveStep,stepNames,draftIssue,type Draft,type Step} from "./workflow.logic";

export const stepIcons={
  agent_prompt:Bot, worktree_create:GitBranch, human_signal:ListChecks, git_commit:GitCommitHorizontal,
  shell_verify:Terminal,local_artifact:Table2,condition:Split,join:GitMerge,plugin_tool:BarChart3,
};

export function WorkflowDesigner({ draft:d, update, submit, ui, local, busy, offline, stale, error }:{
  draft:Draft; update:(d:Draft)=>void; submit:()=>void;ui:DesignControls; local:boolean;busy:boolean;offline:boolean;stale:boolean;error:string;
}) {
  const zh=useStore(s=>s.locale==="zh");
  const projects=useStore(s=>s.repos);
  const agents=useStore(s=>s.agents);
  const session=useStore(s=>s.threads.find(t=>t.id===s.activeThreadId));
  const profiles=useStore(s=>s.apiProfiles);
  const project=projects.find(p=>p.id===d.repoId);
  const [canvas,setCanvas]=useState(false);
  const [palette,setPalette]=useState(false);
  const [selected,select]=useState<string|undefined>();
  const active=!canvas&&selected===""?"":d.steps.find(s=>s.id===selected)?.id??d.steps[0]?.id??"";
  const old=d.steps.some(s=>!s.flow);
  const issue=draftIssue(d,zh);
  const change=(patch:Partial<Draft>)=>update({...d,...patch});
  const set=(index:number,patch:Partial<Step>)=>change({steps:d.steps.map((s,i)=>i===index?{...s,...patch}:s)});
  const add=(kind:Step["kind"])=>{
    setPalette(false);
    let steps=d.steps.slice();
    if (kind==="git_commit" && steps.at(-1)?.kind!=="human_signal") {
      const gate=newStep(steps,"human_signal",zh);
      gate.prompt=zh?"确认暂存内容并提交？":"Approve the staged changes for commit?";
      steps.push(gate);
    }
    const step=newStep(steps,kind,zh);
    if(kind==="agent_prompt"){
      const from=session?.repoId===d.repoId && agents.some(a=>a.id===session.provider&&a.roleAccess!=="full") ? session : null;
      step.provider=from?.provider??agents.find(a=>a.available&&a.roleAccess!=="full")?.id??"api";
      step.model=from?.model;
      step.profileId=from?.profileId;
      step.instanceId=from?.instanceId;
      step.reasoningEffort=from?.reasoningEffort;
    }
    if(kind==="worktree_create")steps.unshift(step);
    else steps.push(step);
    select(step.id);
    change({steps});
  };
  function gated(type:"analyze"|"biExport"){
    const source=d.steps.findLast(s=>type==="biExport"?s.flow?.action?.type==="biRead":isSource(s));
    if(!source)return;
    setPalette(false);
    const prior=d.steps.at(-1);
    const review=newStep(d.steps,"human_signal",zh);
    const needs=Array.from(new Set([source.id,...prior?[prior.id]:[]]));
    review.flow={needs};
    review.title=type==="biExport"?(zh?"确认导出":"Review export"):(zh?"确认发送范围":"Review data release");
    review.prompt=type==="biExport"?(zh?"允许导出整张看板？":"Export the whole board?"):(zh?"发送指令、渠道和本期金额？":"Send the instructions, channel and current total?");
    const next=newStep([...d.steps,review],type==="biExport"?"plugin_tool":"agent_prompt",zh);
    const fields=type==="analyze"?{provider:"api",profileId:undefined,model:undefined,prompt:zh?"请基于所给汇总值建议两项核对。":"Suggest two checks based on the provided totals."}:{};
    next.flow={needs:[...needs,review.id],action:type==="analyze"?{type,source:source.id}:{type,source:source.id,filename:"report.html"}};
    next.title=type==="biExport"?(zh?"导出看板":"Export board"):(zh?"受限分析":"Limited analysis");
    change({steps:[...d.steps,review,{...next,...fields}]});
    select(next.id);
  }
  const title=d.id?(zh?"编辑工作流":"Edit workflow"):(zh?"新建工作流":"New workflow");
  return <section className="flow-editor design-page" aria-label={zh?"工作流编辑器":"Workflow builder"}>
    <DesignHeader title={title} ui={ui} busy={busy} hint={zh?"定义执行顺序、分支和审批。保存后由你选择何时运行。":"Define steps, branches and reviews. Choose when to run after saving."}/>
    {error&&<p className="flow-error" role="alert">{error}</p>}
    {(stale||error&&d.id)&&<div className="flow-line" role="status">
      {stale&&<small>{zh?"主机已修改或移除这个版本。可保留草稿，或另存为新工作流。":"The host changed or removed this version. Keep a draft or save a new copy."}</small>}
      <Action variant="outlined" disabled={busy} onClick={()=>change({id:undefined,version:undefined,enabled:false})}>{zh?"另存为新工作流":"Make a copy"}</Action>
    </div>}
    <fieldset disabled={busy}>
      <div className="flow-fields">
        <label>{zh?"名称":"Name"}<Field aria-label={zh?"工作流名称":"Workflow name"} placeholder={zh?"例如，发布前检查":"e.g. Pre-release checks"} value={d.name} onChange={e=>change({name:e.target.value})} maxLength={100} /></label>
        <label>{zh?"项目":"Project"}
          <Choice aria-label={zh?"工作流项目":"Workflow project"} disabled={!!d.id||busy} value={d.repoId} onChange={e=>{
            const project=projects.find(p=>p.id===e.target.value);
            if(project&&project.id!==d.repoId)change({repoId:project.id,baseBranch:project.defaultBranch??"",
              steps:d.steps.map(step=>step.flow?.action?.type==="biRead"?{...step,flow:{...step.flow,action:emptyRead(zh)}}:step)});
          }}>
            <option value="" disabled>{zh?"请选择项目":"Select project"}</option>
            {projects.map(p=><option key={p.id} value={p.id}>{p.name}</option>)}
          </Choice>
        </label>
      </div>
      <div className="flow-line design-section">
        <h3 className="flow-spacer">{zh?"执行顺序":"Execution order"}</h3>
        <label className="flow-check"><input type="checkbox" checked={d.enabled} disabled={busy} onChange={e=>change({enabled:e.target.checked})}/>{zh?"启用":"Enabled"}</label>
      </div>
      {d.steps.length===0&&<div className="flow-line graph-start">
        <Action variant="outlined" size="small" onClick={()=>{
          const profile=profiles.find(p=>p.id===session?.profileId&&session?.repoId===d.repoId&&!!p.model);
          const steps=weekly(zh,profile);
          change({name:d.name||(zh?"销售周报":"Weekly sales"),steps});
          select(steps[0].id);setCanvas(true);
        }}><BarChart3 size={15}/>{zh?"试用周报模板":"Try weekly report"}</Action>
        <small>{zh?"先用样例值预览，不会自动执行。":"Preview sample data before running anything."}</small>
      </div>}
      {old&&<div className="flow-line graph-start"><small>{zh?"旧版顺序流程":"Sequential definition"}</small>
        <Action variant="outlined" size="small" onClick={()=>change({steps:d.steps.map((s,i)=>({...s,flow:{needs:i?[d.steps[i-1].id]:[]}}))})}>
           {zh?"添加显式连接":"Use explicit connections"}</Action></div>}
      {d.steps.length>0&&<WorkflowGraph key={d.repoId} zh={zh} active={active} select={select} steps={d.steps} canvas={canvas} change={setCanvas} issue={issue} busy={busy}/>}
      <div className="flow-steps" data-map={canvas}>
        {d.steps.map((s,i)=>{
          if(canvas&&s.id!==active)return null;
          const Icon=stepIcons[s.kind]??ListChecks;
          const title=stepNames[s.kind]?.[Number(zh)]??s.kind;
          const dir=(delta:1|-1)=>{
            const other=d.steps[i+delta];
            const label=delta>0?(zh?"下移":"Move down"):(zh?"上移":"Move up");
            return <Action size="small" variant="text" aria-label={label+" · "+s.title} title={label}
              disabled={!other || other.kind==="worktree_create" || s.kind==="worktree_create" || busy}
              onClick={()=>change({steps:moveStep(d.steps,i,delta)})}>{delta>0?<ArrowDown size={15}/>:<ArrowUp size={15}/>}</Action>;
          };
          const expanded=active===s.id;
          const hint={
            shell_verify:zh?"只读验证":"Read check",
            git_commit:zh?"确认后写入版本库":"Commits after approval",
            plugin_tool:s.flow?.action?.type==="biExport"?(zh?"BI Harness · 确认导出":"BI Harness · Confirm export"):(zh?"BI Harness · 需项目授权":"BI Harness · Project access"),
            agent_prompt:(s.provider||"Agent")+" · "+(zh?"发送给助手":"Send to assistant"),
            worktree_create:zh?"从提交创建独立副本":"New checkout from a commit",
            human_signal:zh?"等待人工确认":"Wait for review",
            local_artifact:zh?"本地处理":"Local computation",
            condition:zh?"按条件选择路径":"Choose a path",
            join:zh?"等待上游步骤":"Join dependencies",
          }[s.kind];
          return <div key={s.id} className="flow-node" data-kind={s.kind} data-open={expanded}>
            <span className="flow-index" aria-hidden="true"><Icon size={16}/></span>
            <div className="flow-body">
              <div className="flow-line">
                <button type="button" className="design-node" aria-expanded={expanded} disabled={canvas}
                  onClick={()=>select(expanded?"":s.id)}>
                  <strong>{s.title||title}{!canvas&&<ChevronDown size={13}/>}</strong>
                  <small>{s.title&&s.title!==title?title+" · ":""}{hint}</small>
                </button>
                {d.steps.length>1 && s.kind!=="worktree_create"&& <>{dir(-1)}{dir(1)}</>}
                <Action size="small" variant="text" title={zh?"移除步骤":"Remove step"} aria-label={(zh?"移除步骤":"Remove step")+" · "+s.title}
                  onClick={()=>change({steps:d.steps.filter(x=>x.id!==s.id)})}><Trash2 size={15}/></Action>
              </div>
              {expanded&&<>
              <Field aria-label={(zh?"步骤名称 ":"Step title ")+(i+1)} className="flow-title" value={s.title} onChange={e=>set(i,{title:e.target.value})} maxLength={128}/>
              {s.flow&&<WorkflowFields s={s} earlier={d.steps.slice(0,i)} zh={zh} repoId={d.repoId} update={flow=>set(i,{flow})}/>}
              {s.kind==="worktree_create"&&<>
                <div className="flow-fields">
                  <label>{zh?"基准分支":"Base branch"}<Field value={d.baseBranch} placeholder={project?.defaultBranch || "HEAD"} onChange={e=>change({baseBranch:e.target.value})}/></label>
                  <label>{zh?"新分支":"New branch"}<Field value={s.branch??""} placeholder={zh?"每次自动创建":"Unique per run"} onChange={e=>set(i,{branch:e.target.value})}/></label>
                </div>
                <small>{zh?"基于已提交版本，不自动复制未提交文件。":"Starts from a commit. Uncommitted files stay in the source checkout."}</small>
              </>}
              {s.kind==="agent_prompt"&&<>
                <textarea rows={3} maxLength={32000} aria-label={zh?"任务内容":"Task prompt"} placeholder={zh?"描述预期结果、范围和限制…":"What should the agent do?"} value={s.prompt??""} onChange={e=>set(i,{prompt:e.target.value})}/>
                {s.flow?.action?.type==="analyze"?<>
                  <small>{zh?"单次调用，发送上述指令、渠道和本期合计，不携带历史、工具或审批备注。":"One request with the instructions above, channel and total. No history, tools or reviewer notes."}</small>
                  <Field aria-label={zh?"模型":"Model"} value={s.model??""} placeholder={zh?"选择下方配置后确认模型":"Confirm model after choosing a profile"} onChange={e=>set(i,{model:e.target.value})}/>
                </>:<div className="flow-line"><small>{zh?"独立会话 · 自动审批":"New session · Auto policy"}</small><span className="flow-spacer"/>
                  <ModelPicker provider={s.provider??"api"} value={s} allowFull={false} disabled={busy} apply={async(provider,v)=>{
                    set(i,{provider,model:v.model,profileId:v.profileId,instanceId:v.instanceId,reasoningEffort:v.reasoningEffort});
                    return true;
                  }}/>
                </div>}
                {s.provider==="api" && !s.instanceId && <Choice aria-label={zh?"模型配置":"Model profile"} value={s.profileId??""}
                  onChange={e=>{const p=profiles.find(p=>p.id===e.target.value);if(p)set(i,{profileId:p.id,model:p.model,reasoningEffort:undefined})}}>
                  <option disabled value="">{zh?"选择 API 配置":"Select API profile"}</option>
                  {profiles.map(p=><option key={p.id} value={p.id}>{p.name}</option>)}
                </Choice>}
              </>}
              {s.kind==="shell_verify"&&<>
                <Field aria-label={zh?"验证命令":"Verification command"} className="font-mono" value={s.command??""} placeholder="git status --short" onChange={e=>set(i,{command:e.target.value})}/>
                {s.flow?<small>{zh?"工作区快照 · 无网络 · 主机只读检查 · 仅返回状态。":"Workspace snapshot · offline · approved read checks · status only."}</small>:<small>{zh?"仅执行只读或主机明确允许的命令，超时 2 分钟。":"Only read-only or host-allowed commands. Two-minute timeout."}</small>}
              </>}
              {s.kind==="human_signal"&&<>
                <textarea rows={2} maxLength={4000} aria-label={zh?"审核问题":"Review question"} placeholder={zh?"需要确认什么？":"What needs approval?"} value={s.prompt??""} onChange={e=>set(i,{prompt:e.target.value})}/>
                <label className="flow-line">{zh?"超时（小时）":"Timeout in hours"}
                  <Field type="number" min={1} max={168} value={s.signalTimeoutHours??24} onChange={e=>set(i,{signalTimeoutHours:Number(e.target.value)})}/>
                </label>
              </>}
              {s.kind==="git_commit"&&<>
                <Field aria-label={zh?"提交说明":"Commit message"} placeholder={zh?"使用步骤名称":"Use the step title"} value={s.commitMessage??""} onChange={e=>set(i,{commitMessage:e.target.value})}/>
                <small>{zh?"仅提交人工确认的暂存内容。暂存区变化会阻止提交。":"Only reviewed staged files are committed. A changed index blocks the commit."}</small>
              </>}
              </>}
            </div>
          </div>;
        })}
      </div>
      <div className="flow-palette">
        <Action aria-expanded={palette} size="small" variant="outlined" onClick={()=>setPalette(!palette)}><Plus size={14}/>{zh?"添加步骤":"Add step"}</Action>
        {palette&&<>
        {(Object.keys(stepNames) as Step["kind"][]).map(k=>{
          const Icon=stepIcons[k];
          if(old&&["local_artifact","condition","join","plugin_tool"].includes(k))return null;
          if(k==="worktree_create"&&d.steps.some(s=>s.kind===k))return null;
          return <Action key={k} size="small" variant="outlined" onClick={()=>add(k)}
            aria-label={(zh?"添加":"Add ")+stepNames[k][Number(zh)]}><Icon size={14}/>{stepNames[k][Number(zh)]}</Action>;
        })}
        {!old&&d.steps.some(isSource)&&<Action size="small" variant="outlined" onClick={()=>gated("analyze")}><ShieldCheck size={14}/>{zh?"受限分析":"Limited analysis"}</Action>}
        {!old&&d.steps.some(s=>s.flow?.action?.type==="biRead")&&<Action size="small" variant="outlined" onClick={()=>gated("biExport")}><FileDown size={14}/>{zh?"导出看板":"Export board"}</Action>}
        </>}
      </div>
    </fieldset>
    <div className="flow-actions">
      <small role="status">{offline?(zh?"离线 · 仅可保存草稿":"Offline · draft only"):issue ?? (d.steps[0]?.kind==="worktree_create" ? (zh?"每次在新工作树运行":"Runs in a new worktree") : (zh?"运行前选择工作树":"Choose the checkout before running"))}</small>
      <span className="flow-spacer"/>
      <DraftSave ui={ui} busy={busy} local={local}/>
      <Action variant="solid" disabled={!!issue||!project||busy||stale||offline} onClick={submit}><Check size={15}/>{zh?"保存工作流":"Save workflow"}</Action>
    </div>
  </section>
}
