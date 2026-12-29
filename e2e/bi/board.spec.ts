import { test, expect, type Page } from "@playwright/test";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pairDevice } from "../fixtures/proverd";
import { seedLiveConnection, attachBrowserErrorCollector, prepareFakeAcpBinary } from "../fixtures/webServer";
import { withChat as withStandardChat } from "../fixtures/chat";
const withChat=(page:Page,run:Parameters<typeof withStandardChat>[1])=>
  withStandardChat(page,run,{roleId:"bi.analyst"});

const path = "sales.bihx";
const widgets = [
  {
    id: "revenue",
    title: "Regional sales",
    type: "bar",
    label: "Region",
    value: "Sales",
    data: {
      columns: ["Region", "Sales"],
      rows: [
        ["North", 122],
        ["South", 82],
      ],
    },
  },
  {
    id: "clients",
    title: "Customers",
    type: "bar",
    data: {
      columns: ["City", "Customers"],
      rows: [
        ["London", 32],
        ["Paris", 16],
      ],
    },
  },
];
async function setup(page: Page, dir: string, compose = false) {
  await writeFile(join(dir, ".bi-contract-fixture"), "");
  await writeFile(
    join(dir, path),
    JSON.stringify(
      compose
        ? compositionFile(false, false)
        : {
            path,
            title: "Sales overview",
            documentId: "sales-board",
            revision: "v1",
            dirty: false,
            filters: [
              { id: "region", label: "Region", options: ["North", "South"] },
            ],
            widgets,
          },
    ),
  );
  await page.reload();
  const board = await reopenBoard(page, compose);
  await expect(board).toContainText(compose ? "Online" : "North");
  return board;
}

async function reopenBoard(page: Page, compose = false) {
  await page
    .locator(".session-row")
    .getByText("Interaction tests", { exact: true })
    .click();
  if (!(await page.locator(".file-list").isVisible()))
    await page
      .locator(".tool-links button")
      .filter({ hasText: /^Files$/ })
      .first()
      .click();
  await page.locator(".file-list").getByText(path, { exact: true }).click();
  const board = page.getByRole("region", { name: "BI Harness" });
  await expect(
    board.getByRole("heading", { name: "Sales overview" }),
  ).toBeVisible();
  if (compose) await expect(board).toContainText("Online");
  else await expect(board.getByRole("button", { name: "Regional sales", exact: true })).toBeVisible();
  return board;
}
async function approve(page: Page, content: string, always = false) {
  const card = page.locator(".decision-body");
  const preview = card.getByLabel("Local approval preview");
  await expect(preview).toContainText(content);
  await card
    .getByRole("button", {
      name: always ? "Allow in this chat" : "Allow Once",
      exact: true,
    })
    .click();
  await expect(preview.filter({ hasText: content })).toHaveCount(0);
}
async function shot(page: Page, name: string) {
  if (process.env.PRISM_EVIDENCE)
    await page.screenshot({
      path: join(process.env.PRISM_EVIDENCE, name + ".png"),
    });
}

test("chart inline at caret, scope, local preview, consented fields and rejection", async ({
  page,
}) => {
  await withChat(page, async ({ repoPath, api, host, threadId }) => {
    const board = await setup(page, repoPath);
    const editor = page.locator(".compose-wrap [contenteditable=true]").first();
    const {
      worktrees: [wt],
    } = await host.rpcCall<{ worktrees: { id: string }[] }>("worktree.list");
    const attempt = { threadId, worktreeId: wt.id, attempt: "previous-turn" };
    await expect(
      host.rpcCall("extension.agent", {
        ...attempt,
        tool: "bi__selected",
        args: {},
      }),
    ).rejects.toThrow();
    await expect(
      host.rpcCall("extension.call", {
        threadId,
        worktreeId: wt.id,
        tool: "bi.selected",
        args: {},
      }),
    ).rejects.toThrow();
    await expect(
      host.rpcCall("extension.call", {
        threadId,
        worktreeId: wt.id,
        tool: "bi.studio",
        args: {
          request: { ...attempt, path, method: "POST", route: "export" },
        },
      }),
    ).rejects.toThrow();
    const serviceCalls = async () => readFile(join(repoPath, ".calls"), "utf8");
    expect(await serviceCalls()).not.toContain("selected");
    await editor.click();
    await page.keyboard.insertText("Compare  before launch");
    await page.keyboard.press("Home");
    for (let i = 0; i < 8; i++) await page.keyboard.press("ArrowRight");
    await expect
      .poll(() =>
        editor.evaluate((el) => {
          const s = getSelection();
          const range = document.createRange();
          range.selectNodeContents(el);
          if (!s?.rangeCount || !el.contains(s.focusNode)) return "";
          range.setEnd(s.focusNode!, s.focusOffset);
          return range.toString();
        }),
      )
      .toBe("Compare ");
    const reference = board.getByRole("button", { name: "Reference chart" });
    await reference.click();
    await expect(editor.locator('[data-rover-ref="extension"]')).toHaveText(
      /Regional sales/,
    );
    await expect(editor).toHaveText(/Compare.*Regional sales.*before launch/);
    await shot(page, "bi-selection");
    api.enqueue(
      { kind: "sse_tool_call", name: "bi__selected", args: {} },
      { kind: "sse_text", chunks: ["ASKED_AND_APPROVED"] },
    );
    await editor.press("Enter");
    const preview = page.getByLabel("Local approval preview");
    await expect(preview).toContainText("widgetId");
    await expect(preview).toContainText("revenue");
    expect(await serviceCalls()).not.toContain("selected");
    expect(JSON.stringify(api.requests[0].body)).not.toMatch(
      /"North"|sales-board/,
    );
    await approve(page, "widgetId", true);
    await expect(preview).toContainText("North");
    await expect(preview).not.toContainText("discard-me");
    const { permissions } = await host.rpcCall<{
      permissions: { id: string; single: boolean }[];
    }>("permission.list", { threadId, status: "pending" });
    expect(JSON.stringify(permissions)).not.toContain("North");
    expect(permissions[0].single).toBe(true);
    await expect(
      host.rpcCall("permission.resolve", {
        permissionId: permissions[0].id,
        decision: "allow_always",
      }),
    ).rejects.toThrow();
    await shot(page, "bi-data-preview");
    await approve(page, "North");
    await expect(page.locator(".thread-events")).toContainText(
      "ASKED_AND_APPROVED",
    );
    expect(JSON.stringify(api.requests[1].body)).toContain("North");
    expect(JSON.stringify(api.requests[1].body)).not.toMatch(
      /discard-me|local-test-only|London/,
    );
    const tag = page.locator('.sent-rich [data-rover-ref="extension"]').first();
    await tag.click();
    const frozen = page.getByLabel("Chart reference");
    await frozen
      .getByRole("button", { name: "View referenced revision" })
      .click();
    await expect(frozen).toContainText("Read-only reference · v1");
    await expect(frozen.getByRole("textbox")).toHaveCount(0);
    await expect(frozen).toContainText("North");
    await expect(frozen).not.toContainText("London");
    await tag.click();
    const access = { threadId, worktreeId: wt.id, tool: "bi.selected" };
    const check = async () =>
      (
        await host.rpcCall<{ tool: string; mode: string }[]>(
          "extension.access",
          access,
        )
      ).find((t) => t.tool === "bi.selected")?.mode;
    expect(await check()).toBe("remembered");
    await host.rpcCall("extension.access", { ...access, action: "revoke" });
    expect(await check()).toBe("ask");
    const events = await host.rpcCall("thread.events", { threadId });
    expect(JSON.stringify(events)).not.toMatch(
      /discard-me|local-test-only|North/,
    );
    await editor.fill("Again ");
    await reference.click();
    api.enqueue(
      { kind: "sse_tool_call", name: "bi__selected", args: {} },
      { kind: "sse_text", chunks: ["DECLINED_TOOL"] },
    );
    await editor.press("Enter");
    await expect(preview).toContainText("widgetId");
    await page
      .locator(".decision-body")
      .getByRole("button", { name: "Deny", exact: true })
      .click();
    await page.locator(".decision-negative").click();
    await expect(page.locator(".thread-events")).toContainText("DECLINED_TOOL");
    expect((await serviceCalls()).match(/"selected"/g)).toHaveLength(1);
    const latest = JSON.parse(await readFile(join(repoPath, path), "utf8"));
    latest.revision = "v3";
    latest.widgets[0].data.rows = [["private-newer-value", 550]];
    await writeFile(join(repoPath, path), JSON.stringify(latest));
    await tag.click();
    await frozen
      .getByRole("button", { name: "View referenced revision" })
      .click();
    await expect(frozen).toContainText("This revision changed");
    await expect(frozen).not.toContainText("private-newer-value");
    await frozen.getByRole("button", { name: "Open current board" }).click();
    await expect(board).toContainText("Rev v3");
    await expect(board).toContainText("private-newer-value");
    const title = board.getByLabel("Chart title");
    await title.fill("Unpublished title");
    latest.revision = "v4";
    latest.widgets[0].title = "Updated by another author";
    await writeFile(join(repoPath, path), JSON.stringify(latest));
    if (!(await frozen.isVisible())) {
      await tag.click();
      await frozen.getByRole("button", {name:"View referenced revision"}).click();
    }
    await frozen.getByRole("button", {name:"Open current board"}).click();
    await expect(board).toContainText("Rev v4");
    await expect(board.getByRole("alert")).toContainText("Unpublished title");
    await expect(board.getByRole("alert")).toContainText("Updated by another author");
    const apply = board.getByRole("button",{name:"Apply to draft"});
    await expect(apply).toBeDisabled();
    await board.getByRole("button",{name:"Use this revision for my draft"}).click();
    await expect(title).toHaveValue("Unpublished title");
    await expect(apply).toBeEnabled();
    expect(await readFile(join(repoPath,path),"utf8")).not.toContain("Unpublished title");
  });
});

