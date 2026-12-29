import { openExtra } from "../fixtures/navigation";
import { test, expect } from "@playwright/test";
import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { RpcResult } from "../../packages/protocol/schema";
import { withChat } from "../fixtures/chat";
import { mcpExchange, mcpList } from "../fixtures/mcpCli";
import { REPO_ROOT, pairDevice } from "../fixtures/proverd";
import { createTempGitRepo } from "../fixtures/gitRepo";

type Hub = RpcResult<"rover.contextHub">;
async function skill(root: string, name: string, note: string) {
  const dir = join(root, ".codex", "skills", name);
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, "SKILL.md"),
    "---\nname: " + name + "\ndescription: " + note + "\n---\n",
  );
}
test("109 · discovery stays within the registered project and hides install paths, linked commands and configuration contents", async ({
  page,
}) => {
  await withChat(page, async ({ host, repoPath, threadId }) => {
    const {
      worktrees: [{ id: worktreeId }],
    } = await host.rpcCall<RpcResult<"worktree.list">>("worktree.list");
    await skill(repoPath, "summary", "Quarterly trend");
    await writeFile(join(repoPath, "prover.yaml"), "# PRIVATE_YAML_VALUE\n");
    const external = join(host.home, "unregistered");
    await skill(external, "hidden-session", "OUTSIDE_MARKER");
    if (process.platform !== "win32") {
      await symlink(join(external, ".codex"), join(repoPath, ".agents"), "dir");
      const commands = join(repoPath, ".claude", "commands");
      await mkdir(commands, { recursive: true });
      await symlink(
        join(external, ".codex", "skills", "hidden-session", "SKILL.md"),
        join(commands, "foreign.md"),
      );
    }
    const peer = await pairDevice(host, "Read only", "view");
    const query = { provider: "codex", threadId, worktreeId };
    const results = await Promise.all([
      host.rpcCall<RpcResult<"agent.listCommands">>(
        "agent.listCommands",
        query,
      ),
      peer.call<RpcResult<"agent.listCommands">>("agent.listCommands", query),
    ]);
    for (const { commands } of results) {
      expect(commands.some((s) => s.name === "/summary")).toBe(true);
      expect(
        commands.some(
          (s) =>
            s.name === "/foreign" ||
            s.name === "/hidden-session" ||
            s.description.includes("OUTSIDE_MARKER"),
        ),
      ).toBe(false);
    }
    expect(results[1].commands.every((s) => !s.sourcePath)).toBe(true);
    for (const hub of [
      await host.rpcCall<Hub>("rover.contextHub"),
      await peer.call<Hub>("rover.contextHub", {}),
    ]) {
      expect(hub.skills.map((s) => s.name)).toEqual(["/summary"]);
      expect(
        hub.skills.every((s) => !s.sourcePath && s.category === "skill"),
      ).toBe(true);
      expect(
        hub.discoveredFiles.find((f) => f.path === "prover.yaml")?.preview,
      ).toBe("");
      expect(JSON.stringify(hub).includes(repoPath)).toBe(false);
      expect(JSON.stringify(hub).includes("OUTSIDE_MARKER")).toBe(false);
    }
  });
});

const globalSkill = {
  scope: "global",
  sourceKind: "inline",
  id: "briefing",
  name: "Briefing",
  content: "Use the agreed totals.",
};
test("109 · the virtual Rover workspace offers global skills before and after the first message, without borrowing project commands", async ({
  page,
}) => {
  await withChat(page, async ({ repoPath, host, api, threadId }) => {
    await skill(repoPath, "report", "Project-only report");
    await host.rpcCall("skill.install", globalSkill);
    const list = (tid?: string) =>
      host.rpcCall<RpcResult<"agent.listCommands">>("agent.listCommands", {
        worktreeId: "wt_rover_main",
        provider: "api",
        threadId: tid,
      });
    await expect(list(threadId)).rejects.toThrow();
    const check = ({ commands }: Awaited<ReturnType<typeof list>>) => {
      expect(commands.some((s) => s.name === "/plan")).toBe(true);
      expect(
        commands.filter((s) => s.category === "skill").map((s) => s.name),
      ).toEqual(["/briefing"]);
    };
    check(await list());
    await openExtra(page,"rover");
    const editor = page.locator(".prompt-box [role=textbox]").first();
    const useSkill = async () => {
      await editor.click();
      await editor.pressSequentially(":brief");
      const option = page.getByText(":briefing", { exact: true }).first();
      await expect(option).toBeVisible();
      await option.click();
      await expect(editor).toContainText(globalSkill.content);
    };
    await useSkill();
    expect(api.requests).toHaveLength(0);
    api.enqueue({ kind: "sse_text", chunks: ["Briefing received"] });
    await editor.press("Enter");
    await expect(page.locator(".thread-events")).toContainText(
      "Briefing received",
    );
    check(await list("rover_main"));
    await useSkill();
    expect(api.requests).toHaveLength(1);
    expect(JSON.stringify(api.requests).includes("Project-only report")).toBe(
      false,
    );
  });
});

