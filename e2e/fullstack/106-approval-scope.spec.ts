import { expect, test } from "@playwright/test";
import type { RpcResult } from "../../packages/protocol/schema";
import { withChat } from "../fixtures/chat";
import { pairDevice, type IsolatedProverd } from "../fixtures/proverd";
import {
  attachBrowserErrorCollector,
  seedLiveConnection,
} from "../fixtures/webServer";

const marker = "review-only-line";
const request = (host: IsolatedProverd, threadId: string) =>
  host
    .rpcCall("permission.request", {
      threadId,
      toolName: "Edit",
      input: { path: "src/" + marker + ".txt" },
      reason: "Confirm " + marker,
    })
    .catch(() => null);
async function wait(host: IsolatedProverd, threadId: string) {
  const read = async () =>
    (
      await host.rpcCall<RpcResult<"permission.list">>("permission.list", {
        threadId,
      })
    ).permissions;
  await expect.poll(async () => (await read()).length).toBe(1);
  const [p] = await read();
  expect(p.filePath).toContain(marker);
  expect(p.single).not.toBe(true);
  return p;
}
test("106 · a companion may decide once but cannot persist approval", async ({
  page,
}) => {
  await withChat(page, async ({ host, threadId }) => {
    const companion = await pairDevice(host, "Controller");
    const waiting = request(host, threadId);
    const { id } = await wait(host, threadId);
    const resolve = (decision: string) =>
      companion.call("permission.resolve", { permissionId: id, decision });
    await expect(resolve("allow_always")).rejects.toThrow(
      /one.time|once|host/i,
    );
    expect((await wait(host, threadId)).id).toBe(id);
    await resolve("allow_once");
    await expect(waiting).resolves.toMatchObject({ allowed: true });
    const second = request(host, threadId);
    const next = await wait(host, threadId);
    expect(next.id).not.toBe(id);
    await host.rpcCall("permission.resolve", {
      permissionId: next.id,
      decision: "deny",
    });
    await expect(second).resolves.toMatchObject({ allowed: false });
  });
});

