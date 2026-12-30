import {expect,test,type Page} from "@playwright/test";
import {join} from "node:path";
import {readFile, writeFile} from "node:fs/promises";
import {withChat} from "../fixtures/chat";
import {attachBrowserErrorCollector, seedLiveConnection} from "../fixtures/webServer";
import {pairDevice} from "../fixtures/proverd";
import type {PtySession, RpcResult} from "../../packages/protocol/schema";

const button=(page:Page,name:string)=>page.getByRole("button",{name,exact:true});
const own=(page:Page)=>page.getByText("In control",{exact:true});
const take=(page:Page)=>button(page,"Watching · Take control");
const background=(page:Page)=>button(page,"Background · 1");
async function command(page:Page,cmd:string){
 await expect(own(page)).toBeVisible();
 await page.locator(".xterm-helper-textarea").first().focus();
 await page.keyboard.type(cmd);
 await page.keyboard.press("Enter");
}

test("22 · observer cannot resize, takeover changes control, closing and reopening preserves process and shell state", async({page})=>{
 await withChat(page,async({host,repoPath})=>{
   const sessions=async()=> (await host.rpcCall<{sessions:PtySession[]}>("pty.list")).sessions;
   const current=async()=> (await sessions())[0];
   const proof=async()=>readFile(join(repoPath,"pty-proof"),"utf8").catch(()=>"");
   await page.keyboard.press("Control+Backquote");
   await button(page,"New Shell").click();
   await command(page,"TAG=ordered_123456789; echo $TAG > pty-proof");
   await expect.poll(proof).toBe("ordered_123456789\n");
   const {rows,cols,id,pid}=await current();
   const other=await page.context().newPage();
   const errors=attachBrowserErrorCollector(other);
   try{
     await other.setViewportSize({width:1070,height:620});
     await other.goto(page.url());
     await other.locator(".session-row").getByText("Interaction tests",{exact:true}).click();
     await other.keyboard.press("Control+Backquote");
     await expect(take(other)).toBeVisible();
     await expect(other.locator(".term-tools").getByRole("button",{name:/Take control/})).toBeEnabled();
     await expect(own(page)).toBeVisible();
     await other.setViewportSize({width:1110,height:730});
     await expect(other.locator(".xterm-rows").first()).toBeVisible();
     expect(await current()).toMatchObject({id,pid,rows,cols,status:"running"});
     const screen=other.getByTestId("terminal-surface");
     await expect(screen).toHaveAttribute("data-cols",String(cols));
     await expect(screen).toHaveAttribute("data-rows",String(rows));
     await take(other).click();
     await expect(take(page)).toBeVisible();
     await command(other,'echo "$TAG second" >> pty-proof');
     await expect.poll(proof).toContain("ordered_123456789 second\n");
     await button(other,"Close terminal tab and keep running").click();
     await expect(background(other)).toBeVisible();
     await expect(own(other)).toHaveCount(0);
     expect(await current()).toMatchObject({id,pid,status:"running"});
     await background(other).click();
     await other.getByRole("button",{name:/Reopen/}).click();
     await expect(take(other)).toBeVisible();
     await take(page).click();
     await command(page,'echo "$TAG returned" >> pty-proof');
     await expect.poll(proof).toContain("ordered_123456789 returned\n");
     await expect(screen).toHaveAttribute("data-cols",String((await current()).cols));
     await expect(other.locator(".xterm-rows")).toContainText("returned");
     if(process.env.PRISM_EVIDENCE)await other.screenshot({path:join(process.env.PRISM_EVIDENCE,"terminal-observer.png")});
     await button(page,"Stop process").click();
     await button(page,"Cancel").click();
     expect(await current()).toMatchObject({id,pid,status:"running"});
     await button(page,"Stop process").click();
     await button(page,"Confirm stop").click();
     await expect.poll(async()=> (await sessions()).some(x=>x.id===id&&x.status==="running")).toBe(false);
     await expect(page.locator(".xterm-helper-textarea")).toHaveCount(0);
     errors.assertClean();
   }finally{await other.close();}
 });
});

