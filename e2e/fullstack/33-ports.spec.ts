import { test, expect, type Page } from "@playwright/test";
import { createServer } from "node:http";
import { join } from "node:path";
import { withChat } from "../fixtures/chat";
import { pairDevice } from "../fixtures/proverd";
import { startBrowserEngine } from "../fixtures/browserEngine";
import {
  seedLiveConnection,
  attachBrowserErrorCollector,
} from "../fixtures/webServer";

const button = (page: Page, name: string) =>
  page.getByRole("button", { name, exact: true });
const open = async (page: Page) => {
  await button(page, "Browser").first().click();
  await button(page, "Manage ports").click();
  await expect(page.locator(".port-list")).toBeVisible();
};

test("33 · register an actual service, reload it in its own tab, close the view and stop forwarding separately", async ({
  page,
}) => {
  await withChat(page, async ({ host }) => {
    let visits = 0;
    const requests: string[] = [];
    const server = createServer((req, res) => {
      requests.push(req.url + " " + (req.headers.referer || ""));
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end("<h2>Preview " + ++visits + "</h2><input placeholder='Note'>");
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    try {
      const info = server.address();
      if (!info || typeof info === "string") throw Error("port missing");
      const port = info.port;
      await open(page);
      await button(page, "Forward Port").click();
      const field = page.getByLabel("Service port", { exact: true });
      await field.fill("65537");
      await expect(button(page, "Open preview")).toBeDisabled();
      await field.fill(String(port));
      await page.getByLabel("Service name").fill("Dashboard");
      if (process.env.PRISM_EVIDENCE)
        await page.screenshot({
          path: join(process.env.PRISM_EVIDENCE, "port-add.png"),
        });
      await button(page, "Open preview").click();
      const pane = page.locator(".port-preview");
      const frame = pane.frameLocator("iframe");
      await expect(frame.getByText("Preview 1")).toBeVisible();
      await expect(pane.locator("iframe")).toHaveAttribute(
        "src",
        "http://127.0.0.1:" + port + "/",
      );
      await frame.getByPlaceholder("Note").fill("keep");
      await button(page, "Browser").first().click();
      await expect(page.getByRole("textbox",{name:"Browser address"})).toBeEnabled();
      await button(page, "Dashboard").first().click();
      await expect(frame.getByPlaceholder("Note")).toHaveValue("keep");
      await button(page, "Reload preview").click();
      await expect(frame.getByText("Preview 2")).toBeVisible();
      expect(requests).toEqual(["/ ", "/ "]);
      const rows = async () =>
        (await host.rpcCall<{ forwards: { proxyUrl: string }[] }>("port.list"))
          .forwards;
      await button(page, "Close Dashboard").click();
      const list = await rows();
      expect(list).toHaveLength(1);
      expect(list[0].proxyUrl).not.toContain("?");
      if (!(await page.locator(".port-list").isVisible()))
        await page.getByRole("button",{name:/^Ports\s+1$/}).click();
      await button(page, "Stop forwarding Dashboard").click();
      await button(page, "Cancel").click();
      expect(await rows()).toHaveLength(1);
      await button(page, "Stop forwarding Dashboard").click();
      await button(page, "Stop forwarding").click();
      await expect.poll(rows).toEqual([]);
      await expect(page.locator(".port-list")).toContainText("No services yet");
      expect(server.listening).toBe(true);
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

test("33 · peer receives explicit shared preview only and navigates on the host, never on the companion device", async ({
  page,
  browser,
}) => {
  await withChat(page, async ({ host }) => {
    const companion = await pairDevice(host, "Companion");
    const engine = await startBrowserEngine(host);
    const remote = await browser.newPage({
      viewport: { width: 1100, height: 860 },
    });
    const errors = attachBrowserErrorCollector(remote);
    const {
      worktrees: [wt],
    } = await host.rpcCall<{ worktrees: { id: string }[] }>("worktree.list");
    const listener = createServer();
    await new Promise<void>((resolve) =>
      listener.listen(0, "127.0.0.1", resolve),
    );
    try {
      const info = listener.address();
      if (!info || typeof info === "string") throw Error("port missing");
      const args = { worktreeId: wt.id, remotePort: info.port };
      await host.rpcCall("port.forward", { ...args, label: "Private name" });
      await expect(companion.call("port.forward", args)).rejects.toThrow();
      await seedLiveConnection(remote, {
        localHttpUrl: host.runtime.localHttpUrl,
        authToken: companion.token,
        locale: "en",
      });
      await remote.goto(new URL(page.url()).origin);
      await remote
        .locator(".session-row")
        .getByText("Interaction tests", { exact: true })
        .click();
      await open(remote);
      await expect(remote.locator(".port-list")).not.toContainText(
        "Private name",
      );
      await expect(button(remote, "Forward Port")).toHaveCount(0);
      await remote.setViewportSize({ width: 390, height: 800 });
      const result = await host.rpcCall<{ forward: { id: string } }>(
        "port.forward",
        { ...args, shareWithDevices: true, label: "Shared service" },
      );
      await expect
        .poll(async () => JSON.stringify(await companion.call("port.list", {})))
        .toContain("Shared service");
      await expect(remote.locator(".port-list")).toContainText(
        "Shared service",
      );
      await expect(remote.locator(".port-list")).not.toContainText(
        "Private name",
      );
      if (process.env.PRISM_EVIDENCE)
        await remote.screenshot({
          path: join(process.env.PRISM_EVIDENCE, "port-peer.png"),
        });
      await remote.locator(".port-row").click();
      await expect
        .poll(() => engine.page.url)
        .toBe("http://127.0.0.1:" + info.port + "/");
      await expect(remote.locator(".web-page iframe")).toHaveCount(0);
      await expect(remote.getByTitle("Open in system browser")).toHaveCount(0);
      await host.rpcCall("port.unforward", { id: result.forward.id });
      expect(await companion.call("port.list", {})).toEqual({ forwards: [] });
      errors.assertClean();
    } finally {
      engine.close();
      await remote.close();
      listener.closeAllConnections();
      await new Promise((resolve) => listener.close(resolve));
    }
  });
});
