import { useState, useRef, useEffect } from "react";
import { Search, ChevronUp, ChevronDown, X } from "lucide-react";
import { Action, Field } from "../ui/Controls";
import { searchTerminalLog } from "./terminalLog.logic";
import type { TerminalHandle } from "./LazyTerminal";

export function TerminalFind({handle,zh,onClose}:{
  handle:{current:TerminalHandle|null};zh:boolean;onClose:()=>void;
}){
 const [query,search]=useState("");
 const [results,set]=useState<ReturnType<typeof searchTerminalLog>>([]);
 const [index,select]=useState(0);
 const input=useRef<HTMLInputElement>(null);
 useEffect(()=>{
   const delay=setTimeout(()=>{
     select(0);
     set(query.trim()?searchTerminalLog(handle.current?.getRecentOutput(5000)??"",query):[]);
   },100);
   return ()=>clearTimeout(delay);
 },[handle,query]);
 const move=(delta:number)=>{
   const updated=searchTerminalLog(handle.current?.getRecentOutput(5000)??"",query);
   const count=updated.length, same=JSON.stringify(updated[0])===JSON.stringify(results[0]);
   set(updated);select(same&&count?(index+delta+count)%count:0);
   input.current?.focus();
 };
 const line=results[index];
 const t=(a:string,b:string)=>zh?a:b;
 const title=t("搜索本终端最近 512 KiB 内的 5000 行，最多显示最近 200 行匹配。","Search this terminal’s last 5,000 lines within 512 KiB. Up to 200 matching lines, newest first.");
 return <section className="term-find" role="search" aria-label={t("终端搜索","Terminal search")} title={title}>
   <div>
     <Search size={14}/>
     <Field type="text" autoFocus ref={input} maxLength={160} value={query} onChange={e=>{search(e.target.value);set([]);}}
       aria-label={t("搜索近期输出","Find recent output")} placeholder={t("搜索近期输出","Find recent output")}
       onKeyDown={e=>{
         if(e.nativeEvent.isComposing||e.keyCode===229||e.repeat)return;
         if(e.key==="Escape"){e.preventDefault();e.stopPropagation();onClose();}
         if(e.key==="Enter"){e.preventDefault();e.stopPropagation();move(e.shiftKey?-1:1);}
       }}/>
     <small aria-live="polite">{line?(index+1)+" / "+results.length:query.trim()?t("无匹配","No hits"):""}</small>
     <Action type="button" disabled={results.length<2} onClick={()=>move(-1)} aria-label={t("上一条匹配","Previous match")}><ChevronUp size={15}/></Action>
     <Action type="button" disabled={results.length<2} onClick={()=>move(1)} aria-label={t("下一条匹配","Next match")}><ChevronDown size={15}/></Action>
     <Action type="button" onClick={onClose} aria-label={t("关闭搜索","Close search")}><X size={14}/></Action>
   </div>
   {line&&<pre>{line.prefix}<mark>{line.hit}</mark>{line.suffix}</pre>}
 </section>;
}
