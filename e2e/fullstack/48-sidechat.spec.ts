import { expect,test } from "@playwright/test";
import {withChat} from "../fixtures/chat";

test("48 · failed quick asks retain the draft, pinning targets the right fork and promotion invalidates its old route",async({page})=>{
  let rejected=false;
  let lastSideRequest:Record<string,unknown>|undefined;
  await page.routeWebSocket(/^ws:\/\/127\.0\.0\.1:/,client=>{
    const host=client.connectToServer();
    client.onMessage(raw=>{
      const req=JSON.parse(raw.toString());
      if(req.method==="thread.prompt"&&req.params?.expectedReceiver?.sideChatParentId){
        if(!rejected){
          rejected=true;
          client.send(JSON.stringify({jsonrpc:"2.0",id:req.id,error:{code:-32602,message:"fixture rejection"}}));
          return;
        }
        lastSideRequest=req.params;
      }
      host.send(raw);
    });
  });
  await withChat(page,async({host,api,threadId})=>{
    const box=page.locator(".prompt-box [role=textbox]");
    const card=page.getByRole("region",{name:"/btw quick ask"});
    api.enqueue({kind:"sse_text",chunks:["Parent answer"]});
    await box.fill("Parent only");
    await box.press("Enter");
    await expect(page.getByText("Parent answer",{exact:true})).toBeVisible();
    const question="/btw First question";
    await box.fill(question);
    await box.press("Enter");
    await expect(card).toContainText("Send not confirmed");
    await expect(box).toContainText(question);
    api.enqueue({kind:"sse_text",chunks:["Side answer 1"]});
    await box.press("Enter");
    await expect(card).toContainText("Side answer 1");
    await expect(card).not.toContainText("Parent only");
    await expect(box).not.toContainText(question);
    const sideList=async()=>(await host.rpcCall<{threads:{id:string,sideChatParentId:string,title:string}[]}>("thread.list")).threads.filter(t=>t.sideChatParentId===threadId);
    const sides=await sideList();
    expect(sides).toHaveLength(1);
    const sideId=sides[0].id;
    expect(lastSideRequest?.threadId).toBe(sideId);
    await card.getByRole("button",{name:"Pin right"}).click();
    const panel=page.getByTestId("sidechat");
    await expect(panel).toContainText("Side answer 1");
    await expect(panel).not.toContainText("Parent answer");
    const right=panel.getByRole("textbox");
    await right.fill("Unsent in one");
    await panel.getByTitle("Fork new side chat").click();
    await expect(right).toHaveValue("");
    await right.fill("Unsent in two");
    await box.fill("/btw");
    await box.press("Enter");
    await expect(card).toBeVisible();
    await card.getByRole("button",{name:"Pin right"}).click();
    await expect(right).toHaveValue("Unsent in one");
    await expect(panel).toContainText("Side answer 1");
    await right.clear();
    const events=async()=>(await host.rpcCall<{events:{kind:string,payload:{text?:string}}[]}>("thread.events",{threadId:sideId})).events;
    expect((await events()).filter(e=>e.kind==="user_message"&&e.payload.text==="First question")).toHaveLength(1);
    await box.fill("Keep my main draft");
    const ask=host.rpcCall("question.ask",{threadId:sideId,title:"One check",questions:[{
      id:"target",prompt:"Where to send?",multiSelect:false,allowCustom:false,options:[{id:"1",label:"Inside this fork"},{id:"2",label:"Elsewhere"}]}]});
    const decision=page.getByRole("region",{name:"Agent Question"});
    await expect(decision).toContainText("First question");
    await decision.getByRole("button",{name:"Inside this fork"}).click();
    await decision.getByRole("button",{name:"Submit"}).click();
    expect(await ask).toEqual({answers:{target:["Inside this fork"]}});
    await expect(box).toContainText("Keep my main draft");
    await panel.getByTitle("Promote to main thread").click();
    await expect.poll(async()=>(await sideList()).length).toBe(1);
    await expect(host.rpcCall("thread.prompt",{...lastSideRequest,requestId:"wrong_branch_after_promotion",text:"stale"})).rejects.toThrow(/receiver_drifted/);
    expect(api.requests).toHaveLength(2);
  });
});

test("48 · switching parent before the fork receipt never sends the first question to the wrong session",async({page})=>{
  let release:undefined|(()=>void),held:unknown;
  let sent=false;
  await page.routeWebSocket(/^ws:\/\/127\.0\.0\.1:/,client=>{
    const server=client.connectToServer();
    client.onMessage(raw=>{
      const msg=JSON.parse(raw.toString());
      if(msg.method==="thread.fork")held=msg.id;
      if(msg.method==="thread.prompt")sent=true;
      server.send(raw);
    });
    server.onMessage(raw=>{
      const msg=JSON.parse(raw.toString());
      if(held!==undefined&&msg.id===held){
        held=undefined;
        release=()=>client.send(raw);
      }else client.send(raw);
    });
  });
  await withChat(page,async({create,api})=>{
    await create("Independent two");
    const box=page.locator(".prompt-box [role=textbox]");
    await box.fill("/btw Private note");
    await box.press("Enter");
    await expect.poll(()=>!!release).toBe(true);
    await page.locator(".session-row").getByText("Independent two",{exact:true}).click();
    await expect(page.locator(".btw-card")).toHaveCount(0);
    await box.fill("Leave this alone");
    release!();
    await expect(box).toContainText("Leave this alone");
    await page.locator(".session-row").getByText("Interaction tests",{exact:true}).click();
    // An unacknowledged draft from an unmounted composer remains retrievable.
    await expect(page.getByText("Leave this alone",{exact:true})).toHaveCount(0);
    await expect(page.locator(".btw-card")).toHaveCount(0);
    await page.getByRole("button",{name:"Open prompt stash"}).click();
    await expect(page.getByText("/btw Private note",{exact:true})).toBeVisible();
    expect(sent).toBe(false);
    expect(api.requests).toHaveLength(0);
  });
});

