import {create} from "zustand";
import {useState} from "react";
import {Check, ChevronDown, ChevronRight, Crosshair, Send, X} from "lucide-react";
import {useWorkbenchStore as store} from "@/store/useWorkbenchStore";
import {CommandIntentTracker} from "@/store/commandIntents";
import {empty, reviewKey, freshness, type Batch,type ReviewItem} from "./inlineReview.logic";
import type {GitDiffResult} from "@prism-rover/protocol";
import "./inlineReview.css";

const tracker=new CommandIntentTracker();
const useBatches=create<{[key:string]:Batch}>(()=>({}));
export function useInlineReview(enabled:boolean){
 const key=store(s=>enabled?reviewKey(s):"");
 const batch=useBatches(s=>s[key]??empty);
 const update=(fn:(b:Batch)=>Batch)=>{
    if(!key)return;
    useBatches.setState(s=>({[key]:fn(s[key]??empty)}));
 };
 const send=async (queued:boolean)=>{
    const state=store.getState();
    const {activeThreadId:threadId,activeWorktreeId:worktreeId,transport,locale}=state;
    const now=useBatches.getState()[key];
    if (!threadId||!worktreeId||!key||reviewKey(state)!==key||state.access==="view"||!now||now.busy)return;
    const sent=queued ? now.rows : now.editing?[now.editing]:[];
    if(!sent.length)return;
    const payload={threadId,worktreeId,comments:sent.map(x=>x.input)};
    const requestId=tracker.begin(key,"review",payload);
    const zh=locale==="zh";
    update(b=>({...b,busy:true}));
    try{
      await transport.call("review.sendInlineComments",{...payload,requestId});
      tracker.acknowledge(key,requestId);
      update(b=>({...b,rows:b.rows.filter(x=>!sent.includes(x)),editing:b.editing&&sent.includes(b.editing)?undefined:b.editing,moving:undefined}));
      if(store.getState().transport===transport && reviewKey(store.getState())===key)
        state.showToast((zh?"批注已发送至 ":"Comments sent to ")+(state.threads.find(t=>t.id===threadId)?.title||(zh?"原会话":"the reviewed session")),"success");
    }catch(err){
      tracker.fail(key,requestId,err);
      if(store.getState().transport===transport && reviewKey(store.getState())===key){
        const msg=err instanceof Error?err.message:String(err);
        state.showToast(zh && /changed|latest diff|refresh file/.test(msg)?"文件已变化，批注已保留。请重新选择对应行。":msg,"error");
        void state.refreshWorktreeGit(worktreeId,{forceDiff:true});
      }
    }finally{update(b=>({...b,busy:false}));}
 };
 return {batch,update,send,key};
}

type Review=ReturnType<typeof useInlineReview>;
export function ReviewShelf({review,diff,editorVisible}:{review:Review;diff?:GitDiffResult;editorVisible:boolean}){
 const zh=store(s=>s.locale==="zh");
 const readOnly=store(s=>s.access==="view");
 const [expanded,toggle]=useState(false);
 const {batch:{editing,rows,busy,moving},send,update}=review;
 const hidden=editing&&!editorVisible&&!!editing.input.comment.trim()?editing:null;
 const items=hidden?[...rows,hidden]:rows;
 if(!items.length)return null;
 const outdated=items.some(i=>freshness(i.input,diff)==="stale");
 const open=expanded||outdated||!!hidden||!!moving;
 const remove=(row:ReviewItem)=>update(b=>({...b,rows:b.rows.filter(r=>r.id!==row.id),
   editing:b.editing?.id===row.id?undefined:b.editing,moving:b.moving===row.id?undefined:b.moving}));
 function move(row:ReviewItem){
   update(b=>({rows:hidden?[...b.rows,hidden]:b.rows,editing:hidden?undefined:b.editing,moving:b.moving===row.id?undefined:row.id}));
 }
 return <section className="review-shelf" data-testid="inline-queue" aria-label={zh?"当前会话批注":"Session comments"}>
  <header>
   <button type="button" disabled={!!hidden||outdated||!!moving} onClick={()=>toggle(!open)} aria-expanded={open}>
    {open?<ChevronDown size={15}/>:<ChevronRight size={15}/>}
    {items.length} {zh?"条待发批注":items.length===1?"comment":"comments"}
   </button>
   <button className="review-submit" type="button" disabled={readOnly||busy||!!moving||!rows.length||rows.some(r=>freshness(r.input,diff)==="stale")}
     onClick={()=>void send(true)}><Send size={13}/>{zh?"批量发送":"Send batch"}</button>
  </header>
  {open&&<div className="review-list">
    {moving&&<p role="status">{zh?"在下方选择新的代码行，或点取消。":"Pick a new line below or cancel."}</p>}
    {items.map(row=>{
      const {filePath,lineStart,comment,codeSnippet,side}=row.input;
      const changed=freshness(row.input,diff)==="stale";
      return <article key={row.id}>
        <div><strong dir="auto">{filePath} · {side==="old"?"−":"+"}{lineStart}</strong>
          {changed?<em>{zh?"文件已变更":"File changed"}</em>:row===hidden?<em>{zh?"编辑中":"Draft"}</em>:null}</div>
        <code dir="auto">{codeSnippet}</code>
        <p dir="auto">{comment}</p>
        <footer>
          {row===hidden&&<button type="button" disabled={busy||readOnly||changed}
             onClick={()=>update(b=>({rows:[...b.rows,row]}))}><Check size={13}/>{zh?"加入批次":"Queue"}</button>}
          <button type="button" disabled={busy||readOnly} aria-pressed={moving===row.id} onClick={()=>move(row)}>
            <Crosshair size={13}/>{moving===row.id?(zh?"取消":"Cancel"):(zh?"重新定位":"Reattach")}</button>
          <button type="button" disabled={busy} onClick={()=>remove(row)}><X size={13}/>{zh?"移除":"Remove"}</button>
        </footer>
      </article>;
    })}
  </div>}
 </section>;
}