test("revision mismatch keeps edited draft and never clobbers the original", async ({
  page,
}) => {
  await withChat(page, async ({ repoPath }) => {
    const board = await setup(page, repoPath);
    const title = board.getByLabel("Chart title");
    await title.fill("Regional totals");
    await board.getByRole("button", { name: "Apply to draft" }).click();
    await approve(page, "Regional totals");
    await expect(
      board.getByRole("heading", { name: "Regional totals" }),
    ).toBeVisible();
    await writeFile(join(repoPath, ".changed"), "");
    await board.getByRole("button", { name: "Save board" }).click();
    await approve(page, "bi.save");
    await expect(board.getByRole("alert")).toContainText("draft was kept");
    await expect(
      board.getByRole("button", { name: "Save board" }),
    ).toBeDisabled();
    await expect(title).toHaveValue("Regional totals");
    await shot(page, "bi-conflict");
    await board.getByRole("button", { name: "Save as" }).click();
    await board.getByLabel("Copy path").fill("../unsafe.bihx");
    await expect(
      board.getByRole("button", { name: "Save copy" }),
    ).toBeDisabled();
    await board.getByLabel("Copy path").fill("copy.bihx");
    await board.getByRole("button", { name: "Save copy" }).click();
    await approve(page, "copy.bihx");
    await expect
      .poll(async () =>
        readFile(join(repoPath, "copy.bihx"), "utf8").catch(() => ""),
      )
      .toContain("Regional totals");
    expect(await readFile(join(repoPath, path), "utf8")).toContain(
      "Regional sales",
    );
    expect(await readFile(join(repoPath, path), "utf8")).not.toContain(
      "Regional totals",
    );
  });
});

test("external ACP loads the host-provided prover MCP with turn-bound BI tools", async ({
  page,
}) => {
  await withChat(page, async ({ host, create, repoPath, api, profileId }) => {
    const board = await setup(page, repoPath);
    const binary = await prepareFakeAcpBinary(host.home);
    await host.rpcCall("agent.setCliOverride", {
      providerId: "opencode",
      path: binary,
    });
    const threadId = await create("External analyst", {
      roleId:"bi.analyst",
      provider: "opencode",
      profileId: undefined,
      policy: "auto",
    });
    await expect(page.locator(".workspace-split[data-side=projects]")).toHaveAttribute("data-temporary","true");
    await page.locator(".expand-projects:visible").first().click();
    await page.locator(".rover-drawer .session-row").getByText("External analyst",{exact:true}).click();
    await expect(page.locator(".rover-drawer")).toHaveCount(0);
    if (!(await board.isVisible())) {
      await page
        .locator(".tool-links button")
        .filter({ hasText: /^Files$/ })
        .first()
        .click();
      await page.locator(".file-list").getByText(path, { exact: true }).click();
    }
    await expect(board).toContainText("Regional sales");
    const editor = page.locator(".compose-wrap [contenteditable=true]").first();
    await editor.fill("[ACP_BI_CHART] ");
    await board.getByRole("button", { name: "Reference chart" }).click();
    await editor.press("Enter");
    await approve(page, "widgetId", true);
    await approve(page, "North");
    await expect(page.locator(".thread-events")).toContainText(
      "ACP_CONFIRMED_CHART",
    );
    expect(api.requests).toHaveLength(0);
    expect(
      (await readFile(join(repoPath, ".calls"), "utf8")).match(/"selected"/g),
    ).toHaveLength(1);
    const {worktrees:[wt]} = await host.rpcCall<{worktrees:{id:string;repoId:string}[]}>("worktree.list");
    const scope = { threadId, worktreeId: wt.id };
    const grants = () => host.rpcCall<{tool:string;mode:string}[]>("extension.access",scope);
    expect(await grants()).toEqual(expect.arrayContaining([
      expect.objectContaining({tool:"bi.selected",mode:"remembered"}),
      expect.objectContaining({tool:"bi.patch",mode:"ask"}),
    ]));
    const patch = {tool:"bi.patch",args:{title:"Not approved"}};
    // UI audience, turn-bound MCP, delegated role and automation are separate capabilities.
    await expect(host.rpcCall("extension.call",{...scope,...patch})).rejects.toThrow();
    await expect(host.rpcCall("extension.access",{...scope,action:"grant",tool:patch.tool})).rejects.toThrow();
    await editor.fill("[ACP_BI_PATCH] ");
    await board.getByRole("button", { name: "Reference chart" }).click();
    await editor.press("Enter");
    const preview=page.getByLabel("Local approval preview");
    await expect(preview).toContainText("bi.patch");
    await expect(preview).toContainText("Not approved");
    await expect(page.locator(".decision-body").getByRole("button",{name:"Allow in this chat"})).toHaveCount(0);
    await page.locator(".decision-body").getByRole("button",{name:"Deny",exact:true}).click();
    await page.getByRole("button",{name:"Confirm Deny",exact:true}).click();
    await expect(page.locator(".thread-events")).toContainText("ACP_EDIT_DENIED");

    api.enqueue(
      {kind:"sse_tool_call", name:"bi__patch",args:patch.args},
      {kind:"sse_text",chunks:["DECLINED_OUT_OF_SCOPE_EDIT"]},
    );
    const {delegation}=await host.rpcCall<{delegation:{threadId:string}}>("agent.invoke",{
      parentThreadId:threadId,provider:"api",profileId,role:"Reader",mode:"delegate",
      worktreeId:wt.id,prompt:"Check the dashboard",
    });
    await expect.poll(async()=>{
      const {thread}=await host.rpcCall<{thread:{status:string}}>("thread.get",{threadId:delegation.threadId});
      return thread.status;
    }).not.toMatch(/working|blocked/);
    expect(api.requests.length).toBeGreaterThan(0);
    expect(JSON.stringify(api.requests[0].body.tools)).not.toContain("bi__patch");
    await expect(host.rpcCall("workflow.upsert",{
      name:"Unapproved edit",repoId:wt.repoId,steps:[{id:"edit", title:"edit",kind:"plugin_tool",
        flow:{needs:[],action:{type:"biPatch",...patch}}}],
    })).rejects.toThrow();
    const history=await readFile(join(repoPath,".calls"),"utf8");
    expect(history.match(/"selected"/g)).toHaveLength(1);
    expect(history).not.toContain('"patch"');
    expect(JSON.parse(await readFile(join(repoPath,path),"utf8")).title).toBe("Sales overview");
  });
});

