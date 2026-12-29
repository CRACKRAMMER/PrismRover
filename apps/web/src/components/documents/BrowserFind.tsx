import {useEffect,useRef,useState} from "react";
import {ArrowDown,ArrowUp,Search,X} from "lucide-react";
import {Action,Field} from "../ui/Controls";

export function BrowserFind({zh,onSearch,onClose,focusRequest}:{
  zh:boolean;
  onSearch:(query:string,reverse:boolean)=>Promise<boolean|undefined>;
  onClose:()=>void;
  focusRequest:number;
}){
  const field=useRef<HTMLInputElement>(null);
  const [query,write]=useState("");
  const [pending,setPending]=useState(false);
  const [message,report]=useState("");
  const revision=useRef(0);
  useEffect(()=>{
    field.current?.focus({preventScroll:true});
    field.current?.select();
  },[focusRequest]);
  useEffect(()=>()=>{revision.current++;},[]);
  async function search(reverse=false){
    if(!query.trim()||pending)return;
    const rev=++revision.current;
    setPending(true);
    report("");
    try{
      const result=await onSearch(query,reverse);
      if(revision.current===rev && result===false)report(zh?"无匹配":"No matches");
    }catch{
      if(revision.current===rev)report(zh?"查找失败":"Search failed");
    }finally{
      if(revision.current===rev)setPending(false);
    }
  }
  return <div role="search" className="doc-bar browser-find" onKeyDown={e=>{
    if(e.nativeEvent.isComposing||e.keyCode===229)return;
    if(e.key==="Escape"){e.stopPropagation();e.preventDefault();onClose();}
  }}>
    <label><Search size={14}/>
      <Field ref={field} value={query} placeholder={zh?"在页面中查找":"Find on page"}
        aria-label={zh?"在页面中查找":"Find on page"}
        maxLength={256} autoComplete="off" spellCheck={false}
        onChange={e=>{write(e.target.value);report("");revision.current++;setPending(false);}}
        onKeyDown={e=>{
          if(e.key==="Enter"&&!e.nativeEvent.isComposing&&e.keyCode!==229){
            e.preventDefault();e.stopPropagation();void search(e.shiftKey);
          }
        }} />
    </label>
    <span role="status">{message}</span>
    <Action disabled={pending||!query.trim()} aria-label={zh?"上一处":"Previous match"} onClick={()=>void search(true)}><ArrowUp size={14}/></Action>
    <Action disabled={pending||!query.trim()} aria-label={zh?"下一处":"Next match"} onClick={()=>void search()}><ArrowDown size={14}/></Action>
    <Action aria-label={zh?"关闭页面查找":"Close page search"} onClick={onClose}><X size={14}/></Action>
  </div>;
}
