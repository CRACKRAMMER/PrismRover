import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { startFakeLlmServer } from "../fixtures/fakeLlmServer";
import { createTempGitRepo } from "../fixtures/gitRepo";
import { startIsolatedProverd } from "../fixtures/proverd";
import {
  attachBrowserErrorCollector,
  seedLiveConnection,
  startWebPreview,
} from "../fixtures/webServer";

test("79 · sidebar, picker, board draft and command target stay on the same swarm", async ({
  page,
}, testInfo) => {
  const web = await startWebPreview();
  const daemon = await startIsolatedProverd();
  const llm = await startFakeLlmServer();
  const errors = attachBrowserErrorCollector(page);
  try {
    const repo = await createTempGitRepo(daemon.home, "collaboration");
    await daemon.rpcCall("repo.add", { path: repo.path });
    const { worktrees } = await daemon.rpcCall<{ worktrees: { id: string }[] }>(
      "worktree.list",
    );
    const { profile } = await daemon.rpcCall<{ profile: { id: string } }>(
      "provider.upsertProfile",
      {
        name: "Board test",
        protocol: "openai_compat",
        baseUrl: llm.baseUrl,
        apiKey: "fake-key",
        model: "test",
      },
    );
    const ids: Record<string, string> = {};
    for (const name of ["orange", "purple"]) {
      const { swarm } = await daemon.rpcCall<{
        swarm: { session: { id: string } };
      }>("swarm.create", {
        title: name + " group",
        goal: name + " report",
        baseWorktreeId: worktrees[0].id,
        coordinator: {
          name: "lead",
          role: "Lead",
          provider: "api",
          profileId: profile.id,
          model: "test",
          policy: "auto",
        },
        members: [
          {
            name,
            role: "Reader",
            provider: "api",
            profileId: profile.id,
            model: "test",
            policy: "auto",
            workspaceMode: "inherit",
          },
        ],
      });
      ids[name] = swarm.session.id;
    }
    const readBoard = async (name: string) =>
      (
        await daemon.rpcCall<{ swarm: { board: { text: string }[] } }>(
          "swarm.get",
          { swarmId: ids[name] },
        )
      ).swarm.board.map((r) => r.text);
    const publish = (text: string) =>
      daemon.rpcCall("swarm.post", { swarmId: ids.orange, text });
    for (let i = 0; i < 18; i++) await publish("Board entry " + i + ".");
    await seedLiveConnection(page, {
      localHttpUrl: daemon.runtime.localHttpUrl,
      authToken: daemon.token,
      locale: "en",
    });
    await page.goto(web.url);
    const nav = page.getByTestId("nav-automations");
    await nav.click();
    const history = page.getByTestId("run-history");
    const pane = page.getByTestId("swarm-workspace");
    const input = page.getByTestId("swarm-board-input");
    const choose = async (name: string) => {
      await page.getByTestId("automations-subtab-runs").click();
      await history.getByText(name + " group", { exact: true }).click();
      await expect(page.getByTestId("swarm-member-" + name)).toBeVisible({
        timeout: 3000,
      });
      await expect(pane).toContainText(name + " report");
    };
    await choose("purple");
    await input.fill("unposted purple instructions");
    await choose("orange");
    await expect(input).toHaveValue("");
    const latest = pane.getByText("Board entry 17.", { exact: true });
    await expect(latest).toBeInViewport();
    const feed = page.getByTestId("swarm-feed");
    await feed.evaluate((el) => (el.scrollTop = 0));
    await expect(
      pane.getByText("Board entry 0.", { exact: true }),
    ).toBeInViewport();
    await publish("Live update from another device.");
    const follow = pane.getByRole("button", { name: "Latest posts" });
    await expect(follow).toBeVisible();
    await expect(latest).not.toBeInViewport();
    await follow.click();
    await expect(
      pane.getByText("Live update from another device.", { exact: true }),
    ).toBeInViewport();
    await input.fill("publish to orange only");
    await page.getByTestId("swarm-board-send").click();
    await expect
      .poll(() => readBoard("orange"))
      .toContain("publish to orange only");
    expect(await readBoard("purple")).not.toContain("publish to orange only");
    await expect(nav.locator("span").last()).toHaveText("Orchestration");
    expect(
      await nav
        .locator("span")
        .last()
        .evaluate((el) => el.scrollWidth <= el.clientWidth),
    ).toBe(true);
    await expect(pane.locator("select")).toHaveCount(0);
    const picker = pane.getByRole("button", {
      name: "Select Swarm session · orange group (Active)",
      exact: true,
    });
    await picker.click();
    await page.getByRole("option", { name: /purple group/ }).click();
    await expect(pane.getByRole("button", {
      name: "Select Swarm session · purple group (Active)", exact: true,
    })).toBeVisible();
    await expect(input).toHaveValue("unposted purple instructions");
    await page.getByTestId("orchestration-new").click();
    await page.getByTestId("create-swarm").click();
    const form = page.getByTestId("swarm-create-form");
    await form.getByRole("button",{name:/Coordinator · @lead/}).click();
    await expect(form.locator("select")).toHaveCount(0);
    await form
      .getByRole("button", { name: "Assistant · API", exact: true })
      .first()
      .click();
    await expect(page.getByRole("listbox")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("listbox")).toHaveCount(0);
    await page.getByRole("button",{name:"Back to list"}).click();
    await page.setViewportSize({ width: 390, height: 780 });
    await expect(input).toBeInViewport();
    const sections = page.getByRole("navigation", { name: "Swarm sections" });
    await sections.getByRole("button", { name: /Members/ }).click();
    await expect(page.getByTestId("swarm-member-purple")).toBeInViewport();
    await sections.getByRole("button", { name: /Merge/ }).click();
    await expect(page.getByTestId("swarm-merge-queue")).toBeInViewport();
    await sections.getByRole("button", { name: /Board/ }).click();
    await expect(input).toHaveValue("unposted purple instructions");
    expect(
      await pane.evaluate((el) => el.scrollWidth - el.clientWidth),
    ).toBeLessThan(2);
    if (process.env.PRISM_EVIDENCE)
      await page.screenshot({
        path: join(process.env.PRISM_EVIDENCE, "mobile-board.png"),
      });
    const postKind = pane.getByRole("button", { name: "Post kind" });
    await expect(postKind).toBeVisible();
    expect(
      await postKind
        .locator("span")
        .first()
        .evaluate((el) => el.scrollWidth <= el.clientWidth),
    ).toBe(true);
    const stop = page.getByTestId("swarm-abort-btn");
    await stop.click();
    const confirmation = page.getByTestId("swarm-confirm-stop");
    await expect(confirmation).toContainText("purple group");
    await confirmation.getByRole("button", { name: "Cancel" }).click();
    await expect(confirmation).toHaveCount(0);
    await expect(input).toHaveValue("unposted purple instructions");
    await stop.click();
    await confirmation.getByRole("button", { name: "Stop this swarm" }).click();
    await expect(stop).toBeDisabled();
    await expect(
      daemon.rpcCall("swarm.pause", { swarmId: ids.purple }),
    ).rejects.toThrow();
    await expect(
      daemon.rpcCall("swarm.resume", { swarmId: ids.purple }),
    ).rejects.toThrow();
    expect(await readBoard("purple")).not.toContain(
      "unposted purple instructions",
    );
    errors.assertClean();
  } finally {
    await llm.close();
    await daemon.cleanup(testInfo);
    await web.close();
  }
});
