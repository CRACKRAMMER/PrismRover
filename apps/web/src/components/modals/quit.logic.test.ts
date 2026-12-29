import { expect, it } from "vitest";
import { closeIntent, exitAction } from "./quit.logic";

const original = { nodeId: "this-device", instance: "before-upgrade" };

it("only stops the instance the user saw, with no implicit OS termination", () => {
  expect(exitAction(original, false, false)).toEqual({kind:"rpc",...original, force:false});
  for (const state of [{busy:true}, {remote:true}]) {
    const host = {...original,...state};
    expect(exitAction(host, false, false)).toEqual({kind:"close"});
    expect(exitAction(host, true, false)).toEqual({kind:"rpc",...original, force:true});
  }
  const failed={...original, failed:true};
  expect(exitAction(failed, false, false)).toEqual({kind:"close"});
  expect(exitAction(failed, true, false)).toEqual({kind:"terminate", instance:original.instance});
});

it("an unknown host, missing confirmation or pending write blocks termination", () => {
  for(const state of [{},{nodeId:"local",failed:true},{...original,instance:""}]){
    expect(()=>exitAction(state,true,false)).toThrow();
    expect(exitAction(state,false,false)).toEqual({kind:"close"});
  }
  for (const force of [false,true])
    expect(()=>exitAction({...original,failed:true},force,true)).toThrow();
});

it("distinguishes close, explicit quit and unsaved work",()=>{
  expect(closeIntent(true,"smart",true)).toBe("hide");
  expect(closeIntent(true,"smart",false)).toBe("quit");
  expect(closeIntent(true,"tray",false)).toBe("hide");
  expect(closeIntent(true,"ask",false)).toBe("review");
  for(const preference of ["smart","ask","tray"] as const){
    expect(closeIntent(false,preference,true)).toBe("review");
    expect(closeIntent(false,preference,false)).toBe("quit");
  }
});
