import {create} from "zustand";
import type {RoverTransport} from "../transport/types";
import type {Lease} from "./terminalInput.logic";
import {sameTerminal, type StopTarget} from "./terminalStop.logic";

// Only immutable IDs and local tab preferences persist. Never persist a
// lease, input, scrollback, or an intent to take control after reconnecting.
const key="prism.rover.local.terminal-tabs.v1";
type Pref="hidden"|"pinned";
function saved():Record<string,Pref>{
  try {
    const value=JSON.parse(localStorage.getItem(key)??"{}");
    return Object.fromEntries(Object.entries(value).filter(([,v])=>v==="hidden"||v==="pinned").slice(-512)) as Record<string,Pref>;
  }catch{return {};}
}
type Target={sessionId:string;transport:RoverTransport};
export type Owner=Target & Lease & {send:(text:string)=>Promise<void>};
type Views={
  prefs:Record<string,Pref>;
  owners:Owner[];
  stopping:StopTarget[];
  created:Target[];
};
export const useTerminalViews=create<Views>(()=>({prefs:saved(),owners:[],created:[],stopping:[]}));
export const terminalKey=(node:string|null,id:string)=>JSON.stringify([node,id]);
export function preference(node:string|null,id:string,pref?:Pref){
 const prefs={...useTerminalViews.getState().prefs};
 const k=terminalKey(node,id);
 delete prefs[k];
 if(pref)prefs[k]=pref;
 useTerminalViews.setState({prefs});
 try{localStorage.setItem(key,JSON.stringify(Object.fromEntries(Object.entries(prefs).slice(-512))))}catch{/* this window only */}
}
// One pending request per physical terminal, even across pane remounts.
export function beginTerminalStop(target: StopTarget) {
  if (useTerminalViews.getState().stopping.some(t => sameTerminal(t, target))) return;
  useTerminalViews.setState(s => ({ stopping: [...s.stopping, target] }));
  return () => useTerminalViews.setState(s => ({ stopping: s.stopping.filter(t => t !== target) }));
}
export function ownTerminal(owner:Owner){
 useTerminalViews.setState(s=>({owners:[...s.owners.filter(o=>o.sessionId!==owner.sessionId||o.transport!==owner.transport),owner]}));
}
export function clearOwner(viewId:string){
 useTerminalViews.setState(s=>({owners:s.owners.filter(o=>o.viewId!==viewId)}));
}
export function markNewTerminal(transport:RoverTransport,sessionId:string){
 useTerminalViews.setState(s=>({created:[...s.created.slice(-15),{transport,sessionId}]}));
}
export function consumeTerminal(transport:RoverTransport,sessionId:string){
 const s=useTerminalViews.getState();
 const created=s.created.filter(o=>o.sessionId!==sessionId||o.transport!==transport);
 if(created.length===s.created.length)return false;
 useTerminalViews.setState({created});
 return true;
}

