import { useState } from "react";
import { Check, ChevronDown, PanelTopOpen, Pin, PinOff, Play, Square, X } from "lucide-react";
import type {PtySession} from "@prism-rover/protocol";
import {useWorkbenchStore as store} from "@/store/useWorkbenchStore";
import {sameTerminal, stopStatus, waitForTerminalExit} from "@/store/terminalStop.logic";
import {useTerminalViews,terminalKey,preference,beginTerminalStop} from "@/store/terminalViews";
import {useTerminalDrawer} from "@/store/terminalDrawer";
import "./terminalActions.css";

export function TerminalActions({target,hidden,worktreeId,slot}:{slot:(element: HTMLDivElement|null)=>void;target?:PtySession;hidden:PtySession[];worktreeId:string|null}){
 const [list,setList]=useState(false);
 const [confirm,ask]=useState("");
 const [busy,wait]=useState(false);
 const zh=store(s=>s.locale==="zh");
 const transport=store(s=>s.transport);
 const view=store(s=>s.access==="view");
 const node=store(s=>s.activeNodeId);
 const thread=store(s=>s.activeThreadId);
 const owner=useTerminalViews(s=>s.owners.find(l=>l.transport===transport&&l.sessionId===target?.id));
 const pinned=useTerminalViews(s=>!!target && s.prefs[terminalKey(node,target.id)]==="pinned");
 const terminal=target && {transport,activeNodeId:node,id:target.id,createdAt:target.createdAt};
 const stopping=useTerminalViews(s=>!!terminal && s.stopping.some(t=>sameTerminal(t,terminal)));
 const pending=useTerminalDrawer(s=>s.pendingRunCommand);
 const consume=useTerminalDrawer(s=>s.consumePendingRunCommand);
 const key=owner&&JSON.stringify([node,owner.sessionId,target?.createdAt,owner.viewId,owner.controlEpoch]);
 const stop=confirm && confirm===key;
 const cmd=pending&&pending.activeNodeId===node&&pending.activeThreadId===thread&&pending.activeWorktreeId===worktreeId&&!view?pending:null;
 const title=pinned?(zh?"取消固定":"Unpin terminal"):(zh?"固定终端日志":"Pin terminal log");
 const end=zh?"终止进程":"Stop process";
 const act=async()=>{
    if(!owner||!target||!terminal||!key||busy||view||stopping)return;
    if(stop){
      if(stopStatus(store.getState(),terminal)!=="running")return;
      const done=beginTerminalStop(terminal);
      if(!done)return;
      ask("");
      try{
        const {killed}=await transport.call("pty.kill",{
          sessionId:target.id,viewId:owner.viewId,controlEpoch:owner.controlEpoch,
        });
        if(!killed)throw new Error(zh?"终止请求被拒绝":"Stop request rejected");
        await waitForTerminalExit(store,terminal);
        const state=store.getState();
        const status=stopStatus(state,terminal);
        if(status==="running"){
          state.showToast(zh?"尚未收到退出确认，终端已保留。":"Exit not confirmed. The terminal is still available.");
        }else if(status==="exited" && useTerminalViews.getState().prefs[terminalKey(node,target.id)]!=="pinned"){
          state.closePtyTab(target.id);
        }
      }catch(error){
        const state=store.getState();
        if(stopStatus(state,terminal)==="running")state.showToast(String(error),"error");
      }finally{done();}
      return;
    }
    if(!cmd)return;
    wait(true);
    try{
      await owner.send(cmd.command+"\r");
      consume(cmd.id);
    }catch(error){if(store.getState().transport===transport)store.getState().showToast(String(error),"error");}
    finally{wait(false);}
 };
 if(!target&&!hidden.length&&!cmd)return null;
 return <div className="terminal-actions">
  <div className="term-tools">
    {hidden.length>0&&<button type="button" className="term-restore" aria-expanded={list} onClick={()=>setList(!list)}><PanelTopOpen size={13}/>{zh?"后台运行":"Background"} · {hidden.length}<ChevronDown size={12}/></button>}
    {target&&<>
      <span title={target.title} dir="auto">{target.title}</span>
      <div ref={slot} className="empty:hidden"/>
      {stopping && target.status==="running" ? <small role="status">{zh?"正在终止…":"Stopping…"}</small> :
       (owner||view||target.status==="exited")&&<small className={owner?"live":undefined}>{target.status==="exited"?(zh?"已退出":"Exited"):owner&&!view?(zh?"控制中":"In control"):(zh?"观察中":"Watching")}</small>}
      <button type="button" title={title} aria-label={title} aria-pressed={pinned}
        onClick={()=>preference(node,target.id,pinned?undefined:"pinned")}>{pinned?<PinOff size={14}/>:<Pin size={14}/>}</button>
      {!view&&owner&&!stopping&&target.status==="running"&&<button type="button" title={end} aria-label={end} className="term-stop" onClick={()=>ask(key??"")}><Square size={13}/></button>}
    </>}
  </div>
  {list&&hidden.length>0&&<div className="term-hidden">
    {hidden.map(p=><button key={p.id} type="button" onClick={()=>{
      preference(node,p.id);
      store.getState().setActivePtyId(p.id);
      setList(false);
    }}><PanelTopOpen size={14}/><span>{p.title} · {p.pid}</span>{zh?"重新打开":"Reopen"}</button>)}
  </div>}
  {(stop||cmd)&&<div className="term-confirm">
    {stop?<p>{zh?"终止此终端以及其中运行的命令？":"Stop this shell and its running commands?"}</p>:<>
      <p>{zh?"确认目标终端和命令后再执行":"Check the target and command before running"}</p><pre dir="ltr">{cmd?.command}</pre>
    </>}
    <footer>
      <button type="button" disabled={busy} onClick={()=>stop?ask(""):cmd&&consume(cmd.id)}><X size={13}/>{zh?"取消":"Cancel"}</button>
      {!owner&&!view&&cmd&&<button type="button" onClick={()=>void store.getState().createPty({worktreeId:worktreeId??undefined}).catch(e=>store.getState().showToast(String(e),"error"))}>{zh?"新建终端":"New shell"}</button>}
      <button type="button" disabled={busy||stopping||!owner||view} onClick={()=>void act()} className={stop?"term-stop":""}>
         {stop?<Check size={13}/>:<Play size={13}/>}{stop?(zh?"确认终止":"Confirm stop"):(zh?"运行命令":"Run command")}
      </button>
    </footer>
  </div>}
 </div>;
}