test("SQL pages are private to each document revision, cancelled reads never drain stale results", async ({
  page,
}) => {
  await withChat(page, async ({ repoPath, api }) => {
    await writeFile(
      join(repoPath, "other.bihx"),
      JSON.stringify({
        path: "other.bihx",
        title: "Sales overview",
        documentId: "other",
        revision: "v1",
        dirty: false,
        widgets,
      }),
    );
    const board = await setup(page, repoPath);
    const draft = board.getByRole("textbox", {name:"SQL draft", exact:true});
    const toggle = board.getByRole("button", { name: /SQL queries/ });
    const run = board.getByRole("button", { name: "Run query" });
    const result = board.getByLabel("Query result");
    const files = page
      .locator(".tool-links button")
      .filter({ hasText: /^Files$/ })
      .first();
    const open = async (name: string) => {
      if (!(await page.locator(".file-list").isVisible())) await files.click();
      await page.locator(".file-list").getByText(name, { exact: true }).click();
      await expect(board).toContainText("North");
      await toggle.click();
    };
    await toggle.click();
    await draft.fill("WITH s AS (SELECT 1) DELETE FROM sales");
    await expect(run).toBeDisabled();
    await draft.fill("SELECT 1; DROP TABLE sales");
    await expect(run).toBeDisabled();
    await draft.fill("SELECT 1");
    await draft.press("Control+Enter");
    await expect(result).toContainText("private-result");
    await shot(page, "bi-sql");
    await board.getByRole("button", { name: "Add query" }).click();
    await expect(result).toHaveCount(0);
    await draft.fill("SELECT 2");
    await run.click();
    await expect(board.getByRole("alert")).toContainText("Query unavailable");
    await expect(result).toHaveCount(0);
    await open("other.bihx");
    await expect(draft).toHaveValue("");
    await draft.fill("SELECT 3");
    await run.click();
    await expect
      .poll(() =>
        readFile(join(repoPath, ".query-started"), "utf8").catch(() => "no"),
      )
      .toBe("");
    await board.getByRole("button", { name: "Stop query" }).click();
    await draft.fill("SELECT 1");
    await run.click();
    await expect(result).toContainText("private-result");
    await expect(
      readFile(join(repoPath, ".query-complete"), "utf8"),
    ).rejects.toThrow();
    await open(path);
    await expect(draft).toHaveValue("SELECT 2");
    await board.getByRole("button", { name: "SQL 1" }).click();
    await expect(draft).toHaveValue("SELECT 1");
    await expect(result).toHaveCount(0);
    const prior = JSON.parse(await readFile(join(repoPath, path), "utf8"));
    await writeFile(
      join(repoPath, path),
      JSON.stringify({ ...prior, revision: "v2" }),
    );
    await board.getByRole("button", { name: "Check latest version" }).click();
    await expect(toggle).toContainText("v2");
    await toggle.click();
    await expect(draft).toHaveValue("");
    await board.getByRole("button", { name: "Recover SQL drafts" }).click();
    const history = board.getByLabel("Other SQL drafts");
    await expect(history).toContainText("v1");
    await expect(history).toContainText("SELECT 1");
    await expect(history).toContainText("SELECT 2");
    await expect(history).not.toContainText("SELECT 3");
    await expect(result).toHaveCount(0);
    await shot(page, "bi-sql-recovery");
    await history.getByRole("button", { name: "Copy SQL 2 into a new query" }).click();
    await expect(draft).toHaveValue("SELECT 2");
    await board.getByRole("button", { name: "SQL 1" }).click();
    await expect(draft).toHaveValue("");
    await expect(result).toHaveCount(0);
    expect(
      await page.evaluate(() => JSON.stringify(localStorage)),
    ).not.toContain("private-result");
    expect(api.requests).toHaveLength(0);
  });
});

test("unapplied filters and a chart selection survive panel changes without silently changing results", async ({page}) => {
  await withChat(page, async ({repoPath, api}) => {
    const board = await setup(page, repoPath);
    const tools = board.getByLabel("Board tools");
    const button = (name:string) => tools.getByRole("button", {name, exact:true});
    await button("Filters").click();
    await button("South").click();
    await button("HTML").click();
    await button("Filters").click();
    await expect(button("South")).toHaveAttribute("aria-pressed", "true");
    await expect(board.locator(".bi-bars")).toContainText("North");
    await board.getByRole("button", {name:"Customers", exact:true}).click();
    await page.reload();
    await reopenBoard(page);
    await expect(board.getByRole("button", {name:"Customers", exact:true})).toHaveAttribute("aria-pressed","true");
    await board.getByRole("button", {name:"Regional sales", exact:true}).click();
    await button("Filters").click();
    await expect(button("South")).toHaveAttribute("aria-pressed", "true");
    await expect(board.locator(".bi-bars")).toContainText("North");
    await button("Apply filters").click();
    await expect(board.locator(".bi-bars")).not.toContainText("North");
    expect(api.requests).toHaveLength(0);
  });
});

test("two independent title drafts never cross windows, even after closing and restoring", async ({page}) => {
  await withChat(page, async ({repoPath, host}) => {
    const board = await setup(page, repoPath);
    const second = await page.context().newPage();
    const errors = attachBrowserErrorCollector(second);
    try {
      await seedLiveConnection(second, {localHttpUrl:host.runtime.localHttpUrl,authToken:host.token,locale:"en"});
      await second.goto(page.url());
      const peer = await reopenBoard(second);
      const title = board.getByLabel("Chart title");
      const secondTitle = peer.getByLabel("Chart title");
      await title.fill("First window");
      await secondTitle.fill("Second window");
      await expect(title).toHaveValue("First window");
      await expect(secondTitle).toHaveValue("Second window");
      await second.getByRole("button",{name:"Close sales.bihx", exact:true}).click();
      await second.getByRole("dialog").getByRole("button",{name:"Keep draft"}).click();
      await expect(secondTitle).toHaveCount(0);
      await page.getByRole("button",{name:/Other drafts/}).click();
      await page.getByRole("button",{name:/Keep current, open draft/}).click();
      await expect(title).toHaveValue("Second window");
      await page.getByRole("button",{name:/Other drafts/}).click();
      await page.getByRole("button",{name:/Keep current, open original draft/}).click();
      await expect(title).toHaveValue("First window");
      await shot(page,"bi-dual-draft");
      expect(JSON.parse(await readFile(join(repoPath,path),"utf8")).widgets[0].title).toBe("Regional sales");
      errors.assertClean();
    } finally {
      await second.close();
    }
  });
});

