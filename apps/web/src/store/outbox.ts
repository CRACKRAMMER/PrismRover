import {capture} from "@/platform/runtime";
import { create } from "zustand";
import {dispatchReceipt,receiptParams,submissionId,type Submission} from "./submission.logic";
import {receiverOf} from "./sideChat.logic";
import {CommandIntentTracker} from "./commandIntents";
import {sessionVersion} from "./threadEvents.logic";
import { LocalDrafts } from "./persistent";
import { useWorkbenchStore as store } from "./useWorkbenchStore";
import type { DeskEdit } from "@prism-rover/protocol";
type Delivery = "queue" | "steer";
const preferences = new LocalDrafts<{ delivery: Delivery }>(
  "delivery",
  (p) => p.delivery === "queue" || p.delivery === "steer",
);
export const useOutbox = create(() => ({
  delivery: preferences.get("default")?.delivery ?? "queue",
}));
export function chooseDelivery(delivery: Delivery) {
  if (!preferences.tryPersist("default", {delivery})) return;
  useOutbox.setState({ delivery });
}
const queueCommands=new CommandIntentTracker();
// Resolve the original action before a retry, even after the queue drained or
// the preferred follow-up mode changed. Never interrupt a later turn.
export async function dispatchMessage(edit: DeskEdit, submission:Submission, retry:boolean) {
  const s=store.getState();
  const route=submission.dispatch;
  const id=submissionId(submission);
  const host=s.activeNodeId;
  const receiver=s.threads.find(t=>t.id===route?.threadId);
  if (!host || !id || !route || !receiver || route.threadId!==edit.threadId || s.access!=="control")return false;
  if(submission.receiptScope && submission.receiptScope!==s.receiptScope){
    s.showToast(s.locale==="zh"?"请使用原配对核对发送结果。":"Check delivery using the original pairing.","error");
    return false;
  }
  if(retry){
    try{
      const result=await s.transport.call("command.lookup",receiptParams(id,route));
      if(dispatchReceipt(id,route,{nodeId:host,threadId:receiver.id,worktreeId:receiver.worktreeId},result))return true;
      const current=store.getState();
      if(current.transport!==s.transport || current.activeThreadId!==s.activeThreadId || current.access!=="control")return false;
    }catch(error){
      if(store.getState().transport===s.transport)s.showToast(String(error),"error");
      return false;
    }
  }
  const current=store.getState();
  const target=current.threads.find(t=>t.id===route.threadId);
  if(!edit.prompt || !target || submission.receiver!==JSON.stringify(receiverOf(target)) ||
    (submission.receiptScope && submission.receiptScope!==current.receiptScope) ||
    (route.expectedTurn!==undefined && target.turnCount!==route.expectedTurn)){
    s.showToast(s.locale==="zh"?"轮次或接收者已变化，请核对后编辑草稿。":"Turn or recipient changed. Check the draft before sending.","error");
    return false;
  }
  const commandId="send_"+id;
  const prompt={...edit.prompt,expectedReceiver:receiverOf(target),expectedReceiptScope:submission.receiptScope};
  return editDesk({...edit,prompt,action:route.action,expectedTurn:route.expectedTurn,id:route.item?.id??commandId,
    expectedRevision:route.item?.revision,commandId});
}
export async function editDesk(edit: DeskEdit) {
  const s = store.getState();
  if (s.access !== "control") return false;
  const scope=edit.action==="job.run"
    ? JSON.stringify(["schedule",s.activeNodeId,edit.id])
    : JSON.stringify(["dispatch",s.activeNodeId,edit.threadId]);
  let dispatch:string|undefined;
  try {
    let payload: DeskEdit = edit.commandId
      ? edit
      : {
          ...edit,
          commandId: `cmd_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
        };
    const info = payload.threadId ? s.desk?.sessions[payload.threadId] : undefined;
    if (info && payload.expectedVersion === undefined && [
      "reorder_queue", "move_queue_top", "withdraw", "clear_queue", "archive", "restore", "trash", "purge", "rename",
    ].includes(payload.action)) {
      const thread=s.threads.find(t=>t.id===payload.threadId);
      payload = {...payload, expectedVersion:thread ? sessionVersion(thread,s.desk) : info.version};
    }
    if (payload.prompt && !payload.relay) {
      const context = capture(
        s.threads.find(t => t.id === payload.prompt?.threadId)?.worktreeId,
        payload.prompt.threadId,
        payload.prompt.attachments,
      );
      if (context) {
        payload = {
          ...payload,
          action: payload.action === "steer" ? "queue" : payload.action,
          prompt: { ...payload.prompt, context },
        };
      }
    }
    if(!edit.commandId && !edit.id && payload.prompt && ["queue","steer","interrupt"].includes(payload.action)){
      dispatch=queueCommands.begin(scope,"msg",{...payload,commandId:undefined});
      payload={...payload,id:dispatch,commandId:dispatch};
    }
    if(!edit.commandId && edit.action==="job.run"){
      dispatch=queueCommands.begin(scope,"run",edit);
      payload={...payload,commandId:dispatch};
    }
    const result=await s.transport.call("desk.edit", payload);
    if((edit.action==="steer"||edit.action==="queue.steer")&&store.getState().transport===s.transport) {
      const zh=s.locale==="zh";
      if(result.delivery==="review") s.showToast(zh?"引导回执异常，请核实后再继续":"Steering unconfirmed. Review before resending.","error");
      else if(result.delivery==="pending") s.showToast(zh?"正在核实投递状态":"Checking delivery status","info");
      else if(result.delivery!=="steered") s.showToast(zh?"本轮无法引导，消息已排队":"Steering unavailable. Message queued.","info");
    }
    if(dispatch) queueCommands.acknowledge(scope,dispatch);
    // A successful receipt stays authoritative after navigation. Refreshing
    // the cache is separate from accepting the command.
    if (store.getState().transport === s.transport) await s.refreshDesk().catch(()=>{});
    return true;
  } catch (error) {
    if(dispatch)queueCommands.fail(scope,dispatch,error);
    if (store.getState().transport !== s.transport) return false;
    if (/receiver_drifted|reconnect with the original pairing/.test(String(error))) {
      s.showToast(s.locale==="zh"?"接收者或配对已变化，消息未投递。请核对后编辑草稿。":"Recipient or pairing changed. Check your draft before sending.","error");
    } else if (/session changed|schedule changed|revision_conflict/.test(String(error))) {
      await s.refreshDesk();
      if (store.getState().transport !== s.transport) return false;
      s.showToast(s.locale === "zh" ? "会话已在其他端更新，已保留你的编辑。请核对最新内容。" :
        "This session changed. Your edits are safe. Review the latest version.", "error");
    } else s.showToast(String(error), "error");
    return false;
  }
}