for (const mode of ["close on exit", "pin after stop", "no exit confirmation"] as const) {
  test(`22 · independent handoff waits for the process · ${mode}`, async ({ page }) => {
    await withChat(page, async ({ host, threadId, repoPath }) => {
      // Keep this process alive after receiving the stop request. Only the
      // release marker, not a delay in Playwright, determines when it exits.
      await writeFile(join(repoPath, "finish.sh"), [
        "#!/bin/sh",
        "trap 'echo stop >> received' HUP",
        "echo ready > started",
        "n=0",
        "while [ ! -f release ] && [ $n -lt 600 ]; do n=$((n+1)); sleep 0.05; done",
        "exit 19",
        "",
      ].join("\n"));
      const { session, command: kind } = await host.rpcCall<RpcResult<"thread.handoffToTerminal">>(
        "thread.handoffToTerminal", { threadId, expectedProvider: "api", expectedTurn: 0 },
      );
      expect(kind).toBe("shell");
      const status = async () => (await host.rpcCall<RpcResult<"pty.list">>("pty.list"))
        .sessions.find(p => p.id === session.id);
      const read = (name: string) => readFile(join(repoPath, name), "utf8").catch(() => "");
      try {
        await page.keyboard.press("Control+Backquote");
        await take(page).click();
        await command(page, "exec /bin/sh ./finish.sh");
        await expect.poll(() => read("started")).toBe("ready\n");
        await button(page, "Stop process").click();
        await button(page, "Confirm stop").click();
        await expect.poll(() => read("received")).toBe("stop\n");
        await expect(button(page, "Confirm stop")).toHaveCount(0);
        expect(await status()).toMatchObject({ status: "running", pid: session.pid });
        await expect(page.getByTestId("terminal-surface")).toBeVisible({ timeout: 2000 });
        await expect(background(page)).toHaveCount(0);
        await expect(page.getByText("Stopping…", { exact: true })).toBeVisible();
        await expect(button(page, "Stop process")).toHaveCount(0);
        if (mode === "pin after stop") await button(page, "Pin terminal log").click();
        if (mode === "no exit confirmation") {
          await expect(page.getByText("Exit not confirmed.", { exact: false })).toBeVisible({ timeout: 10_000 });
          await expect(button(page, "Stop process")).toBeEnabled();
          await expect(page.getByTestId("terminal-surface")).toBeVisible();
          expect(await read("received")).toBe("stop\n");
          expect(await status()).toMatchObject({ status: "running", pid: session.pid });
        }
      } finally {
        await writeFile(join(repoPath, "release"), "");
      }
      await expect.poll(status).toMatchObject({ status: "exited", exitCode: 19 });
      if (mode !== "close on exit") {
        await expect(page.locator(".term-tools")).toContainText("Exited");
        await button(page, "Close terminal log").click();
      }
      await expect(page.getByTestId("terminal-surface")).toHaveCount(0);
      await expect(background(page)).toHaveCount(0);
      expect(await read("received")).toBe("stop\n");
    });
  });
}

test("22 · a pinned shell retains exit logs, successful unpinned shells close automatically",async({page})=>{
 await withChat(page,async()=>{
   await page.keyboard.press("Control+Backquote");
   await button(page,"New Shell").click();
   await expect(own(page)).toBeVisible();
   await button(page,"Pin terminal log").click();
   await command(page,"echo pinned_log; exit");
   await expect(page.locator(".term-tools")).toContainText("Exited");
   await expect(page.locator(".xterm-rows")).toContainText("pinned_log");
   await expect(take(page)).toHaveCount(0);
   await button(page,"Close terminal log").click();
   await button(page,"New Shell").click();
   await command(page,"exit");
   await expect(page.locator(".xterm-helper-textarea")).toHaveCount(0);
 });
});


test("22 · a paired mobile observer sees live PTYs but virtual keys require explicit control of the focused pane", async ({page,browser})=>{
  await withChat(page,async({host})=>{
    const peer=await pairDevice(host,"Pocket");
    const other=await browser.newPage({viewport:{width:390,height:820},hasTouch:true,isMobile:true});
    const errors=attachBrowserErrorCollector(other);
    try {
      await seedLiveConnection(other,{localHttpUrl:host.runtime.localHttpUrl,authToken:peer.token,locale:"en"});
      await other.goto(new URL(page.url()).origin);
      await other.getByLabel("Mobile workspace tabs").getByRole("button",{name:"PTY Terminal"}).click();
      const keys=other.getByLabel("Android virtual terminal keys");
      const {worktrees:[wt]}=await host.rpcCall<{worktrees:{id:string}[]}>("worktree.list");
      for (const title of ["primary","secondary"]) {
        await host.rpcCall("pty.create",{title,worktreeId:wt.id,shell:"/bin/sh"});
        await expect(other.getByRole("button",{name:title,exact:true})).toBeVisible();
      }
      await button(other,"primary").tap();
      await button(other,"Split terminal vertically").tap();
      await expect(take(other)).toHaveCount(2);
      await expect(keys).toHaveCount(0);
      await take(other).last().tap();
      await expect(button(other,"secondary")).toHaveAttribute("aria-pressed","true");
      await expect(other.getByRole("group",{name:"secondary"})).toHaveAttribute("aria-current","true");
      await expect(keys).toBeVisible();
      await button(other, "primary").tap();
      await expect(keys).toHaveCount(0);
      await button(other, "secondary").tap();
      await expect(keys).toBeVisible();
      await expect(take(other)).toHaveCount(1);
      await keys.getByRole("button",{name:"Ctrl",exact:true}).tap();
      await expect(keys.getByRole("button",{name:"Ctrl",exact:true})).toHaveAttribute("aria-pressed","true");
      await other.getByTestId("terminal-surface").first().tap();
      await expect(keys).toHaveCount(0);
      await take(other).tap();
      await expect(keys).toBeVisible();
      await expect(keys.getByRole("button",{name:"Ctrl",exact:true})).toHaveAttribute("aria-pressed","false");
      await host.rpcCall("device.setAccess",{id:peer.id,access:"view"});
      await expect(keys).toHaveCount(0);
      await expect(take(other)).toHaveCount(0);
      await host.rpcCall("device.setAccess",{id:peer.id,access:"control"});
      await expect(take(other)).toHaveCount(2);
      await expect(keys).toHaveCount(0);
      errors.assertClean();
    } finally { await other.close(); }
  });
});