for (const locked of [true, false]) {
  test(
    "two editor windows keep both SQL drafts and never auto-run the recovered statement " +
      (locked
        ? "with a competing writer"
        : "without Web Locks or storage events"),
    async ({ page }) => {
      await withChat(page, async ({ repoPath, host, api }) => {
        const board = await setup(page, repoPath);
        await board.getByRole("button", { name: /SQL queries/ }).click();
        const firstDraft = board.getByRole("textbox", {
          name: "SQL draft",
          exact: true,
        });
        if (locked) await expect(firstDraft).toHaveValue("");
        else await firstDraft.fill("SELECT 0");
        const second = await page.context().newPage();
        // Reproduce a suspended WebView. Its event queue is stale while the
        // storage area itself has already changed in the other window.
        if (!locked)
          await second.addInitScript(() => {
            Object.defineProperty(navigator, "locks", { get: () => undefined });
            window.addEventListener(
              "storage",
              (event) => {
                if (event.key?.startsWith("prism.rover.v1.extensions."))
                  event.stopImmediatePropagation();
              },
              true,
            );
          });
        const errors = attachBrowserErrorCollector(second);
        try {
          await seedLiveConnection(second, {
            localHttpUrl: host.runtime.localHttpUrl,
            authToken: host.token,
            locale: "en",
          });
          await second.goto(page.url());
          const peer = await reopenBoard(second);
          await peer.getByRole("button", { name: /SQL queries/ }).click();
          const otherDraft = peer.getByRole("textbox", {
            name: "SQL draft",
            exact: true,
          });
          await expect(otherDraft).toHaveValue(locked ? "" : "SELECT 0");
          if (locked) {
            // Both snapshots are still identical when the competing editor writes.
            await otherDraft.fill("SELECT 20");
            await expect(peer).toContainText("Saved a separate draft");
            await firstDraft.fill("SELECT 10");
          } else {
            await firstDraft.fill("SELECT 10");
            await expect
              .poll(() =>
                second.evaluate(() =>
                  JSON.stringify(localStorage).includes("SELECT 10"),
                ),
              )
              .toBe(true);
            await otherDraft.fill("SELECT 20");
            await expect(peer).toContainText("Saved a separate draft");
          }
          await expect(
            board.getByRole("textbox", { name: "SQL draft", exact: true }),
          ).toHaveValue("SELECT 10");
          await second.reload();
          await reopenBoard(second);
          await peer.getByRole("button", { name: /SQL queries/ }).click();
          await expect(
            peer.getByRole("textbox", { name: "SQL draft", exact: true }),
          ).toHaveValue("SELECT 10");
          await peer
            .getByRole("button", { name: "Recover SQL drafts" })
            .click();
          await expect(peer.getByLabel("Other SQL drafts")).toContainText(
            "SELECT 20",
          );
          await peer
            .getByRole("button", { name: "Copy SQL 1 into a new query" })
            .click();
          await expect(
            peer.getByRole("textbox", { name: "SQL draft", exact: true }),
          ).toHaveValue("SELECT 20");
          await expect(peer.getByLabel("Query result")).toHaveCount(0);
          expect(api.requests).toHaveLength(0);
          errors.assertClean();
        } finally {
          await second.close();
        }
      });
    },
  );
}

test("a title edited during save is kept on the original document", async ({
  page,
}) => {
  await withChat(page, async ({ repoPath }) => {
    const board = await setup(page, repoPath);
    const title = board.getByLabel("Chart title");
    await title.fill("Before save");
    await board.getByRole("button", { name: "Apply to draft" }).click();
    await approve(page, "Before save");
    await board.getByRole("button", { name: "Save board" }).click();
    await expect(page.getByLabel("Local approval preview")).toContainText(
      "bi.save",
    );
    await title.fill("After save");
    await approve(page, "bi.save");
    await expect
      .poll(() => readFile(join(repoPath, path), "utf8"))
      .toContain("Before save");
    await expect(title).toHaveValue("After save");
    await expect(board.getByRole("alert")).toHaveCount(0);
    await shot(page, "bi-continue");
    await expect(
      board.getByRole("button", { name: "Apply to draft" }),
    ).toBeEnabled();
    await board.getByRole("button", { name: "Cancel edit" }).click();
    await expect(title).toHaveValue("Before save");
    await expect(board.getByText("Unsaved", { exact: true })).toHaveCount(0);
  });
});

test("approve exact import bytes, filter the board, refuse or create one new HTML snapshot", async ({
  page,
}) => {
  await withChat(page, async ({ repoPath, api, host, threadId }) => {
    const source = join(repoPath, "rows.csv");
    const out = join(repoPath, "weekly.html");
    const existing = join(repoPath, "existing.html");
    await writeFile(source, "Amount\n100\n");
    await writeFile(existing, "KEEP");
    const board = await setup(page, repoPath);
    const tools = board.getByLabel("Board tools");
    const button = (name: string) =>
      tools.getByRole("button", { name, exact: true });
    await button("Project data").click();
    await button("rows.csv").click();
    await expect(tools).not.toContainText("bad.csv");
    await tools.getByLabel("New table").fill("monthly");
    await button("Import snapshot").click();
    const preview = page.getByLabel("Local approval preview");
    await expect(preview).toContainText("monthly");
    await writeFile(source, "Amount\n101\n");
    await approve(page, "monthly");
    await expect(tools.getByRole("alert")).toBeVisible();
    await expect(
      readFile(join(repoPath, ".imported"), "utf8"),
    ).rejects.toThrow();
    await button("Import snapshot").click();
    await approve(page, "monthly");
    await expect(tools.getByRole("status")).toContainText("Imported table");
    await tools.locator("summary").filter({ hasText: "monthly" }).click();
    await expect(tools).toContainText("Amount · INTEGER");
    await button("Filters").click();
    await button("South").click();
    await button("Apply filters").click();
    await expect(board.locator(".bi-bars")).not.toContainText("North");
    await expect(board.locator(".bi-bars")).toContainText("South");
    await button("HTML").click();
    const filename = tools.getByLabel("New HTML filename");
    await filename.fill("../bad.html");
    await expect(button("Export snapshot")).toBeDisabled();
    await filename.fill("weekly.html");
    await button("Export snapshot").click();
    await expect(preview).toContainText("region = South");
    await expect(preview).toContainText("weekly.html");
    await shot(page, "bi-export");
    await page
      .locator(".decision-body")
      .getByRole("button", { name: "Deny", exact: true })
      .click();
    await page.locator(".decision-negative").click();
    await expect(tools.getByRole("alert")).toBeVisible();
    await expect(readFile(out, "utf8")).rejects.toThrow();
    await filename.fill("existing.html");
    await button("Export snapshot").click();
    await approve(page, "existing.html");
    await expect(tools.getByRole("alert")).toBeVisible();
    expect(await readFile(existing, "utf8")).toBe("KEEP");
    await filename.fill("weekly.html");
    await button("Export snapshot").click();
    await approve(page, "weekly.html");
    await expect(tools.getByRole("status")).toContainText("Snapshot exported");
    expect(await readFile(out, "utf8")).toBe(
      "<html><title>Test</title>South</html>",
    );
    expect(api.requests).toHaveLength(0);
    const events = await host.rpcCall("thread.events", { threadId });
    expect(JSON.stringify(events)).not.toMatch(
      /weekly\.html|monthly|rows\.csv/,
    );
  });
});

