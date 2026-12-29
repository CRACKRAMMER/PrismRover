import { once } from "node:events";
import type { IsolatedProverd } from "./proverd";

/** A disposable engine connection. Browser-frame bytes and simulated forms
 * stay in this process. The real host controls identity and authorization. */
export async function startBrowserEngine(host:IsolatedProverd){
 const url=new URL(host.runtime.localWsUrl);
 url.searchParams.set("token",host.token);
 const ws=new WebSocket(url);
 const calls:string[]=[];
 const page={privacyVerified:true,guarded:true,url:"",title:"Local sample",text:"SELECTED_PAGE_MARKER",sensitive:false};
 const png="iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=";
 try{
   await once(ws,"open",{signal:AbortSignal.timeout(5000)});
   let seq=0;
   const send=(method:string,params:object)=>ws.send(JSON.stringify({id:++seq,jsonrpc:"2.0",method,params}));
   const started=Promise.withResolvers<boolean>();
   ws.onmessage=event=>{
     const msg=JSON.parse(event.data);
     if(msg.id===1){started.resolve(msg.result===true);return;}
     if(msg.method!=="core.request")return;
     const {id,action}=msg.params;
     calls.push(action.op);
     if(action.url)page.url=action.url;
     send("core.reply",{id,result:{...page,guarded:action.guardAgent===true && page.guarded,activeTabId:"foreground",tabs:[{active:true,id:"foreground",title:page.title},{id:"background",title:"NOT_SHARED"}],passed:action.op==="page_find"&&page.text.includes(action.text),image:png,imageFormat:"png",viewport:{width:800,height:600},
         consoleLogs:["CONSOLE_MARKER"],streaming:action.op==="stream_start"}});
   };
   send("core.register",{build:9199});
   if(!await started.promise)throw Error("test engine unavailable");
   return {page,calls,close:()=>ws.close()};
 }catch(err){ws.close();throw err;}
}

