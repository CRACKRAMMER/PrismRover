import { useId, useState } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown, ChartNoAxesCombined, ShieldCheck } from "lucide-react";
import { product } from "@/platform/workspaces";
import { useWorkbenchStore } from "@/store/useWorkbenchStore";
import { Action } from "./Controls";
import { useAnchoredMenu } from "./useAnchoredMenu";

type Role = {id:string;name:string;readOnly:boolean;localActions:boolean};
const roles: Role[] = product.roles;
export function roleFor(id?:string){return roles.find(r=>r.id===(id||product.defaultRole))}

export function RolePicker({value,disabled,onChange}:{
 value?:string;disabled:boolean;onChange:(id:string)=>void;
}) {
 const role=roleFor(value);
 const zh=useWorkbenchStore(s=>s.locale==="zh");
 const [menu,show]=useState<{anchor:HTMLElement;page:string}|null>(null);
 const popup=useAnchoredMenu(menu,()=>show(null));
 const id=useId();
 if(!role)return null;
 const Icon=role.readOnly?ShieldCheck:ChartNoAxesCombined;
 const title=zh?"切换角色":"Switch role";
 return <>
   <Action type="button" className="role-trigger" aria-label={title+" · "+role.name}
     disabled={disabled} aria-expanded={!!menu} aria-controls={menu?id:undefined} title={role.name}
     onClick={e=>show(menu?null:{anchor:e.currentTarget,page:"role"})}>
     <Icon size={16}/><span className="truncate">{role.name}</span><ChevronDown size={13}/>
   </Action>
   {menu&&createPortal(<div className="runtime-menu policy-menu" id={id} ref={popup} role="group" aria-label={title} tabIndex={-1}>
     <header>{title}</header>
     {roles.map(r=><Action key={r.id} type="button" className="model-row" aria-pressed={r.id===role.id}
       onClick={()=>{show(null);menu.anchor.focus({preventScroll:true});if(r.id!==role.id)onChange(r.id)}}>
       {r.readOnly?<ShieldCheck size={17}/>:<ChartNoAxesCombined size={17}/>}
       <span className="model-name"><span>{r.name}</span>
       <small>{r.readOnly?(zh?"只读核查，禁止写入与本机命令":"Read only · No writes or local commands"):(zh?"可使用写入工具，按权限审批":"Write tools subject to approval")}</small></span>
       {r.id===role.id&&<Check size={15}/>}
     </Action>)}
   </div>,document.body)}
 </>;
}
