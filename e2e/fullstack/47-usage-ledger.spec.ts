import { test, expect } from "@playwright/test";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { readFile } from "node:fs/promises";
import { withChat } from "../fixtures/chat";

test("47 · the complete ledger is searchable and exportable across pages, quota and shortcuts stay accurate",async({page})=>{
 await withChat(page,async({host,api,threadId})=>{
   api.enqueue({kind:"json",body:{choices:[{message:{role:"assistant",content:"Measured."},finish_reason:"stop"}]},headers:{
     "x-ratelimit-remaining-requests":"71","x-ratelimit-limit-requests":"100","x-ratelimit-reset-requests":"5m",
   }});
   const box=page.locator(".prompt-box [role=textbox]");
   await box.fill("Check budget");
   await box.press("Enter");
   await expect(page.getByTestId("quota-meter")).toHaveText("71%");
   const db=new DatabaseSync(join(host.dataDir,"proverd.db"),{open:true});
   try{
     db.exec("PRAGMA busy_timeout=5000");
     const push=db.prepare("INSERT INTO usage_ledger(id,thread_id,provider,model,created_at,input_tokens,estimated_cost_usd) VALUES(?,?,'seed',?,?,10,0.01)");
     db.exec("BEGIN");
     const daysAgo=(n:number)=>new Date(Date.now()-n*86400000).toISOString().slice(0,10);
     for(let i=0;i<531;i++)push.run("sample"+String(i).padStart(3,"0"),threadId,i===0?"Rare%_model":"Common",daysAgo(1)+"T01:00:00.000000000Z");
     push.run("outside",threadId,"Too old",daysAgo(7)+"T23:59:59.999999999Z");
     db.exec("COMMIT");
     const entries=(args:object)=>host.rpcCall<{entries:{model:string}[],total:number,throughRow:string}>("usage.entries",{range:"7d",provider:"seed",...args});
     const batch=await entries({limit:5});
     expect(batch.total).toEqual(531);
     push.run("later",threadId,"New arrival",daysAgo(0)+"T00:00:00.123000000Z");
     expect((await entries({range:"today"})).total).toBe(1);
     expect((await entries({throughRow:batch.throughRow})).total).toBe(531);
     expect((await entries({})).total).toBe(532);
     expect((await entries({query:"%_"})).entries).toMatchObject([{model:"Rare%_model"}]);
     await expect(entries({query:"z".repeat(161)})).rejects.toThrow();
     const result=await host.rpcCall<{series:{bucket:string}[],totals:{requestCount:number}}>("usage.analytics",{range:"7d",provider:"seed",bucket:"quarter"});
     expect(result.totals.requestCount).toBe(532);
     expect(result.series[0].bucket).toMatch(/^\d{4}-Q[1234]$/);
   }finally{db.close();}
   await box.fill("/cost");
   await box.press("Enter");
   const ledger=page.getByTestId("usage-ledger-table");
   await ledger.getByRole("button",{name:"Request details"}).click();
   const metric=page.getByRole("group",{name:"Chart metric"});
   await expect(ledger).toContainText("Common");
   await page.keyboard.press("Control+Shift+4");
   await expect(page.getByRole("button",{name:"Quarter",exact:true})).toHaveAttribute("aria-pressed","true");
   await page.keyboard.press("c");
   await expect(metric.getByText("Cost",{exact:true})).toHaveAttribute("aria-pressed","true");
   await page.keyboard.press("l");
   const quota=page.getByTestId("usage-quota-card");
   await expect(quota).toBeFocused();
   await expect(quota).toContainText("71%");
   if(process.env.PRISM_EVIDENCE)await page.screenshot({path:join(process.env.PRISM_EVIDENCE,"quota.png")});
   const search=ledger.getByRole("searchbox");
   await search.fill("rare%_");
   await expect(ledger).toContainText("Rare%_model");
   await search.press("t");
   await expect(metric.getByText("Cost",{exact:true})).toHaveAttribute("aria-pressed","true");
   await search.fill("seed");
   await expect(ledger).toContainText("Common");
   await ledger.getByRole("button",{name:"Export",exact:true}).click();
   const download=page.waitForEvent("download");
   await page.getByRole("button",{name:"CSV",exact:true}).click();
   const csv=await readFile(await (await download).path(),"utf8");
   expect(csv.trim().split("\n")).toHaveLength(533);
   expect(csv).toContain("Rare%_model");
   expect(csv).not.toContain("Interaction tests");
   expect(csv).not.toContain("Too old");
   const refresh=page.getByRole("button",{name:"Refresh usage analytics"});
   const isolated=new DatabaseSync(join(host.dataDir,"proverd.db"));
   try{
     isolated.exec("PRAGMA busy_timeout=5000");
     const check=()=>host.rpcCall<{cooldownsAvailable:boolean}>("rateLimit.status",{});
     isolated.exec("ALTER TABLE env_cooldowns RENAME TO test_unavailable");
     try{
       expect((await check()).cooldownsAvailable).toBe(false);
       await refresh.click();
       await expect(quota).toContainText("status unavailable");
       await expect(quota).not.toContainText("71%");
       await expect(quota).not.toContainText("No local cooldown");
     }finally{isolated.exec("ALTER TABLE test_unavailable RENAME TO env_cooldowns");}
     const targetKey="cli:e2e";
     const updatedAt=new Date().toISOString();
     const until=new Date(Date.now()+120_000).toISOString();
     isolated.prepare("INSERT INTO env_cooldowns(target_key,target_kind,provider,cooldown_until,updated_at) VALUES(?, 'cli_instance', 'codex', ?, ?)").run(targetKey,until,updatedAt);
     expect((await check()).cooldownsAvailable).toBe(true);
     const clear=()=>host.rpcCall<{cleared:boolean}>("rateLimit.clearCooldown",{targetKey,expectedUpdatedAt:"old"});
     expect((await clear()).cleared).toBe(false);
     await refresh.click();
     await expect(quota).toContainText("Local cooldown");
     await expect(quota).toContainText("71%");
     await quota.getByRole("button",{name:"Clear cooldown"}).click();
     await expect(quota).toContainText("No local cooldown");
     expect(isolated.prepare("SELECT 1 FROM env_cooldowns WHERE target_key=?").get(targetKey)).toBeUndefined();
   }finally{isolated.close();}
 });
});

