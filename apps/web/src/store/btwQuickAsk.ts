import {create} from "zustand";
import type {Thread} from "@prism-rover/protocol";
import {parseBtwCommand} from "@/components/canvas/markdownAndBtw";
import {useWorkbenchStore} from "./useWorkbenchStore";
import {CommandIntentTracker} from "./commandIntents";
import {compatibleSide,isSideOf,receiverOf,sameDestination,sideScope} from "./sideChat.logic";

export {parseBtwCommand};

const intents=new CommandIntentTracker();
type Workbench=ReturnType<typeof useWorkbenchStore.getState>;

// One routing path for both the popup and the pinned panel. Never redirect an
// unacknowledged prompt to the first available thread after a list refresh.
export async function sendSidePrompt(wb:Workbench,parentId:string,side:Thread,text:string){
  const live=useWorkbenchStore.getState();
  const parent=live.threads.find(t=>t.id===parentId);
  const current=live.threads.find(t=>t.id===side.id);
  const expectedReceiver=receiverOf(side);
  if(!sameDestination(wb,live,parentId) || live.access!=="control" || !isSideOf(current,parent) ||
     JSON.stringify(receiverOf(current))!==JSON.stringify(expectedReceiver) || live.desk?.sessions[side.id]?.state ||
     current.status==="working" || live.questions.some(q=>q.threadId===side.id&&q.status==="pending") ||
     live.permissions.some(p=>p.threadId===side.id&&p.status==="pending"))return false;
  const key=sideScope(wb.activeNodeId,parentId,side.id);
  const payload={threadId:side.id,text,mode:"execute" as const,expectedReceiver,expectedWorktreeId:side.worktreeId};
  const requestId=intents.begin(key,"side",payload);
  try{
    const {accepted}=await wb.transport.call("thread.prompt",{...payload,requestId},{timeoutMs:75000});
    if(accepted)intents.acknowledge(key,requestId);
    return accepted;
  }catch(err){
    intents.fail(key,requestId,err);
    throw err;
  }
}

interface BtwQuickAskState {
  open:boolean;
  nodeId:string|null;
  parentThreadId:string|null;
  sideThreadId:string|null;
  forkedTurn:number;
  quote:string;
  sending:boolean;
  error:string;
  request:number;
  pinned:{scope:string; sideId:string}|null;
  openDraft:(parentId:string,quote?:string)=>void;
  ask:(parentId:string,question:string,quote?:string)=>Promise<boolean>;
  pinToRightPane:()=>void;
  selectPinned:(sideId:string)=>void;
  dismiss:()=>void;
}

function resolve(wb:Workbench,state:BtwQuickAskState,parentId:string){
  const parent=wb.threads.find(t=>t.id===parentId);
  const side=wb.threads.find(t=>t.id===state.sideThreadId);
  return state.nodeId===wb.activeNodeId && state.parentThreadId===parentId &&
    compatibleSide(side,parent)&&!wb.desk?.sessions[side.id]?.state ? side:undefined;
}

export const useBtwQuickAsk=create<BtwQuickAskState>((set,get)=>({
  open:false,nodeId:null,parentThreadId:null,sideThreadId:null,forkedTurn:0,quote:"",
  sending:false,error:"",request:0,pinned:null,
  openDraft:(parentId,quote="")=>{
    const wb=useWorkbenchStore.getState(),state=get();
    // The first Rover quick ask is a local draft. Only submitting a
    // question may create its parent, and ask() still requires a live match.
    const planned = parentId === "rover_main" && wb.roverOpen && !!wb.activeNodeId &&
      !wb.threads.some(t=>t.id===parentId);
    if((!planned&&!sameDestination(wb,wb,parentId))||wb.access!=="control")return;
    if(state.sending&&state.nodeId===wb.activeNodeId&&state.parentThreadId===parentId)return;
    const side=resolve(wb,state,parentId);
    set({open:true,nodeId:wb.activeNodeId,parentThreadId:parentId,
      sideThreadId:side?.id??null,forkedTurn:side?.forkedTurn??0,
      request:state.request+1,sending:false,quote:quote.trim().slice(0,600),error:""});
  },
  ask:async(parentId,raw,quoteOverride)=>{
    const question=raw.trim(),state=get(),wb=useWorkbenchStore.getState();
    if(!sameDestination(wb,wb,parentId)||wb.access!=="control")return false;
    const same=state.nodeId===wb.activeNodeId&&state.parentThreadId===parentId;
    if(same&&state.sending)return false;
    const quote=(quoteOverride??(same?state.quote:"")).trim().slice(0,600);
    if(!question){state.openDraft(parentId,quote);return false;}
    const zh=wb.locale==="zh";
    let side=resolve(wb,state,parentId);
    if(same&&state.open&&state.sideThreadId&&!side){
      set({error:zh?"侧聊已变化，请关闭后重新打开":"Side chat changed. Close and reopen it."});
      return false;
    }
    const request=state.request+1;
    set({open:true,nodeId:wb.activeNodeId,parentThreadId:parentId,sideThreadId:side?.id??null,
      forkedTurn:side?.forkedTurn??0,quote,request,sending:true,error:""});
    // Switching away and back during fork/refresh is still a routing change.
    // Invalidate that operation immediately, even if both final IDs match.
    const unwatch=useWorkbenchStore.subscribe(after=>{
      if(get().request===request && (!sameDestination(wb,after,parentId)||after.access!=="control")){
        get().dismiss();
      }
    });
    const valid=()=>get().request===request && get().open &&
      sameDestination(wb,useWorkbenchStore.getState(),parentId);
    try{
      if(!side){
        const fork=await wb.forkThread(parentId,undefined,{
          sideChat:true,title:"/btw · "+question.slice(0,26)
        });
        if(!valid())return false;
        if(!fork || !compatibleSide(fork,wb.threads.find(t=>t.id===parentId))){
          set({error:zh?"未能建立侧聊，请检查会话设置":"Could not start a side chat. Check your session."});
          return false;
        }
        side=fork;
        set({sideThreadId:side.id,forkedTurn:side.forkedTurn??0});
      }
      const text=quote?"> "+quote.replace(/\n/g,"\n> ")+"\n\n"+question:question;
      const accepted=await sendSidePrompt(wb,parentId,side,text);
      if(valid()){
        if(accepted)set({quote:""});
        else set({error:zh?"侧聊忙碌或已变化，问题已保留":"Side chat is busy or has changed. Question retained."});
      }
      return accepted;
    }catch{
      if(valid())set({error:zh?"发送未确认，问题已保留。请核对侧聊后重试。":"Send not confirmed. Check the side chat before retrying."});
      return false;
    }finally{
      unwatch();
      if(get().request===request)set({sending:false});
    }
  },
  selectPinned:(sideId)=>{
    const wb=useWorkbenchStore.getState();
    set({pinned:{scope:sideScope(wb.activeNodeId,wb.activeThreadId),sideId}});
  },
  pinToRightPane:()=>{
    const wb=useWorkbenchStore.getState(),state=get();
    if(!state.parentThreadId||state.sending||!sameDestination(wb,wb,state.parentThreadId))return;
    const side=resolve(wb,state,state.parentThreadId);
    if(!side)return;
    state.selectPinned(side.id);
    state.dismiss();
    wb.setInspectorTab("sidechat");
  },
  dismiss:()=>set(state=>({open:false,quote:"",error:"",sending:false,request:state.request+1})),
}));
