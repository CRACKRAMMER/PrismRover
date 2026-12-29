import { test, expect } from "@playwright/test";
import { resolve } from "node:path";
import { withChat } from "../fixtures/chat";

test("18 · only bound MCP panels can request scoped actions and attach explicit context",async ({page}) => {
  await withChat(page, async ({host,threadId,api,create}) => {
    await expect(host.rpcCall("mcpApp.updateModelContext", {
      threadId,itemId:"unbound",text:"INJECTED",turnSeq:100,
    })).rejects.toThrow();
    const server = {id:"panels", name:"Fixture panels",transport:"stdio",command:process.execPath,
      args:[resolve("e2e/fixtures/panelMcp.mjs")], enabled:true};
    await host.rpcCall("mcp.registryUpsert", {server});
    const invoke = (toolName:string) => host.rpcCall("hub.agentTool", {threadId,tool:"rover_mcp_call",
      arguments:{serverId:"panels", toolName,arguments:{}}});
    await expect(invoke("choose")).rejects.toThrow();
    await invoke("report");
    const evs = await host.rpcCall<{events:{kind:string;payload:{itemId:string}}[]}>("thread.events",{threadId});
    const itemId = evs.events.find(e => e.kind === "mcp_app")?.payload.itemId;
    expect(itemId).toBeTruthy();
    const bound = {threadId,itemId};
    await expect(host.rpcCall("mcpApp.readResource",{...bound,uri:"ui://fixture/other"})).rejects.toThrow();
    await expect(host.rpcCall("mcpApp.readResource",{...bound,threadId:await create("Unrelated")})).rejects.toThrow();
    await expect(host.rpcCall("mcpApp.callTool",{...bound,name:"different",userApproved:true})).rejects.toThrow();
    await expect(host.rpcCall("mcpApp.callTool",{...bound,name:"choose",arguments:{region:21}})).rejects.toThrow();
    await expect(host.rpcCall("mcpApp.updateModelContext",{...bound,text:"FORGED",server:"other"})).rejects.toThrow();
    await page.getByRole("button",{name:"Open MCP panel"}).click();
    const iframe = page.locator("iframe[title*='MCP App']");
    await expect(iframe).toHaveAttribute("sandbox","allow-scripts");
    await iframe.contentFrame().getByRole("button",{name:"Set scope"}).click();
    await expect(page.getByRole("button",{name:"Attach selection"})).toBeVisible();
    api.enqueue({kind:"sse_text",chunks:["WITHOUT_PANEL"]});
    await host.rpcCall("thread.prompt",{threadId,text:"Unrelated"});
    await expect(page.locator(".thread-events")).toContainText("WITHOUT_PANEL");
    expect(JSON.stringify(api.requests[0].body)).not.toMatch(/INJECTED|REVIEW_THIS_SCOPE|FORGED/);
    await iframe.contentFrame().getByRole("button",{name:"Apply"}).click();
    const pending = async () => (await host.rpcCall<{permissions:{id:string;single:boolean}[]}>("permission.list",{threadId})).permissions;
    await expect.poll(async () => (await pending()).length).toBe(1);
    const [perm] = await pending();
    expect(perm.single).toBeTruthy();
    await expect(host.rpcCall("permission.resolve",{permissionId:perm.id,decision:"allow_always"})).rejects.toThrow();
    await host.rpcCall("permission.resolve",{permissionId:perm.id,decision:"allow_once"});
    await expect(iframe.contentFrame().getByText("Applied")).toBeVisible();
    await page.getByRole("button",{name:"Attach selection"}).click();
    const composer = page.locator(".compose-wrap [contenteditable=true]").first();
    await expect(composer.locator("[data-rover-ref=mcp]")).toContainText("panels");
    api.enqueue({kind:"sse_text",chunks:["WITH_PANEL"]});
    await composer.press("Enter");
    await expect(page.locator(".thread-events")).toContainText("WITH_PANEL");
    expect(JSON.stringify(api.requests[1].body)).toContain("REVIEW_THIS_SCOPE");
    await host.rpcCall("mcp.registryUpsert",{server:{...server,enabled:false}});
    await expect(host.rpcCall("mcpApp.readResource",bound)).rejects.toThrow();
    await expect(host.rpcCall("mcpApp.updateModelContext",{...bound,text:"REVOKED"})).rejects.toThrow();
  });
});

test("18 · agent proposals stay in their project and cannot enable a host process", async ({page}) => {
  await withChat(page, async ({host, threadId}) => {
    const hub = (tool: string, args: object) => host.rpcCall("hub.agentTool", {threadId, tool, arguments: args});
    const proposed = {id:"future", transport:"stdio", command:process.execPath, args:[resolve("e2e/fixtures/panelMcp.mjs")]};
    await expect(hub("rover_mcp_install",{...proposed,scope:"global"})).rejects.toThrow();
    await expect(hub("rover_mcp_install",{...proposed,env:{HOME:"invalid"}})).rejects.toThrow();
    await expect(hub("rover_mcp_install",{...proposed,enabled:true})).resolves.toMatchObject({
      output:{requiresHostReview:true,server:{enabled:false,scope:"repo"}},
    });
    await expect(hub("rover_mcp_tools",{})).resolves.toMatchObject({output:{tools:[]}});
    await expect(hub("rover_mcp_install",proposed)).rejects.toThrow();
    await expect(hub("rover_skill_install",{scope:"global",sourceKind:"inline",id:"oops",content:"unsafe"})).rejects.toThrow();
    await expect(host.rpcCall("agent.listCommands",{worktreeId:"missing",threadId,provider:"api"})).rejects.toThrow();
  });
});
