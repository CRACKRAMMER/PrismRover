import { test, expect, type Page } from "@playwright/test";
import { withChat } from "../fixtures/chat";

async function intercept(page: Page, mode: "before" | "after" | "lost") {
  const prompts: string[] = [];
  const held: (() => void)[] = [];
  const cancelled: string[] = [];
  await page.routeWebSocket(/^ws:\/\/127\.0\.0\.1:/, (client) => {
    const server = client.connectToServer();
    const requests = new Map<number, string>();
    client.onMessage((raw) => {
      const req = JSON.parse(raw.toString());
      if (req.method === "thread.prompt") {
        prompts.push(req.params.requestId);
        if (prompts.length === 1) {
          if (mode !== "after") {
            held.push(() => server.send(raw));
            return;
          }
          requests.set(req.id, "accepted");
        }
      }
      if (req.method === "thread.withdrawPrompt") {
        cancelled.push(req.params.requestId);
        if (mode === "lost") requests.set(req.id, "drop");
      }
      server.send(raw);
    });
    server.onMessage((raw) => {
      const res = JSON.parse(raw.toString());
      const key = requests.get(res.id);
      requests.delete(res.id);
      if (key === "accepted") held.push(() => client.send(raw));
      else if (key === "drop")
        client.send(
          JSON.stringify({
            jsonrpc: "2.0",
            id: res.id,
            error: { code: -32603, message: "No confirmation" },
          }),
        );
      else client.send(raw);
    });
  });
  return { prompts, cancelled, held };
}
const mobile = { width: 390, height: 740 };
const input = (p: Page) => p.locator(".prompt-box [role=textbox]").first();
const notice = (p: Page) => p.getByTestId("submission-notice");
const withdraw = (p: Page) =>
  notice(p).getByRole("button", { name: "Withdraw" });

test("84 · a phone withdrawal that wins before admission protects new text and the original can be sent again", async ({
  page,
}) => {
  const { prompts, cancelled, held } = await intercept(page, "before");
  await withChat(page, async ({ api, threadId, host }) => {
    await page.setViewportSize(mobile);
    const box = input(page);
    await box.fill("defer this prompt");
    await box.press("Enter");
    await expect.poll(() => held.length).toBe(1);
    await expect(withdraw(page)).toBeEnabled();
    await box.fill("another draft");
    await withdraw(page).click();
    await expect(page.getByText(/Withdrawal confirmed/).first()).toBeVisible();
    expect(cancelled).toEqual(prompts);
    held.shift()!();
    await expect(box).toContainText("another draft");
    const shelf = page.getByRole("button", { name: "Open prompt stash" });
    await expect(shelf.first()).toBeEnabled();
    await shelf.first().click();
    await page.getByRole("button", { name: /defer this prompt/ }).click();
    await expect(box).toContainText("defer this prompt");
    const { thread } = await host.rpcCall<{ thread: { turnCount: number } }>(
      "thread.get",
      { threadId },
    );
    expect(thread.turnCount ?? 0).toBe(0);
    expect(api.requests).toHaveLength(0);
    await box.press("Enter");
    await expect.poll(() => api.requests.length).toBe(1);
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).not.toBe(prompts[0]);
  });
});

test("84 · a delayed send acknowledgement reports an admitted turn and offers to stop that exact turn", async ({
  page,
}) => {
  const { held, prompts, cancelled } = await intercept(page, "after");
  await withChat(page, async ({ api, host, threadId }) => {
    let release!: () => void;
    api.enqueue({
      kind: "sse_text",
      chunks: ["In flight"],
      waitBeforeFinish: new Promise<void>((r) => {
        release = r;
      }),
    });
    try {
      await page.setViewportSize(mobile);
      await input(page).fill("Already on host");
      await input(page).press("Enter");
      await expect.poll(() => held.length).toBe(1);
      await expect.poll(() => api.requests.length).toBe(1);
      await withdraw(page).click();
      await expect(notice(page)).toContainText("Already accepted");
      expect(cancelled).toEqual(prompts);
      await notice(page)
        .getByRole("button", { name: "Stop this turn" })
        .click();
      await expect
        .poll(
          async () =>
            (
              await host.rpcCall<{ thread: { status: string } }>("thread.get", {
                threadId,
              })
            ).thread.status,
        )
        .not.toBe("working");
      held.shift()!();
      await expect(notice(page)).toHaveCount(0);
      await expect(input(page)).toHaveText("");
      expect(api.requests).toHaveLength(1);
    } finally {
      release();
    }
  });
});

test("84 · losing the withdrawal acknowledgement stays unconfirmed until the receipt is reconciled", async ({
  page,
}) => {
  const { held, prompts } = await intercept(page, "lost");
  await withChat(page, async ({ api }) => {
    await page.setViewportSize(mobile);
    await input(page).fill("kept on this phone");
    await input(page).press("Enter");
    await expect.poll(() => held.length).toBe(1);
    await withdraw(page).click();
    await expect(notice(page)).toContainText("Delivery unconfirmed");
    held.shift()!();
    await expect(input(page)).toContainText("kept on this phone");
    await expect(notice(page)).toHaveCount(0);
    await expect(page.getByText(/Withdrawal confirmed/).first()).toBeVisible();
    expect(prompts).toHaveLength(1);
    expect(api.requests).toHaveLength(0);
  });
});

test("84 · old mobile drafts with no bound recipient can only be inspected or dismissed locally",async({page})=>{
 await withChat(page,async({host,threadId,api})=>{
   const {thread}=await host.rpcCall<{thread:{worktreeId:string}}>("thread.get",{threadId});
   const {id:nodeId}=await host.rpcCall<{id:string}>("node.info");
   const entry={id:"oq_01111111111111111111111111111111",nodeId,worktreeId:thread.worktreeId,
     threadId,mode:"execute",kind:"prompt",text:"orphaned offline draft",createdAt:new Date().toISOString()};
   await page.evaluate(row=>localStorage.setItem("prismrover.offlineQueue.v1",JSON.stringify([row])),entry);
   await page.setViewportSize(mobile);
   await page.reload();
   const panel=page.getByRole("region",{name:"Offline queue"});
   await panel.getByRole("button",{name:/Offline items/}).click();
   await expect(panel).toContainText(entry.text);
   await expect(panel).toContainText("Verify in the original conversation");
   await expect(panel.getByRole("button",{name:/^(Flush|Send|Withdraw|Retry)$/})).toHaveCount(0);
   await panel.getByRole("button",{name:"Open chat"}).click();
   await expect(input(page)).toBeVisible();
   await panel.getByRole("button",{name:"Dismiss local copy"}).click();
   await expect(panel).toHaveCount(0);
   expect(api.requests).toHaveLength(0);
 });
});