function compositionFile(other: boolean, missingChannel: boolean) {
  const name = other ? "other.bihx" : path;
  return {
    path: name,
    documentId: other ? "source" : "sales-board",
    revision: missingChannel ? "v2" : "v1",
    dirty: false,
    compose: true,
    missingChannel,
    title: other ? "Other board" : "Sales overview",
    filters: [
      { id: "channel", label: "Channel", options: ["Online", "Store"] },
    ],
    widgets: ["revenue", "orders"].map((id, n) => ({
      id,
      title: (other ? "Proposed " : "Current ") + id,
      type: other ? "column" : "bar",
      layout: { x: other ? 20 : n, y: 0 },
      label_field: "Channel",
      value_field: "Amount",
      label: "Channel",
      value: "Amount",
      query: {
        view: "sales",
        columns: ["Channel", "Amount"],
        filter_bindings: { channel: "Channel" },
      },
      data: {
        columns: ["Channel", "Amount"],
        rows: [
          { Channel: "Online", Amount: 51 },
          { Channel: "Store", Amount: 37 },
        ],
      },
    })),
  };
}
async function pickChart(page: Page, id: string) {
  const panel = page.locator(".bi-combine");
  await panel.getByRole("button", { name: "other.bihx" }).click();
  await panel.getByRole("button", { name: "Proposed " + id }).click();
  await panel.getByRole("button", { name: "Current " + id }).click();
}
test("BI compares two pinned chart definitions, refuses missing fields, verifies 88, 51 and 37 before a separate save", async ({
  page,
}) => {
  await withChat(page, async ({ repoPath }) => {
    const file = join(repoPath, "other.bihx");
    await writeFile(file, JSON.stringify(compositionFile(true, true)));
    const board = await setup(page, repoPath, true);
    const panel = board.locator(".bi-combine");
    await panel.getByRole("button", { name: /Combine charts/ }).click();
    await pickChart(page, "revenue");
    const compare = panel.getByRole("button", {
      name: "Check dependencies and results",
    });
    const apply = panel.getByRole("button", { name: "Stage verified draft" });
    await compare.click();
    await expect(panel.getByRole("alert")).toContainText("Missing field");
    await expect(apply).toHaveCount(0);
    await panel.getByRole("button", { name: "Remove revenue" }).click();
    const restored = JSON.stringify(compositionFile(true, false));
    await writeFile(file, restored);
    await pickChart(page, "revenue");
    await pickChart(page, "orders");
    await compare.click();
    for (const count of [88, 51, 37])
      await expect(
        panel.locator("dd strong").getByText(String(count), { exact: true }),
      ).toHaveCount(2);
    await shot(page, "bi-verified");
    await apply.click();
    await approve(page, "Proposed orders → Current orders");
    await expect(board.getByRole("status")).toContainText(
      "All filter results match",
    );
    await expect(
      board.getByRole("heading", { name: "Proposed revenue" }),
    ).toBeVisible();
    const saved = join(repoPath, path);
    expect(JSON.parse(await readFile(saved, "utf8")).revision).toBe("v1");
    await board
      .getByRole("button", { name: "Save board", exact: true })
      .click();
    await approve(page, "bi.save");
    await expect
      .poll(async () => JSON.parse(await readFile(saved, "utf8")).revision)
      .toBe("v3");
    const value = JSON.parse(await readFile(saved, "utf8"));
    expect(
      value.widgets.map((w: { layout: { x: number } }) => w.layout.x),
    ).toEqual([0, 1]);
    expect(value.widgets.map((w: { title: string }) => w.title)).toEqual([
      "Proposed revenue",
      "Proposed orders",
    ]);
    expect(await readFile(file, "utf8")).toBe(restored);
  });
});
test("BI invalidates approval on source change and blocks saving an unverified draft even with matching totals", async ({
  page,
}) => {
  await withChat(page, async ({ repoPath, host, threadId }) => {
    const file = join(repoPath, "other.bihx");
    const original = JSON.stringify(compositionFile(true, false));
    await writeFile(file, original);
    const board = await setup(page, repoPath, true);
    const panel = board.locator(".bi-combine");
    await panel.getByRole("button", { name: /Combine charts/ }).click();
    await pickChart(page, "revenue");
    async function stage() {
      await panel
        .getByRole("button", { name: "Check dependencies and results" })
        .click();
      await panel.getByRole("button", { name: "Stage verified draft" }).click();
      await expect(page.locator(".extension-approval")).toContainText(
        "Proposed revenue",
      );
    }
    await stage();
    await writeFile(file, JSON.stringify(compositionFile(true, true)));
    await approve(page, "Proposed revenue");
    await expect(board).toContainText("Action not confirmed");
    await expect(
      board.getByRole("heading", { name: "Current revenue" }),
    ).toBeVisible();
    await writeFile(file, original);
    await writeFile(join(repoPath, ".drift"), "");
    await stage();
    await approve(page, "Proposed revenue");
    await expect(board.getByRole("alert")).toContainText("Unverified changes");
    await expect(
      board.getByRole("button", { name: "Save board", exact: true }),
    ).toHaveCount(0);
    const {
      worktrees: [wt],
    } = await host.rpcCall<{ worktrees: { id: string }[] }>("worktree.list");
    const target = { path, documentId: "sales-board", revision: "v2" };
    for (const call of [
      { tool: "bi.save", args: target },
      {
        tool: "bi.studio",
        args: {
          request: {
            ...target,
            method: "POST",
            route: "export",
            body: {
              mode: "snapshot",
              filename: "weekly.html",
              wasm_runtime: "inline",
              with_lineage: false,
              allow_pii: false,
              active_global_filters: {},
            },
          },
        },
      },
    ]) {
      await expect(
        host.rpcCall("extension.call", {
          threadId,
          worktreeId: wt.id,
          ...call,
        }),
      ).rejects.toThrow();
    }
    await expect(page.locator(".extension-approval")).toHaveCount(0);
    await board
      .getByRole("button", { name: "Discard incomplete draft" })
      .click();
    await approve(page, "bi.discard");
    await expect(
      board.getByRole("heading", { name: "Current revenue" }),
    ).toBeVisible();
    await expect(board.getByRole("alert")).toHaveCount(0);
    expect(
      JSON.parse(await readFile(join(repoPath, path), "utf8")).revision,
    ).toBe("v1");
  });
});

test("a failed schema refresh does not turn a successful write into a retry or a second status", async ({
  page,
}) => {
  await withChat(page, async ({ repoPath }) => {
    await writeFile(join(repoPath, "rows.csv"), "Amount\n100\n");
    const flag = join(repoPath, ".schema-unavailable");
    await writeFile(flag, "");
    const tools = (await setup(page, repoPath)).getByLabel("Board tools");
    const click = (name: string) =>
      tools.getByRole("button", { name, exact: true }).click();
    await click("Project data");
    await click("rows.csv");
    await tools.getByLabel("New table").fill("monthly");
    await click("Import snapshot");
    await approve(page, "monthly");
    await expect(tools.getByRole("status")).toContainText(
      "Imported table · monthly. Reopen",
    );
    await expect(tools.getByRole("alert")).toHaveCount(0);
    expect(await readFile(join(repoPath, ".imported"), "utf8")).toBe("monthly");
    await click("rows.csv");
    await expect(
      tools.getByRole("button", { name: "Import snapshot" }),
    ).toBeDisabled();
    await unlink(flag);
    await click("Project data");
    await click("Project data");
    await expect(
      tools.locator("summary").filter({ hasText: "monthly" }),
    ).toBeVisible();
  });
});

