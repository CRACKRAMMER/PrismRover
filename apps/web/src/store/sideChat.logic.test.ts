import {describe,expect,it} from "vitest";
import type {Thread} from "@prism-rover/protocol";
import {compatibleSide,isSideOf,receiverOf,sameDestination,sideScope} from "./sideChat.logic";

describe("side conversations",()=>{
 const parent={id:"a",repoId:"r",worktreeId:"w",model:"m",provider:"api",profileId:"profile",policy:"auto"} as Thread;
 const child={...parent,id:"b",sideChatParentId:"a"};
 it("avoids reusing another receiver, a promoted chat or a closed branch",()=>{
    expect(compatibleSide(child,parent)).toBe(true);
    for(const patch of [{sideChatParentId:""},{repoId:"other"},{worktreeId:"other"},{sideChatParentId:"x"},{lifecycle:"archived" as const}]){
      expect(isSideOf({...child,...patch},parent)).toBe(false);
    }
    for(const patch of [{provider:"codex" as const},{profileId:"another"},{model:"x"},{instanceId:"another"},{reasoningEffort:"high"}]){
      expect(compatibleSide({...child,...patch},parent)).toBe(false);
    }
    expect(receiverOf(child)).toEqual({worktreeId:"w",model:"m",provider:"api",instanceId:"",profileId:"profile",roleId:"",policy:"auto",reasoningEffort:"",sideChatParentId:"a"});
 });
 it("isolates drafts and approvals after switches with colliding chat ids",()=>{
    expect(sideScope("one","a","b")).not.toBe(sideScope("two","a","b"));
    expect(sideScope("a:b","c")).not.toBe(sideScope("a","b:c"));
    const route={activeNodeId:"one",activeThreadId:"a",transport:{}};
    expect(sameDestination(route,{...route},"a")).toBe(true);
    for(const patch of [{activeThreadId:"b"},{activeNodeId:"two"},{transport:{}}]){
      expect(sameDestination(route,{...route,...patch},"a")).toBe(false);
    }
 });
});

