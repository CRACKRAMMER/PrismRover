import { test, expect } from "@playwright/test";
import { join } from "node:path";
import { withChat } from "../fixtures/chat";
import { prepareFakeBinary } from "../fixtures/webServer";
import type { ThreadEvent, Thread } from "../../packages/protocol/schema";

test("57 · Codex foreground activity stays structured, distinct from a proposal and the final answer", async ({
  page,
}) => {
  await withChat(page, async ({ host, create }) => {
    const path = await prepareFakeBinary(host.home, "fakeCodexServer.mjs");
    await host.rpcCall("agent.setCliOverride", { providerId: "codex", path });
    const threadId = await create("Activity fixture", {
      provider: "codex",
      profileId: "",
      policy: "auto",
    });
    const state = async () =>
      (await host.rpcCall<{ thread: Thread }>("thread.get", { threadId }))
        .thread;
    const transcript = async () =>
      (
        await host.rpcCall<{ events: ThreadEvent[] }>("thread.events", {
          threadId,
        })
      ).events;
    await page
      .locator(".session-row")
      .getByText("Activity fixture", { exact: true })
      .click();
    const input = page.locator(".prompt-box [role=textbox]").first();
    await input.fill("STEERING_TEST timeline");
    await input.press("Enter");
    const stream = page.locator(".thread-events");
    await expect(stream).toContainText("Final public reply.");
    await expect.poll(async () => (await state()).status).toBe("idle");
    const rows = await transcript();
    expect(JSON.stringify(rows)).not.toMatch(
      /RAW_PRIVATE_NOTES|OMIT_PATCH_BODY|OMIT_TOOL_ARGS|STALE_PLAN|WRONG_TURN/,
    );
    expect(
      rows
        .filter((e) => e.kind === "assistant_message")
        .map((e) => e.payload.text),
    ).toEqual(["Final **public** reply."]);
    expect(rows.filter((e) => e.kind === "plan")).toHaveLength(2);
    expect(rows.filter((e) => e.kind === "context_compacted")).toHaveLength(1);
    const results = rows.filter((e) => e.kind === "tool_result");
    expect(
      results.map((e) => [e.payload.toolName, e.payload.ok, e.payload.source]),
    ).toEqual([
      ["patch", false, "native"],
      ["exec", false, "native"],
      ["lookup_exports", true, "mcp"],
    ]);
    expect(results[0]?.payload.errorCode).toBe("E_PERMISSION_DENIED");
    expect(results[1]?.payload.durationMs).toBe(45);
    const calls = rows.filter((e) => e.kind === "tool_call");
    expect(calls.map((e) => e.payload.toolName)).toEqual([
      "exec",
      "patch",
      "lookup_exports",
    ]);
    expect(calls[0]?.payload.callId).toEqual(results[1]?.payload.callId);
    await expect(
      stream.getByText("Reading exports.", { exact: true }),
    ).toHaveCount(1);
    await expect(stream.getByText("Codex compacted the context")).toHaveCount(
      1,
    );
    await expect(
      stream.getByText("Inspect the module", { exact: true }),
    ).toHaveCount(1);
    await expect(
      stream.getByText("Test the change", { exact: true }),
    ).toHaveCount(1);
    await expect(stream).toContainText("Compared public interfaces.");
    await expect(stream.locator(".process-summary")).toHaveAttribute(
      "aria-expanded",
      "true",
    );
    const doc = page.getByTestId("plan-document-view");
    await expect(doc).toHaveCount(0);
    await expect(page.getByTestId("prompt-prediction-ghost")).not.toContainText(
      "Plan looks good",
    );
    if (process.env.PRISM_EVIDENCE)
      await page.screenshot({
        path: join(process.env.PRISM_EVIDENCE, "codex-activity.png"),
      });
    await stream.locator(".chat-plan-link").click();
    await expect(doc).toContainText("Progress");
    await expect(doc).not.toContainText("Approve & Execute");
    await input.fill("/plan STEERING_TEST proposal");
    await input.press("Enter");
    await expect(doc).toContainText(
      "Move the module behind a stable interface.",
    );
    const approve = doc.getByRole("button", { name: "Approve & Execute" });
    await expect(approve).toBeEnabled();
    await expect(
      stream.getByText("Final public reply.", { exact: true }),
    ).toHaveCount(2);
    await expect(stream).not.toContainText(
      "Move the module behind a stable interface.",
    );
    // A past plan must not be treated as a standing authorization.
    await input.fill("STEERING_TEST follow");
    await input.press("Enter");
    await expect(stream).toContainText("Fallback completed");
    await expect(doc).toContainText("Implementation proposal");
    await expect(approve).toHaveCount(0);
    if (process.env.PRISM_EVIDENCE)
      await page.screenshot({
        path: join(process.env.PRISM_EVIDENCE, "codex-plan.png"),
      });
  });
});

