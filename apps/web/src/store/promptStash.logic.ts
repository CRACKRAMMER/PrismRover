import type {ContextAttachment} from "@prism-rover/protocol";
import type {JSONContent} from "@tiptap/core";

export const MAX_PROMPT_STASH_ENTRIES=20;
export interface Draft {
  draftTarget?:import("@/store/draftTarget.logic").DraftTarget;
  submission?:import("./submission.logic").Submission;
  text:string;
  doc?:JSONContent;
  attachments:ContextAttachment[];
  mode:"plan"|"execute";
  grillMe?:boolean;
}
export interface PromptStashEntry extends Draft{
  id:string;
  scopeKey:string;
  createdAt:string;
  preview:string;
}
export type DraftAction={kind:"add"}|{kind:"adopt";draft:Draft}|{kind:"restore"|"remove";id:string};

function preview(draft:Draft){
  const clean=draft.text.replace(/\[\[ref:[a-z0-9_-]+\]\]/gi,"").trim();
  return clean ? Array.from(clean.replace(/\s+/g," ")).slice(0,120).join("") :
      draft.attachments.slice(0,3).map(a=>a.label).join(", ");
}
export function validEntry(entry:Partial<PromptStashEntry>|null):entry is PromptStashEntry {
 return !!entry && typeof entry.scopeKey==="string" && typeof entry.id==="string" &&
   typeof entry.createdAt==="string" && typeof entry.text==="string" &&
   typeof entry.preview==="string" && Array.isArray(entry.attachments) &&
   entry.attachments.every(a=>a&&typeof a.label==="string"&&typeof a.type==="string") &&
   (entry.mode==="plan"||entry.mode==="execute");
}
export function exchangeDraft(scope:string,entries:PromptStashEntry[],current:Draft,
  action:DraftAction,newId:string,now:string){
 if(!scope||entries.some(e=>!validEntry(e)||e.scopeKey!==scope))return;
 const selected="id" in action?entries.find(e=>e.id===action.id):undefined;
 if("id" in action&&!selected)return;
 const next=entries.filter(e=>e!==selected);
 const label=preview(current);
 if(action.kind==="add"&&!label)return;
 if(action.kind!=="remove"&&label){
    if(next.length>=MAX_PROMPT_STASH_ENTRIES || entries.some(e=>e.id===newId))return;
    const {text,attachments,doc,mode,grillMe,submission,draftTarget}=current;
    const replacement={id:newId,scopeKey:scope,preview:label,createdAt:now,text,attachments,doc,mode,grillMe,submission,draftTarget};
    if(!validEntry(replacement))return;
    next.unshift(replacement);
 }
 let active:Draft=current;
 if(action.kind==="adopt")active=action.draft;
 else if(action.kind==="add")active={text:"",attachments:[],mode:"execute"};
 else if(action.kind==="restore"&&selected){
    const {text,attachments,doc,mode,grillMe,submission,draftTarget}=selected;
    active={text,attachments,doc,mode,grillMe,submission,draftTarget};
 }
 return {entries:next,active};
}

