import {it,expect} from "vitest";
import {TerminalWriter,validEpoch} from "./terminalInput.logic";
it("orders keypresses even if the host runs different requests concurrently",async()=>{
 const buffers:string[]=[];
 const queue=new TerminalWriter(async d=>{buffers.push(d)});
 const done=["e","c","h","o","\r"].map(k=>queue.send(k));
 expect(buffers).toEqual(["e"]);
 await Promise.all(done);
 expect(buffers.join("")).toEqual("echo\r");
});
it("never flushes pending keys into another controller's shell",async()=>{
 const sent:string[]=[];
 const queue=new TerminalWriter(async d=>{sent.push(d)});
 const first=queue.send("a"); const second=queue.send("b");
 queue.stop(); await first; await expect(second).rejects.toThrow("control changed");
 expect(sent).toEqual(["a"]);
 await expect(queue.send("c")).rejects.toThrow();
 expect([undefined,null,0,-1,1.5,Number.NaN,1].filter(validEpoch)).toEqual([1]);
});
it("flushes no queued data after a failed write and bounds pending input",async()=>{
 const q=new TerminalWriter(async()=>{throw Error("unavailable")});
 await expect(q.send("a".repeat(300000))).rejects.toThrow(/full/);
 const result=await Promise.allSettled([q.send("a"),q.send("b")]);
 expect(result.map(r=>r.status)).toEqual(["rejected","rejected"]);
});