test("57 · overlapping progress, oversized plan and late provider frames cannot leak into a reply or authorize a plan", async ({
  page,
}) => {
  await withChat(page, async ({ host, create }) => {
    const path = await prepareFakeBinary(host.home, "fakeCodexServer.mjs");
    await host.rpcCall("agent.setCliOverride", { providerId: "codex", path });
    const threadId = await create("Overlap fixture", {
      provider: "codex",
      profileId: "",
      policy: "auto",
    });
    await page
      .locator(".session-row")
      .getByText("Overlap fixture", { exact: true })
      .click();
    const input = page.locator(".prompt-box [role=textbox]").first();
    await input.fill("/plan STEERING_TEST overlap");
    await input.press("Enter");
    const stream = page.locator(".thread-events");
    await expect(stream).toContainText("Final reply with suffix.");
    await expect
      .poll(
        async () =>
          (await host.rpcCall<{ thread: Thread }>("thread.get", { threadId }))
            .thread.status,
      )
      .toBe("idle");
    const { events } = await host.rpcCall<{ events: ThreadEvent[] }>(
      "thread.events",
      { threadId },
    );
    expect(
      events
        .filter((e) => e.kind === "assistant_message")
        .map((e) => e.payload.text),
    ).toEqual(["Final reply **with suffix**."]);
    expect(
      events.filter(
        (e) => e.kind === "reasoning" && e.payload.phase === "agentMessage",
      ),
    ).toHaveLength(10);
    expect(JSON.stringify(events)).not.toMatch(
      /UNSCOPED|INCOMPLETE_PLAN|DROPPED_PROGRESS|MISSING_ID|LATE_APPEND|DUPLICATE/,
    );
    await expect(
      page.getByRole("button", { name: "Approve & Execute" }),
    ).toHaveCount(0);
    await expect(page.locator(".chat-plan-link")).toHaveCount(0);
  });
});

test("57 · Codex MCP media survives mixed text blocks and is safe to inspect, switch and save on a narrow display", async ({
  page,
}) => {
  await withChat(page, async ({ host, create }) => {
    const path = await prepareFakeBinary(host.home, "fakeCodexServer.mjs");
    await host.rpcCall("agent.setCliOverride", { providerId: "codex", path });
    const threadId = await create("Inline gallery", {
      provider: "codex",
      profileId: "",
      policy: "auto",
    });
    await page
      .locator(".session-row")
      .getByText("Inline gallery", { exact: true })
      .click();
    const input = page.locator(".prompt-box [role=textbox]").first();
    await input.fill("STEERING_TEST gallery");
    await input.press("Enter");
    await expect(page.locator(".thread-events")).toContainText(
      "Plots are ready.",
    );
    const { events } = await host.rpcCall<{ events: ThreadEvent[] }>(
      "thread.events",
      { threadId },
    );
    expect(JSON.stringify(events)).not.toMatch(/fixture-private|UNSAFE_FORMAT/);
    const results = events.filter((e) => e.kind === "tool_result");
    expect(results[0]?.payload.output).toContain("hidden");
    expect(results[1]?.payload.output).toBe("Two plot previews");
    expect(results[1]?.payload.media).toHaveLength(2);
    await page.setViewportSize({ width: 390, height: 790 });
    const gallery = page.getByTestId("inline-media-gallery");
    await expect(gallery.getByRole("img")).toHaveCount(2);
    const toggle = gallery.getByRole("button", { name: "2 images" });
    await toggle.click();
    await expect(gallery.getByRole("img")).toHaveCount(0);
    await toggle.click();
    await gallery.getByRole("button", { name: /Inspect image 1/ }).click();
    const viewer = page.locator(".media-viewer");
    await expect(viewer.locator("img")).toHaveAttribute("alt", "Daily");
    await viewer.getByRole("button", { name: "Next image" }).click();
    await expect(viewer.locator("img")).toHaveAttribute("alt", "Weekly.png");
    await expect
      .poll(() =>
        viewer
          .locator("img")
          .evaluate((img: HTMLImageElement) => img.naturalWidth),
      )
      .toBe(1);
    const d = page.waitForEvent("download");
    await viewer.getByRole("link", { name: "Download Weekly.gif" }).click();
    const download = await d;
    expect(download.suggestedFilename()).toBe("Weekly.gif");
    await download.delete();
    await page.keyboard.press("ArrowLeft");
    await expect(viewer.locator("img")).toHaveAttribute("alt", "Daily");
    await page.keyboard.press("Escape");
    await expect(viewer).toHaveCount(0);
    await expect(gallery).toBeVisible();
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(390);
  });
});