test("only two selected axes reach the mobile view, filtering never reruns the service and withdrawal is live", async ({page, browser})=>{
 await withChat(page,async({repoPath,host,threadId})=>{
    const phone=await pairDevice(host,"Pocket","control");
    const board=await setup(page,repoPath);
    const remote=await browser.newPage();
    const errors=attachBrowserErrorCollector(remote);
    try {
      await seedLiveConnection(remote,{localHttpUrl:host.runtime.localHttpUrl,authToken:phone.token});
      await remote.goto(new URL(page.url()).origin);
      await remote.locator(".session-row").getByText("Interaction tests",{exact:true}).click();
      await remote.setViewportSize({width:390,height:760});
      const tools=()=>remote.getByRole("navigation",{name:"Mobile workspace tabs"}).getByText("Tools");
      await tools().click();
      const inbox=remote.getByRole("button",{name:"Boards",exact:true});
      await expect(inbox).toHaveCount(0);
      await board.getByRole("button",{name:"Share chart snapshot"}).click();
      const panel=board.locator(".chart-share-panel");
      await expect(panel).toContainText("North");
      await expect(panel).not.toContainText("London");
      await expect(panel.getByRole("button",{name:"Share 2 rows"})).toBeDisabled();
      await panel.locator(".rover-choice").click();
      await page.getByText(/Pocket · Control/).last().click();
      await panel.getByRole("button",{name:"Share 2 rows"}).click();
      await expect(panel.getByRole("button",{name:"Withdraw"})).toBeVisible();
      await shot(page,"bi-device-confirmation");
      await inbox.click();
      const view=remote.getByRole("region",{name:"Shared boards"});
      await view.getByRole("button",{name:/Regional sales/}).click();
      const table=view.getByRole("table");
      await expect(table).toContainText("North");
      const calls=await readFile(join(repoPath,".calls"),"utf8");
      await view.getByRole("button",{name:"South",exact:true}).click();
      await expect(table).not.toContainText("North");
      await expect(table).toContainText("82");
      await expect(view).not.toContainText("London");
      expect(await readFile(join(repoPath,".calls"),"utf8")).toBe(calls);
      await shot(remote,"bi-phone-filter");
      await view.getByRole("button",{name:/Reference 1 row/}).click();
      await expect(remote.locator("[data-rover-ref=external]")).toContainText("Regional sales");
      expect(JSON.stringify(await host.rpcCall("thread.events",{threadId}))).not.toMatch(/North|South/);
      await tools().click();
      await inbox.click();
      await view.getByRole("button",{name:/Regional sales/}).click();
      await expect(table).toContainText("North");
      await panel.getByRole("button",{name:"Withdraw"}).click();
      await expect(view).toContainText("No snapshots");
      await expect(view).not.toContainText("North");
      errors.assertClean();
    }finally{await remote.close();}
 });
});

