import type {Thread} from "@prism-rover/protocol";

export function receiverOf(thread:Thread){
  return {
    worktreeId:thread.worktreeId,provider:thread.provider,model:thread.model??"",
    instanceId:thread.instanceId??"",profileId:thread.profileId??"",roleId:thread.roleId??"",
    policy:thread.policy,reasoningEffort:thread.reasoningEffort??"",sideChatParentId:thread.sideChatParentId??""
  };
}

export function isSideOf(side:Thread|undefined,parent:Thread|undefined):side is Thread{
  return !!parent&&!!side&&parent.id!==side.id&&side.sideChatParentId===parent.id &&
    side.worktreeId===parent.worktreeId&&side.repoId===parent.repoId&&(!side.lifecycle||side.lifecycle==="active");
}

export function compatibleSide(side:Thread|undefined,parent:Thread|undefined):side is Thread{
  return !!parent && isSideOf(side,parent) && side.provider===parent.provider &&
    (side.instanceId??"")===(parent.instanceId??"")&&(side.profileId??"")===(parent.profileId??"")&&
    side.model===parent.model&&(side.reasoningEffort??"")===(parent.reasoningEffort??"");
}

export function sideScope(host:string|null,parentId:string|null,sideId?:string|null){
  return JSON.stringify([host,parentId,sideId??""]);
}

// A late response can only replace content displayed by the same host and chat.
export function sameDestination(
  before:{activeNodeId:string|null;activeThreadId:string|null;transport:unknown},
  after:{activeNodeId:string|null;activeThreadId:string|null;transport:unknown},
  parentId:string
){
  return !!before.activeNodeId && before.activeNodeId===after.activeNodeId &&
    before.activeThreadId===parentId && after.activeThreadId===parentId && before.transport===after.transport;
}

