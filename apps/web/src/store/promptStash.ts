import {useMemo,useSyncExternalStore} from "react";
import {LocalDrafts} from "./persistent";
import {threadDrafts} from "./threadDrafts";
import {exchangeDraft,validEntry,type Draft,type DraftAction,type PromptStashEntry} from "./promptStash.logic";

// Load earlier installations lazily. Remove only the migrated scope after
// successfully committing both its active draft and its shelf.
const legacy=new LocalDrafts<{entries:PromptStashEntry[]}>("prompt-stash",value=>Array.isArray(value.entries));
let revision=0;
const listeners=new Set<()=>void>();
function changed(){
  revision++;
  for(const fn of listeners)fn();
}
function subscribe(fn:()=>void){
  listeners.add(fn);
  return ()=>{listeners.delete(fn);};
}
threadDrafts.subscribe(changed);
legacy.subscribe(changed);

export function entriesFor(scope:string):PromptStashEntry[]{
  const saved=threadDrafts.get(scope)?.stashed??legacy.get("all")?.entries;
  return Array.isArray(saved)?saved.filter(e=>validEntry(e)&&e.scopeKey===scope):[];
}

export function useOtherPrompts(scope:string){
  const version=useSyncExternalStore(subscribe,()=>revision);
  return useMemo(()=>threadDrafts.otherWindows(scope),[scope,version]);
}

export function usePromptStash(scope:string){
  useSyncExternalStore(subscribe,()=>revision);
  return entriesFor(scope);
}

export function changeStash(scope:string,active:Draft,action:DraftAction):Draft|undefined{
  const prior=threadDrafts.get(scope);
  if(prior?.previous)return;
  const visible=entriesFor(scope);
  if(prior?.stashed&&prior.stashed.length!==visible.length)return;
  const update=exchangeDraft(scope,visible,active,action,crypto.randomUUID(),new Date().toISOString());
  if(!update)return;
  if(!threadDrafts.tryPersist(scope,{...update.active,stashed:update.entries}))return;
  const old=legacy.get("all");
  if(old?.entries.some(e=>validEntry(e)&&e.scopeKey===scope)){
     legacy.tryPersist("all",{entries:old.entries.filter(e=>!validEntry(e)||e.scopeKey!==scope)});
  }
  changed();
  return update.active;
}


// Exchange the submitted message for an empty draft before dispatch, in one
// durable write. On abrupt close the original is an ordinary recoverable stash.
// At capacity (or on quota errors), leave the editor intact until the reply.
export function stageSubmission(scope:string,active:Draft):string|undefined {
  const prior=threadDrafts.get(scope);
  if(prior?.previous)return;
  const entries=entriesFor(scope);
  if(prior?.stashed&&prior.stashed.length!==entries.length)return;
  const id=crypto.randomUUID();
  const next=exchangeDraft(scope,entries,active,{kind:"add"},id,new Date().toISOString());
  if(!next||!threadDrafts.tryPersist(scope,{...next.active,stashed:next.entries}))return;
  changed();
  return id;
}

export function settleSubmission(scope:string,id:string,accepted:boolean,restore:boolean) {
  const latest=threadDrafts.get(scope);
  const item=latest?.stashed?.find(e=>e.id===id&&e.scopeKey===scope);
  if(!latest||!item||!validEntry(item))return;
  const stashed=latest.stashed?.filter(e=>e!==item);
  if(accepted) {
    if(threadDrafts.tryPersist(scope,{...latest,stashed}))changed();
    return;
  }
  // Never replace a newer message, a queued edit, or an in-progress reference.
  if(!restore||latest.previous||latest.text||latest.attachments.length||latest.grillMe||latest.mode==="plan")return;
  const {text,attachments,doc,mode,grillMe,submission,draftTarget}=item;
  const draft={text,attachments,doc,mode,grillMe,submission,draftTarget};
  if(!threadDrafts.tryPersist(scope,{...draft,stashed}))return;
  changed();
  return draft;
}

// A successful withdrawal retires the submission ID, never its content.
// A later retry is a new user action. Preserve any draft typed in the meantime.
export function releaseSubmission(scope:string,id:string){
  const draft=threadDrafts.get(scope);
  if(!draft)return;
  const stashed=draft.stashed?.map(e=>e.submission?.id===id?{...e,submission:undefined}:e);
  if(draft.submission?.id!==id&&!draft.stashed?.some(e=>e.submission?.id===id))return;
  if(threadDrafts.tryPersist(scope,{
    ...draft,stashed,submission:draft.submission?.id===id?undefined:draft.submission,
  }))changed();
}