test("mixed Chinese draft keeps both chart IDs, skill, local file and image in drag order through copy and edit", async ({page,context})=>{
  await context.grantPermissions(["clipboard-read","clipboard-write"]);
  await withChat(page, async ({ repoPath, api, host }) => {
    await host.rpcCall("skill.install",{
      sourceKind:"inline", id:"weekly-check", name:"Weekly", description:"Review weekly results", scope:"global",
      content:"List the total.",
    });
    const board = await setup(page,repoPath);
    const editor = page.locator(".compose-wrap [contenteditable=true]").first();
    const chips = editor.locator("[data-rover-ref]");
    const reference = board.getByRole("button",{name:"Reference chart"});
    await editor.fill("请看本周");
    await editor.press("End");
    await page.keyboard.type("/grill-me");
    await page.getByRole("option",{name:"/grill-me"}).click();
    await expect(editor.locator('[data-rover-ref="workbench"]')).toHaveCount(1);
    await editor.press("End");
    await page.keyboard.insertText(" 对比 $weekly");
    await page.getByRole("option",{name:"$weekly-check"}).click();
    await editor.press("End");
    await reference.click();
    await expect(editor).toContainText("Regional sales");
    await editor.press("End");
    await page.keyboard.insertText(" 依据 ");
    await page.locator(".compose-wrap input[type=file]").setInputFiles([
      {name:"说明.txt",mimeType:"text/plain",buffer:Buffer.from("BEFORE_IMAGE_784")},
      {name:"sample.png",mimeType:"image/png",buffer:Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFAAH/RZJXGQAAAABJRU5ErkJggg==","base64")},
    ]);
    await expect(page.locator(".compose-wrap .danger")).toHaveCount(0);
    await editor.press("Control+End");
    await page.keyboard.insertText(" 与 ");
    await board.getByRole("button",{name:"Customers",exact:true}).click();
    await reference.click();
    await expect(chips).toHaveCount(6);
    await editor.press("Control+End");
    await page.keyboard.insertText(" 末尾");
    const chart = (name:string)=>editor.locator("[data-rover-ref=extension]").filter({hasText:name});
    const first=chart("Regional sales"), second=chart("Customers");
    const ids=await Promise.all([first.getAttribute("data-id"),second.getAttribute("data-id")]);
    expect(ids[0]).not.toBe(ids[1]);
    for (const width of [1208, 1396, 1280]) {
      await page.setViewportSize({width,height:820});
      await expect.poll(()=>chips.evaluateAll(items=>items.every(node=>node.getClientRects().length===1))).toBe(true);
    }
    await second.dragTo(first,{sourcePosition:{x:12,y:8}, targetPosition:{x:2,y:8}});
    const ordered=[/Grill-Me/,/weekly-check/,/Customers/,/Regional sales/,/说明.txt/,/sample.png/];
    await expect(chips).toHaveText(ordered);
    await expect(chips.nth(0)).toHaveText("Grill-Me");
    await expect(chips.nth(1)).toHaveText("weekly-check");
    await expect(chips.last()).toHaveAttribute("data-rover-ref","image");
    await shot(page,"mixed-chart-draft");
    expect(api.requests).toHaveLength(0);
    api.enqueue({kind:"sse_text",chunks:["MIXED_RECEIVED"]});
    await editor.press("Enter");
    await expect(page.locator(".thread-events")).toContainText("MIXED_RECEIVED");
    const sent=page.locator(".sent-prompt").first();
    const messages = api.requests[0].body.messages as {role:string;content: {type:string;text?:string}[]}[];
    const parts=messages.filter(m=>m.role==="user").at(-1)!.content;
    expect(parts.map(p=>p.type)).toEqual(["text","image_url","text"]);
    expect(parts[0].text).toMatch(/请看本周[\s\S]*weekly-check[\s\S]*Customers[\s\S]*Regional sales[\s\S]*BEFORE_IMAGE_784/);
    expect(parts[0].text).toContain(ids[0]);
    expect(parts[0].text).toContain(ids[1]);
    expect(parts[1]).toMatchObject({image_url:{url:expect.stringMatching(/^data:image\/png;base64,/) }});
    expect(parts[2].text).toContain("末尾");
    expect(JSON.stringify(parts)).not.toMatch(/\[\[ref:|London|North|sales-board/);
    await sent.hover();
    await sent.getByRole("button",{name:"Copy",exact:true}).click();
    await expect.poll(()=>page.evaluate(()=>navigator.clipboard.readText())).toMatch(/请看本周.*grill-me.*weekly-check.*Customers.*Regional sales.*说明.txt.*sample.png.*末尾/);
    await editor.fill("保留之前的草稿");
    await sent.getByLabel("Edit prompt").click();
    await expect(editor).toHaveText("保留之前的草稿");
    await page.locator(".prompt-edit-choice").getByText("Keep draft and edit separately").click();
    await expect(chips).toHaveText(ordered);
    await expect(first).toHaveAttribute("title","Regional sales");
    expect(await first.getAttribute("data-id")).toBe(ids[0]);
    expect(await second.getAttribute("data-id")).toBe(ids[1]);
    await page.reload();
    await expect(chips).toHaveText(ordered);
    await page.locator(".compose-wrap").getByRole("button",{name:/Cancel edit|Restore draft/}).click();
    await expect(editor).toHaveText("保留之前的草稿");
    expect(api.requests).toHaveLength(1);
  });
});


test("professional editor borrows space without losing drafts, locked widths are local to one device", async ({page, browser}) => {
  await withChat(page, async ({repoPath, host}) => {
    const viewport = {width:1550, height:920};
    await page.setViewportSize(viewport);
    const board = await setup(page,repoPath);
    const panel = page.locator(".document-stage:visible");
    const size = () => panel.evaluate(node => node.clientWidth);
    const width = await size();
    const title = board.getByLabel("Chart title");
    const files = page.locator(".tool-links button").filter({hasText:/^Files$/}).first();
    const reopen = async () => {
      await page.locator(".file-list").getByText(path,{exact:true}).first().click();
      await expect(title).toHaveValue("Leave this draft here");
    };
    const lock = page.getByRole("button",{name:"Lock workspace width",exact:true});
    await expect(lock).toBeVisible({timeout:3000});
    await title.fill("Leave this draft here");
    await files.click();
    await expect(page.locator(".file-list")).toBeVisible();
    await expect.poll(size).toBeLessThan(width-60);
    const regular = await size();
    await reopen();
    await expect.poll(size).toBe(width);
    await shot(page,"bi-wide-workspace");
    // Editor layout can opt out of the automatic expansion, without
    // dropping edits or affecting a phone or another device.
    const preference=async(option:string)=>{
      await page.keyboard.press("Control+,");
      await page.getByTestId("settings-group-appearance").click();
      await page.locator("#settings-read [data-selection-trigger]").filter({hasText:/Keep widths|Automatic|Keep wide/}).click();
      await page.getByText(option,{exact:true}).last().click();
      await page.keyboard.press("Escape");
      await expect(page.locator(".settings-center")).toHaveCount(0);
      await expect(title).toHaveValue("Leave this draft here");
    };
    await preference("Keep widths");
    await expect.poll(size).toBe(regular);
    await preference("Automatic");
    await expect.poll(size).toBe(width);
    await lock.click();
    const unlock = page.getByRole("button",{name:"Unlock workspace width",exact:true});
    await expect(unlock).toHaveAttribute("aria-pressed","true");
    await files.click();
    await expect(page.locator(".file-list")).toBeVisible();
    await expect.poll(size).toBe(width);
    await page.setViewportSize({width:1100,height:920});
    await expect.poll(size).toBeLessThan(width);
    await page.setViewportSize(viewport);
    await expect.poll(size).toBe(width);
    await page.reload();
    await page.locator(".session-row").getByText("Interaction tests", { exact: true }).click();
    if (!(await page.locator(".file-list").isVisible())) await files.click();
    await expect(unlock).toBeVisible();
    await expect.poll(size).toBe(width);
    const other = await browser.newPage({viewport});
    const errors = attachBrowserErrorCollector(other);
    try {
      await seedLiveConnection(other,{localHttpUrl:host.runtime.localHttpUrl,authToken:host.token,locale:"en"});
      await other.goto(page.url());
      await reopenBoard(other);
      await expect(other.getByRole("button",{name:"Lock workspace width",exact:true})).toHaveAttribute("aria-pressed","false");
      errors.assertClean();
    } finally { await other.close(); }
    await unlock.click();
    await expect.poll(size).toBe(regular);
    await reopen();
    await expect.poll(size).toBe(width);
  });
});


test("ambiguous calls do not infer the first chart, an explicit second refId binds both consent steps", async ({page})=>{
  await withChat(page,async({repoPath,api})=>{
    const board=await setup(page,repoPath);
    const editor=page.locator(".compose-wrap [contenteditable=true]").first();
    const ref=board.getByRole("button",{name:"Reference chart"});
    await editor.click();
    await page.keyboard.insertText("Keep ");
    await ref.click();
    await editor.press("Control+End");
    await page.keyboard.insertText(" and read only ");
    await board.getByRole("button",{name:"Customers",exact:true}).click();
    await ref.click();
    const chips=editor.locator("[data-rover-ref=extension]");
    await expect(chips).toHaveCount(2);
    const [left,right]=await chips.evaluateAll(list=>list.map(node=>node.getAttribute("data-id")));
    expect(right).toBeTruthy();
    expect(left).not.toEqual(right);
    api.enqueue({kind:"sse_tool_call", name:"bi__selected", args:{}});
    await editor.press("Enter");
    const calls=async()=> (await readFile(join(repoPath,".calls"),"utf8")).match(/"selected"/g)??[];
    await expect(page.locator(".thread-events")).toContainText("Edit the prompt to name one");
    expect(await calls()).toHaveLength(0);
    expect(api.requests.length).toBe(1);
    const sentPrompt=page.locator(".sent-prompt").first();
    await sentPrompt.hover();
    await sentPrompt.getByLabel("Edit prompt").click();
    await expect(chips).toHaveCount(2);
    const current=await chips.last().getAttribute("data-id");
    expect(current).toBeTruthy();
    await editor.press("Control+End");
    await page.keyboard.insertText(" — only the Customers chart");
    api.enqueue(
      {kind:"sse_tool_call", name:"bi__selected", args:{refId:current}},
      {kind:"sse_text", chunks:["SECOND_CHART_ONLY"]},
    );
    await editor.press("Enter");
    const preview=page.getByLabel("Local approval preview");
    await expect(preview).toContainText("clients");
    await expect(preview).not.toContainText("revenue");
    expect(await calls()).toHaveLength(0);
    expect(api.requests.length).toBe(2);
    const sent=JSON.stringify(api.requests[0].body);
    expect(sent).toContain(left);
    expect(sent).toContain(right);
    expect(sent).not.toMatch(/"North"|London|sales-board/);
    await approve(page,"clients");
    await expect(preview).toContainText("London");
    await expect(preview).not.toContainText("North");
    expect(await calls()).toHaveLength(1);
    await approve(page,"London");
    await expect(page.locator(".thread-events")).toContainText("SECOND_CHART_ONLY");
    expect(api.requests.length).toBe(3);
    const output=JSON.stringify(api.requests[2].body);
    expect(output).toContain("London");
    expect(output).not.toMatch(/"North"|discard-me|local-test-only/);
    expect(await calls()).toHaveLength(1);
  });
});


test("a host-provided BI role is explicit, can be left and cannot be enabled from a paired device",async({page})=>{
  await withStandardChat(page,async({host, threadId, repoPath, api})=>{
    const board = await setup(page,repoPath);
    const {native}=await host.rpcCall<{native:{id:string;analyst:boolean}[]}>("plugin.list",{});
    expect(native).toEqual([expect.objectContaining({id:"bi",analyst:true})]);
    const toggle=page.getByRole("button",{name:/Switch role/});
    const item=(name:string)=>page.getByRole("group",{name:"Switch role"}).getByRole("button",{name:new RegExp(name)});
    await expect(toggle).toContainText("Standard");
    await expect(board.getByRole("button",{name:/Select BI Analyst/})).toBeDisabled();
    await toggle.click();
    await item("BI Analyst").click();
    await expect(toggle).toContainText("BI Analyst");
    await toggle.click();
    await item("Standard").click();
    await expect.poll(async()=> (await host.rpcCall<{thread:{roleId?:string}}>("thread.get",{threadId})).thread.roleId??"",{timeout:3500}).toBe("");
    await expect(toggle).toContainText("Standard");
    await expect(board.getByRole("button",{name:/Select BI Analyst/})).toBeDisabled();
    const peer=await pairDevice(host,"Roaming");
    await expect(peer.call("thread.handoff",{threadId,toRoleId:"bi.analyst",toProvider:"api"})).rejects.toThrow(/BI roles/);
    await toggle.click();
    await item("BI Analyst").click();
    await expect.poll(async()=> (await host.rpcCall<{thread:{roleId?:string}}>("thread.get",{threadId})).thread.roleId).toBe("bi.analyst");
    const ref=board.getByRole("button",{name:"Reference chart"});
    await expect(ref).toBeEnabled();
    const editor=page.locator(".compose-wrap [contenteditable=true]").first();
    await editor.fill("Check the layout ");
    await ref.click();
    await expect(editor.locator("[data-rover-ref=extension]")).toHaveCount(1);
    await toggle.click();
    await item("Standard").click();
    const note=page.getByText(/This draft references a BI chart/);
    await expect(note).toBeVisible({timeout:3000});
    await expect(page.locator(".compose-send .wb-send")).toBeDisabled();
    await editor.press("Enter");
    await expect(editor.locator("[data-rover-ref=extension]")).toHaveCount(1);
    await toggle.click();
    await item("BI Analyst").click();
    await expect(note).toHaveCount(0);
    await expect(page.locator(".compose-send .wb-send")).toBeEnabled();
    expect(api.requests).toHaveLength(0);
  });
});


test("an approved assistant rename appears in the open board for review and never writes the original implicitly",async({page})=>{
  await withChat(page,async({repoPath,api})=>{
    const board=await setup(page,repoPath);
    const editor=page.locator(".compose-wrap [contenteditable=true]").first();
    await editor.fill("Rename only this chart ");
    await board.getByRole("button",{name:"Customers",exact:true}).click();
    await board.getByRole("button",{name:"Reference chart"}).click();
    await board.getByRole("button",{name:"Regional sales",exact:true}).click();
    const original=await readFile(join(repoPath,path),"utf8");
    api.enqueue({kind:"sse_tool_call",name:"bi__patch",args:{title:"Quarterly customers"}},
      {kind:"sse_text",chunks:["REQUEST_FINISHED"]});
    await editor.press("Enter");
    const preview=page.getByLabel("Local approval preview");
    await expect(preview).toContainText("clients");
    expect(await readFile(join(repoPath,".calls"),"utf8")).not.toContain('"patch"');
    await approve(page,"Quarterly customers");
    await expect(page.locator(".thread-events")).toContainText("REQUEST_FINISHED");
    const inspect=board.getByRole("button",{name:"Review assistant draft"});
    await expect(inspect).toBeVisible({timeout:3200});
    await expect(board.getByRole("button",{name:"Reference chart"})).toBeDisabled();
    await inspect.click();
    await expect(board.getByLabel("Chart title")).toHaveValue("Quarterly customers");
    await expect(board).toContainText("Unsaved");
    expect(await readFile(join(repoPath,path),"utf8")).toBe(original);
    await board.getByRole("button",{name:"Save board"}).click();
    await approve(page,"bi.save");
    await expect.poll(()=>readFile(join(repoPath,path),"utf8")).toContain("Quarterly customers");
    expect(JSON.parse(await readFile(join(repoPath,path),"utf8")).widgets[0].title).toBe("Regional sales");
    const calls=await readFile(join(repoPath,".calls"),"utf8");
    expect(calls.match(/"patch"/g)).toHaveLength(1);
    expect(calls.match(/"save"/g)).toHaveLength(1);
  });
});


test("assistant SQL rejects writes before approval and releases selected results only after two decisions",async({page})=>{
  await withChat(page,async({repoPath,api,host,threadId})=>{
    await setup(page,repoPath);
    const editor=page.locator(".compose-wrap [contenteditable=true]").first();
    const preview=page.getByLabel("Local approval preview");
    const sql="SELECT sum(sales) AS total FROM sales";
    const queries=async()=>(await readFile(join(repoPath,".calls"),"utf8")).match(/"query"/g)??[];
    const pending=()=>host.rpcCall<{permissions:{single:boolean}[]}>("permission.list",{threadId,status:"pending"});
    api.enqueue(
      {kind:"sse_tool_call",name:"bi__query",args:{sql:"WITH a AS (SELECT 1) DELETE FROM sales"}},
      {kind:"sse_tool_call",name:"bi__query",args:{sql,limit:60,offset:0}},
      // This exceeds the remainder for the turn. No second approval and no second read.
      {kind:"sse_tool_call",name:"bi__query",args:{sql,limit:41,offset:60}},
      {kind:"sse_text",chunks:["SALES_APPROVED"]},
    );
    await editor.fill("Compute total sales from the imported table");
    await editor.press("Enter");
    await expect(preview).toContainText(sql);
    await expect(preview).toContainText("Rows 1–60");
    expect(await queries()).toHaveLength(0);
    expect(api.requests).toHaveLength(2);
    expect((await pending()).permissions[0].single).toBe(true);
    await approve(page,sql);
    await expect(preview).toContainText("204");
    await expect(preview).not.toContainText("discard-me");
    expect((await pending()).permissions[0].single).toBe(true);
    expect(await queries()).toHaveLength(1);
    expect(api.requests).toHaveLength(2);
    await approve(page,"204");
    await expect(page.locator(".thread-events")).toContainText("SALES_APPROVED");
    expect(api.requests).toHaveLength(4);
    const sent=JSON.stringify(api.requests[2].body.messages);
    expect(sent).toContain("204");
    expect(sent).not.toContain("discard-me");
    expect(await queries()).toHaveLength(1);
  });
});


test("an analyst cannot turn an ordinary question into an unreferenced board read", async ({page})=>{
  await withChat(page,async({host,threadId,repoPath,api})=>{
    await setup(page,repoPath);
    const calls=async()=> (await readFile(join(repoPath,".calls"),"utf8")).split("\n").filter(Boolean);
    const opened=(await calls()).length;
    api.enqueue({kind:"sse_tool_call",name:"bi__open",args:{path:"other.bihx"}});
    const editor=page.locator(".compose-wrap [contenteditable=true]").first();
    await editor.fill("Explain available charts");
    await editor.press("Enter");
    await expect.poll(()=>api.requests.length).toBe(1);
    const advertised=JSON.stringify(api.requests[0].body.tools);
    expect(advertised).toContain("bi__query");
    expect(advertised).not.toMatch(/bi__(?:open|patch|selected)/);
    await expect.poll(async()=>{
      const {thread}=await host.rpcCall<{thread:{status:string}}>("thread.get",{threadId});
      return thread.status;
    }).not.toMatch(/working|blocked/);
    expect((await calls()).slice(opened).filter(c=>c.includes("other.bihx"))).toHaveLength(0);
    await expect(page.getByLabel("Local approval preview")).toHaveCount(0);
    expect(api.requests).toHaveLength(1);
  });
});

test("a denied model title change never reaches the service, even after another confirmed read",async ({page})=>{
  await withChat(page,async({repoPath,api})=>{
    const board=await setup(page,repoPath);
    const editor=page.locator(".compose-wrap [contenteditable=true]").first();
    const old=await readFile(join(repoPath,path),"utf8");
    await editor.fill("Check and consider a shorter chart title ");
    await board.getByRole("button",{name:"Reference chart"}).click();
    api.enqueue({kind:"sse_tool_call",name:"bi__selected",args:{}},
      {kind:"sse_tool_call",name:"bi__patch",args:{title:"Not authorized"}},
      {kind:"sse_text",chunks:["CHECKED_READ_ONLY"]});
    await editor.press("Enter");
    await approve(page,"widgetId",true);
    await approve(page,"North");
    const card=page.locator(".decision-body");
    const preview=card.getByLabel("Local approval preview");
    await expect(preview).toContainText("Not authorized");
    await expect(card.getByRole("button",{name:"Allow in this chat"})).toHaveCount(0);
    await card.getByRole("button",{name:"Deny",exact:true}).click();
    await page.locator(".decision-negative").click();
    await expect(page.locator(".thread-events")).toContainText("CHECKED_READ_ONLY");
    expect(await readFile(join(repoPath,path),"utf8")).toBe(old);
    const history=await readFile(join(repoPath,".calls"),"utf8");
    expect(history.match(/"selected"/g)).toHaveLength(1);
    expect(history).not.toContain('"patch"');
    await expect(board.getByRole("button",{name:"Review assistant draft"})).toHaveCount(0);
  });
});