test("109 · inventory matches the runtime and separates global, project and conditional tools in a narrow view", async ({
  page,
}) => {
  await withChat(page, async ({ repoPath, host, api, threadId }) => {
    await host.rpcCall("skill.install", globalSkill);
    const second = await createTempGitRepo(host.home, "period-close");
    await host.rpcCall("repo.add", { path: second.path });
    await skill(repoPath, "summary", "Quarterly trend");
    await skill(second.path, "summary", "Monthly trend");
    const inventory = await host.rpcCall<Hub>("rover.contextHub");
    expect(inventory.skillInventoryPartial).toBe(false);
    const tools = inventory.toolCatalog!;
    expect(new Set(tools.map((t) => t.name)).size).toBe(tools.length);
    const entry = (name: string) => tools.find((t) => t.name === name);
    expect(entry("read_file")).toMatchObject({
      channels: ["api"],
      allowedInReadOnly: true,
    });
    expect(entry("ask_user_question")).toMatchObject({
      channels: ["api", "mcp"],
      allowedInReadOnly: true,
    });
    expect(entry("request_approval")).toMatchObject({
      channels: ["mcp"],
      allowedInReadOnly: false,
    });
    expect(entry("rover_skill_remove")).toMatchObject({
      allowedInReadOnly: false,
      scope: "project",
    });
    expect(entry("swarm_board_read")).toMatchObject({
      allowedInReadOnly: true,
      scope: "swarm",
    });
    expect(entry("read_conversation_selection")).toMatchObject({
      allowedInReadOnly: true,
      scope: "selection",
    });
    expect(
      tools.filter((t) => t.requiresHostApproval).map((t) => t.name),
    ).toEqual(["rover_create_schedule", "rover_upsert_bot"]);
    // Compare both exposed channels with the user-facing matrix. Catch a
    // newly added tool being documented as read-only by mistake.
    const matrix = await readFile(
      join(REPO_ROOT, "docs", "agent-tools.md"),
      "utf8",
    );
    const rowsInGuide = [
      ...matrix.matchAll(
        /^\| `([a-z_0-9]+)` \| (API|MCP|两者) \| (是|否) \|/gm,
      ),
    ]
      .map(([, name, via, read]) => ({
        name,
        channels: via === "两者" ? ["api", "mcp"] : [via.toLowerCase()],
        allowedInReadOnly: read === "是",
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
    expect(rowsInGuide).toEqual(
      tools
        .map(({ name, channels, allowedInReadOnly }) => ({
          name,
          channels,
          allowedInReadOnly,
        }))
        .sort((a, b) => a.name.localeCompare(b.name)),
    );
    const { thread } = await host.rpcCall<RpcResult<"thread.get">>(
      "thread.get",
      { threadId },
    );
    for (const readOnly of [false, true]) {
      const reply = await mcpList(host, threadId, thread.worktreeId, readOnly);
      expect(reply.tools.map((t) => t.name).sort()).toEqual(
        tools
          .filter(
            (t) =>
              t.channels.includes("mcp") &&
              t.scope !== "swarm" &&
              (!readOnly || t.allowedInReadOnly),
          )
          .map((t) => t.name)
          .sort(),
      );
    }
    expect(inventory.skills).toHaveLength(3);
    const editor = page.locator(".prompt-box [role=textbox]").first();
    api.enqueue({ kind: "sse_text", chunks: ["Tools listed"] });
    await editor.fill("Show available work");
    await editor.press("Enter");
    await expect(page.locator(".thread-events")).toContainText("Tools listed");
    const sent = api.requests[0].body.tools as { function: { name: string } }[];
    expect(sent.map((r) => r.function.name).sort()).toEqual(
      tools
        .filter(
          (t) =>
            t.channels.includes("api") &&
            !["swarm", "selection"].includes(t.scope),
        )
        .map((t) => t.name)
        .sort(),
    );
    await openExtra(page,"rover");
    await page.getByRole("tab", { name: /Context Hub/ }).click();
    const jump = page.getByRole("button", { name: "Browse skills and tools" });
    await expect(jump).toContainText("3 · " + tools.length);
    await jump.click();
    const panel = page.getByRole("region", { name: "Skills & tool catalog" });
    const search = panel.getByRole("searchbox");
    await expect(search).toBeFocused();
    const filter = (name: string) =>
      panel.getByRole("button", { name, exact: true }).click();
    const rows = panel.getByRole("listitem");
    await filter("Skills");
    await expect(rows).toHaveCount(3);
    await search.fill("period-close summary");
    await expect(rows).toHaveCount(1);
    await expect(rows).toContainText("Monthly trend");
    await filter("Host approval");
    await expect(rows).toHaveCount(0);
    await filter("Clear filters");
    await search.fill("browser");
    await filter("Read-only mode");
    await expect(panel).toContainText("browser_read");
    await expect(panel.getByText("browser_use", { exact: true })).toHaveCount(
      0,
    );
    await search.clear();
    await filter("Host approval");
    await expect(rows).toHaveCount(2);
    await filter("All");
    await search.fill("rover_");
    await panel.scrollIntoViewIfNeeded();
    if (process.env.PRISM_EVIDENCE)
      await page.screenshot({
        path: join(process.env.PRISM_EVIDENCE, "tool-directory.png"),
      });
    await page.setViewportSize({ width: 320, height: 620 });
    await search.fill("read_conversation");
    await expect(rows).toContainText("Selected messages");
    await expect
      .poll(() => panel.evaluate((el) => el.scrollWidth - el.clientWidth))
      .toBeLessThanOrEqual(1);
    await panel.evaluate((el) => el.scrollIntoView({ block: "start" }));
    const manage = panel.getByRole("button", { name: "Manage Skills & MCP" });
    await expect
      .poll(() =>
        manage.evaluate((el) => {
          const arrow = el.querySelector("svg")!.getBoundingClientRect(),
            r = el.getBoundingClientRect();
          return Math.abs((arrow.top + arrow.bottom - r.top - r.bottom) / 2);
        }),
      )
      .toBeLessThan(2);
    await expect(rows).toBeInViewport({ ratio: 1 });
    if (process.env.PRISM_EVIDENCE)
      await page.screenshot({
        path: join(process.env.PRISM_EVIDENCE, "tool-directory-mobile.png"),
      });
    await filter("Manage Skills & MCP");
    await expect(page.getByTestId("skills-mcp-hub")).toBeVisible();
    expect(api.requests).toHaveLength(1);
  });
});

test("109 · skill changes reach the active conversation, unopened Rover draft and already open catalog without a reload", async ({
  page,
}) => {
  await withChat(page, async ({ host, api }) => {
    const editor = page.locator(".prompt-box [role=textbox]").first();
    const option = page.getByText(":briefing", { exact: true }).first();
    await editor.click();
    await editor.pressSequentially(":brief");
    await host.rpcCall("skill.install", globalSkill);
    await expect(option).toBeVisible({ timeout: 4000 });
    await host.rpcCall("skill.toggle", {
      id: globalSkill.id,
      scope: "global",
      enabled: false,
    });
    await expect(option).toBeHidden({ timeout: 4000 });
    await editor.fill("");
    await openExtra(page,"rover");
    await editor.click();
    await editor.pressSequentially(":brief");
    await host.rpcCall("skill.toggle", {
      id: globalSkill.id,
      scope: "global",
      enabled: true,
    });
    await expect(option).toBeVisible({ timeout: 4000 });
    await editor.press("Escape");
    await page.getByRole("tab", { name: /Context Hub/ }).click();
    await page.getByRole("button", { name: "Browse skills and tools" }).click();
    const panel = page.getByRole("region", { name: "Skills & tool catalog" });
    await panel.getByRole("button", { name: "Skills", exact: true }).click();
    const skillName = panel.getByText("briefing", { exact: true });
    await expect(skillName).toBeVisible();
    await host.rpcCall("skill.toggle", {
      id: globalSkill.id,
      scope: "global",
      enabled: false,
    });
    await expect(skillName).toBeHidden({ timeout: 4000 });
    expect(api.requests).toHaveLength(0);
  });
});

test("109 · a malformed frame is rejected before dispatch and the same stdio connection still serves a valid scoped call", async ({
  page,
}) => {
  await withChat(page, async ({ host, threadId }) => {
    const { thread } = await host.rpcCall<RpcResult<"thread.get">>(
      "thread.get",
      { threadId },
    );
    const params = { name: "read_diff_comments", arguments: {} };
    const rows = await mcpExchange(
      host,
      threadId,
      thread.worktreeId,
      [
        "not-json",
        JSON.stringify({ id: 7, method: "tools/call", params }),
        JSON.stringify({
          jsonrpc: "2.0",
          id: [],
          method: "tools/call",
          params,
        }),
        JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
        JSON.stringify({ jsonrpc: "2.0", id: "health", method: "ping" }),
        JSON.stringify({
          jsonrpc: "2.0",
          id: 8,
          method: "tools/call",
          params: { name: "swarm_board_read" },
        }),
        JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/call", params }),
      ],
      true,
    );
    expect(rows).toMatchObject([
      { id: null, error: { code: -32700 } },
      { id: null, error: { code: -32600 } },
      { id: null, error: { code: -32600 } },
      { id: "health", result: {} },
      {
        id: 8,
        result: {
          isError: true,
          content: [{ text: "tool unavailable in a read-only turn" }],
        },
      },
      { id: 9, result: { isError: false } },
    ]);
  });
});