test("106 · read-only companions receive approval metadata only in snapshots, fanout, and replay", async ({
  page,
  browser,
}) => {
  await withChat(page, async ({ host, threadId }) => {
    const viewer = await pairDevice(host, "Observer", "view");
    const controller = await pairDevice(host, "Controller");
    const peer = await browser.newPage();
    const errors = attachBrowserErrorCollector(peer);
    try {
      let pushes = 0,
        leaked = false;
      await peer.routeWebSocket(/^ws:\/\/127\.0\.0\.1:/, (client) => {
        const server = client.connectToServer();
        server.onMessage((chunk) => {
          const data = JSON.parse(chunk.toString());
          if (data.method === "permission.requested") pushes++;
          if (chunk.toString().includes(marker)) leaked = true;
          client.send(chunk);
        });
      });
      await seedLiveConnection(peer, {
        localHttpUrl: host.runtime.localHttpUrl,
        authToken: viewer.token,
        locale: "en",
      });
      await peer.goto(new URL(page.url()).origin);
      await peer
        .locator(".session-row")
        .getByText("Interaction tests", { exact: true })
        .click();
      const hello = { clientName: "approval-tests", clientVersion: "test" };
      const { latestEventId } = await viewer.call<RpcResult<"sync.hello">>(
        "sync.hello",
        hello,
      );
      const waiting = request(host, threadId);
      const { id } = await wait(host, threadId);
      const args = { threadId, status: "pending" };
      await expect.poll(() => pushes).toBe(1);
      const list = await viewer.call<RpcResult<"permission.list">>(
        "permission.list",
        args,
      );
      const details = await controller.call<RpcResult<"permission.list">>(
        "permission.list",
        args,
      );
      const replay = await viewer.call<RpcResult<"sync.replay">>(
        "sync.replay",
        { lastEventId: latestEventId },
      );
      const missed = await viewer.call<RpcResult<"sync.hello">>("sync.hello", {
        ...hello,
        lastEventId: latestEventId,
      });
      const requestEvent = (ev: { method: string }) =>
        ev.method === "permission.requested";
      expect(replay.events.some(requestEvent)).toBeTruthy();
      expect(missed.missedEvents.some(requestEvent)).toBeTruthy();
      for (const snapshot of [
        list,
        await viewer.call("thread.get", { threadId }),
        await viewer.call("needsYou.list"),
        replay,
        missed,
      ])
        expect(JSON.stringify(snapshot)).not.toContain(marker);
      expect(list.permissions[0]).toMatchObject({
        id,
        status: "pending",
        redacted: true,
      });
      expect(details.permissions[0]).toMatchObject({
        id,
        filePath: "src/" + marker + ".txt",
        single: true,
      });
      expect(leaked).toBeFalsy();
      await expect(peer.locator("body")).not.toContainText(marker);
      await expect(
        peer.getByText("Details are only available to an approver."),
      ).toBeVisible();
      await expect(
        peer.getByRole("button", { name: /Allow once/i }),
      ).toHaveCount(0);
      await host.rpcCall("permission.resolve", {
        permissionId: id,
        decision: "deny",
        reason: marker,
      });
      await waiting;
      await expect(peer.locator(".decision-history")).toContainText("Denied");
      for (const client of [viewer, controller]) {
        const res = await client.call("permission.list", {
          threadId,
          status: "all",
        });
        expect(JSON.stringify(res)).not.toContain(marker);
        expect(
          JSON.stringify(
            await client.call("sync.replay", { lastEventId: latestEventId }),
          ),
        ).not.toContain(marker);
      }
      expect(leaked).toBeFalsy();
      errors.assertClean();
    } finally {
      await peer.close();
    }
  });
});
test("106 · in-place access changes replace the disclosure and never leave a reusable grant", async ({
  page,
  browser,
}) => {
  await withChat(page, async ({ host, threadId }) => {
    const peer = await pairDevice(host, "Controller");
    const screen = await browser.newPage();
    let delay = false;
    let release: (() => void) | undefined;
    await screen.routeWebSocket(/^ws:\/\/127\.0\.0\.1:/, (client) => {
      const server = client.connectToServer();
      server.onMessage((chunk) => {
        const msg = JSON.parse(chunk.toString());
        if (
          delay &&
          msg.result?.permissions?.some((p: { filePath?: string }) =>
            p.filePath?.includes(marker),
          )
        ) {
          delay = false;
          release = () => client.send(chunk);
        } else client.send(chunk);
      });
    });
    try {
      await seedLiveConnection(screen, {
        localHttpUrl: host.runtime.localHttpUrl,
        authToken: peer.token,
        locale: "en",
      });
      await screen.goto(new URL(page.url()).origin);
      await screen
        .locator(".session-row")
        .getByText("Interaction tests", { exact: true })
        .click();
      const waiting = request(host, threadId);
      await wait(host, threadId);
      const card = screen.locator(".decision-card");
      await expect(card).toContainText(marker);
      await expect(
        card.getByRole("button", { name: /same action|allow in this chat/i }),
      ).toHaveCount(0);
      delay = true;
      await screen.evaluate(() =>
        document.dispatchEvent(new Event("visibilitychange")),
      );
      await expect.poll(() => !!release).toBe(true);
      await host.rpcCall("device.setAccess", { id: peer.id, access: "view" });
      await expect(card).toContainText(
        "Details are only available to an approver.",
      );
      release!();
      await screen.evaluate(
        () =>
          new Promise<void>((done) =>
            requestAnimationFrame(() => requestAnimationFrame(() => done())),
          ),
      );
      await expect(screen.locator("body")).not.toContainText(marker);
      await host.rpcCall("device.setAccess", {
        id: peer.id,
        access: "control",
      });
      await expect(card).toContainText(marker);
      await card.getByRole("button", { name: /allow once/i }).click();
      await expect(waiting).resolves.toMatchObject({ allowed: true });
    } finally {
      await screen.close();
    }
  });
});
