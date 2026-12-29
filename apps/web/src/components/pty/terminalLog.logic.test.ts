import {it,expect} from "vitest";
import {TerminalLog,cleanLog,searchTerminalLog} from "./terminalLog.logic";

it("retains complete UTF-8 lines across every chunk and at the ring boundary",()=>{
  const log=new TerminalLog(22);
  const bytes=new TextEncoder().encode("old output before\n一句话\nhello!\n");
  for(const b of bytes) log.push(Uint8Array.of(b));
  expect(log.recent()).toBe("一句话\nhello!");
  expect(log.recent(1)).toBe("hello!");
  log.push(new TextEncoder().encode("x".repeat(100)+"\nlast\n"));
  expect(log.recent()).toBe("last");
});
it("keeps text and strips OSC titles and incomplete controls, even with literal brackets",()=>{
  const text=cleanLog("\x1b]52;c;not-a-selection\x07\x1b[36mA[b].+\x1b[0m\r\nSecond\x1b]0;never copy");
  expect(text).toBe("A[b].+\nSecond");
  expect(searchTerminalLog(text,"a[B].+")).toEqual([{prefix:"",hit:"A[b].+",suffix:""}]);
  expect(searchTerminalLog(text,".*")).toEqual([]);
  expect(searchTerminalLog(text," ")).toEqual([]);
});
it("bounds and prioritises the newest matching lines",()=>{
  const results=searchTerminalLog(Array.from({length:500},(_,i)=>"line"+i).join("\n"),"line");
  expect(results).toHaveLength(200);
  expect(results[0].suffix).toBe("499");
});
