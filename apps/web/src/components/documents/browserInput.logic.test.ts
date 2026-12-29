import {describe,it,expect,vi} from "vitest";
import {BrowserInput,canMeasureBrowser,previewScale} from "./browserInput.logic";
import {computeBrowserViewport} from "./browserViewport.logic";

function deferred(){
  let resolve!:()=>void;
  let reject!:(err:Error)=>void;
  const promise=new Promise<void>((ok,fail)=>{resolve=ok; reject=fail});
  return {promise,resolve,reject};
}

describe("preview lease and viewport",()=>{
  it("drops obsolete navigation input without completing a later queue",async()=>{
    const q=new BrowserInput();
    const stalled=deferred(), now=deferred();
    const old=vi.fn(()=>stalled.promise), fresh=vi.fn(()=>now.promise), error=vi.fn();
    q.enqueue({op:"insert_text",text:"previous"},old,error);
    q.enqueue({op:"press_key",key:"Enter"},old,error);
    q.cancel();
    q.enqueue({op:"insert_text",text:"current"},fresh,error);
    q.enqueue({op:"insert_text",text:"你"},fresh,error);
    q.enqueue({op:"insert_text",text:"好"},fresh,error);
    stalled.reject(new Error("late"));
    await Promise.resolve();
    expect(old).toHaveBeenCalledTimes(1);
    expect(error).not.toHaveBeenCalled();
    expect(q.busy).toBe(true);
    now.resolve();
    await Promise.resolve();
    expect(fresh).toHaveBeenLastCalledWith(expect.objectContaining({text:"你好"}));
    await Promise.resolve();
    expect(q.busy).toBe(false);
  });
  it("interrupts instead of sending a truncated submission on overflow, failure or oversized paste",async()=>{
    const q=new BrowserInput(), error=vi.fn(), stopped=deferred();
    const send=vi.fn(()=>stopped.promise);
    for(let i=0;i<129;i++)q.enqueue({op:"press_key",key:"Left"},send,error);
    q.enqueue({op:"press_key",key:"Enter"},send,error);
    expect(error).toHaveBeenCalledOnce();
    q.enqueue({op:"insert_text",text:"汉".repeat(23000)},send,error);
    expect(error).toHaveBeenCalledTimes(2);
    q.enqueue({op:"insert_text",text:"changed"},send,error);
    q.enqueue({op:"press_key",key:"Enter"},send,error);
    stopped.reject(Error("offline"));
    await Promise.resolve();
    expect(error).toHaveBeenCalledTimes(3);
    expect(send).toHaveBeenCalledTimes(2);
    expect(q.busy).toBe(false);
  });
  it("coalesces only consecutive moves and bounds scaled viewports",async()=>{
    const q=new BrowserInput(),error=vi.fn();
    const send=vi.fn(async()=>{});
    for(let i=0;i<80;i++) q.enqueue({op:"mouse",phase:"move",x:i},send,error);
    q.enqueue({op:"mouse",phase:"up"},send,error);
    await Promise.resolve(); await Promise.resolve();
    expect(send).toHaveBeenCalledTimes(3);
    expect(send).toHaveBeenNthCalledWith(2,expect.objectContaining({x:79}));
    expect(canMeasureBrowser({width:0,height:720})).toBe(false);
    expect(previewScale(50,"browser.out")).toBe(50);
    expect(previewScale(200,"browser.in")).toBe(200);
    expect(previewScale(150,"browser.reset")).toBe(100);
    expect(computeBrowserViewport({width:900,height:720},1.5)).toEqual({width:600,height:480});
  });
});