test("47 · period drill-down, partial prices and draft-safe navigation share one settings page",async({page})=>{
  await withChat(page,async({host,threadId})=>{
    const db=new DatabaseSync(join(host.dataDir,"proverd.db"));
    try {
      db.exec("PRAGMA busy_timeout=5000");
      const insert=db.prepare("INSERT INTO usage_ledger(id,thread_id,provider,model,created_at,input_tokens,estimated_cost_usd) VALUES(?,?,'sample',?,?,10,?)");
      const day=(n:number)=>new Date(Date.now()-n*86_400_000).toISOString().slice(0,10)+"T12:00:00Z";
      insert.run("unknown","gone","subscribed",day(1),0);
      insert.run("charged",threadId,"paid",day(0),0.75);
      insert.run("older",threadId,"not-in-period",day(32),3);
    } finally {db.close();}
    const box=page.locator(".prompt-box [role=textbox]");
    await box.fill("Keep this draft");
    await page.locator(".side-footer-settings").click();
    const settings=page.locator(".settings-center");
    const search=settings.getByPlaceholder("Search settings");
    await search.fill("cost");await search.press("Enter");
    const usage=page.getByTestId("usage-workspace");
    await expect(usage.getByTestId("usage-kpi-cost")).toContainText("$0.75");
    await expect(usage.getByTestId("usage-kpi-cost")).toContainText("Partial");
    await expect(usage.getByTestId("usage-kpi-requests").locator("b")).toHaveText("2");
    await usage.getByRole("button",{name:"30d",exact:true}).click();
    await usage.locator(".usage-chart button").first().click();
    const ledger=usage.getByTestId("usage-ledger-table");
    await expect(ledger).toContainText("subscribed");
    await expect(ledger).not.toContainText("paid");
    await expect(ledger).toContainText("Unpriced");
    await usage.getByRole("button",{name:"Budget settings"}).click();
    await page.getByTestId("open-total-usage-btn").click();
    await expect(usage.getByRole("button",{name:"30d",exact:true})).toHaveAttribute("aria-pressed","true");
    await expect(ledger).toContainText("subscribed");
    await expect(ledger).not.toContainText("paid");
    await ledger.locator("summary").first().click();
    await ledger.getByRole("button",{name:"Open session"}).click();
    await expect(page.getByText(/archived, removed or unavailable/)).toBeVisible();
    await expect(settings).toBeVisible();
    await ledger.getByRole("button",{name:"Clear filters"}).click();
    await expect(ledger).toContainText("paid");
    await ledger.locator("summary").filter({hasText:"paid"}).click();
    await ledger.getByRole("button",{name:"Interaction tests"}).click();
    await expect(settings).toHaveCount(0);
    await expect(box).toHaveText("Keep this draft");
  });
});
