import { expect, test } from "@playwright/test";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { createInterface } from "node:readline";
import { join, resolve } from "node:path";
import { once } from "node:events";
import { withChat } from "../fixtures/chat";
import { pairDevice } from "../fixtures/proverd";
import type { PtySession } from "../../packages/protocol/schema";

let binary: string;
test.beforeAll(async () => {
  test.setTimeout(420000);
  const { stdout } = await promisify(execFile)(
    "cargo",
    [
      "build",
      "--offline",
      "--release",
      "--locked",
      "-p",
      "rover-ssh",
      "--example",
      "fake_ssh",
      "--message-format=json",
    ],
    {
      cwd: resolve(__dirname, "../.."),
      maxBuffer: 16 * 1024 * 1024,
    },
  );
  binary = stdout
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
    .find((e) => e.target?.name === "fake_ssh" && e.executable)?.executable;
  expect(binary).toBeTruthy();
});

test("32 · verify host before auth, interactive remote PTY, lease, peer isolation and exit after EOF", async ({
  page,
}) => {
  await withChat(page, async ({ host }) => {
    const child = spawn(binary, [], {
      cwd: host.home,
      env: { HOME: host.home, USERPROFILE: host.home },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let auth = "";
    child.stderr.on("data", (chunk) => {
      auth += chunk;
    });
    const stopped = once(child, "exit");
    const lines = createInterface({ input: child.stdout });
    try {
      const [line] = await Promise.race([
        once(lines, "line"),
        stopped.then(() => {
          throw new Error("SSH fixture did not start");
        }),
      ]);
      const { port, fingerprint } = JSON.parse(line);
      const sessions = async () =>
        (await host.rpcCall<{ sessions: PtySession[] }>("pty.list")).sessions;
      const targets = async () =>
        (await host.rpcCall<{ targets: unknown[] }>("ssh.listTargets")).targets;
      const peer = await pairDevice(host, "companion");
      await page.keyboard.press("Control+k");
      const modal = page.locator("dialog[open]");
      await modal.getByText("Add Node", { exact: true }).first().click();
      await modal.getByRole("button", { name: "SSH", exact: true }).click();
      await modal.getByLabel("Hostname / IP").fill("127.0.0.1");
      await modal.getByLabel("User", { exact: true }).fill("tester");
      await modal.getByLabel("Port", { exact: true }).fill(String(port));
      await modal.getByLabel("Identity File").fill("~/test_ssh_identity");
      const submit = modal.getByRole("button", {
        name: "Connect",
        exact: true,
      });
      await submit.click();
      const trust = modal.getByRole("button", { name: "Trust matching key" });
      await expect(modal.getByText(fingerprint, { exact: true })).toBeVisible();
      await modal.getByRole("button", { name: "Back", exact: true }).click();
      expect(auth).not.toContain("authentication");
      expect(await sessions()).toHaveLength(0);
      expect(await targets()).toHaveLength(0);
      await submit.click();
      await trust.click();
      await expect(modal).toHaveCount(0);
      await expect(page.getByText("In control", { exact: true })).toBeVisible();
      const screen = page.locator(".xterm-rows").first();
      await expect(screen).toContainText("REMOTE READY");
      expect(auth.split("authentication")).toHaveLength(2);
      const [remote] = await sessions();
      expect(remote).toMatchObject({
        shell: "ssh://127.0.0.1",
        status: "running",
      });
      expect(await targets()).toMatchObject([
        { id: remote.targetId, status: "online", source: "manual" },
      ]);
      expect(await peer.call("pty.list")).toMatchObject({ sessions: [] });
      for (const method of [
        "pty.attach",
        "pty.takeControl",
        "ssh.connect",
        "ssh.openPty",
      ]) {
        await expect(
          peer.call(method, {
            sessionId: remote.id,
            targetId: remote.targetId,
          }),
        ).rejects.toThrow();
      }
      await expect(
        host.rpcCall("pty.create", { targetId: remote.targetId }),
      ).rejects.toThrow();
      await expect(
        host.rpcCall("ssh.openPty", {
          targetId: remote.targetId,
          connectionId: "stale",
        }),
      ).rejects.toThrow();
      expect(await sessions()).toHaveLength(1);
      await page.locator(".xterm-helper-textarea").first().focus();
      await page.keyboard.type("remote-proof");
      await page.keyboard.press("Enter");
      await expect(screen).toContainText("RECEIVED ON SSH");
      if (process.env.PRISM_EVIDENCE)
        await page.screenshot({
          path: join(process.env.PRISM_EVIDENCE, "ssh-remote.png"),
        });
      await page.keyboard.type("exit");
      await page.keyboard.press("Enter");
      await expect.poll(async () => (await sessions())[0]?.exitCode).toBe(17);
      await expect(page.getByText("Exit 17", { exact: true })).toBeVisible();
      await expect(page.getByText("In control", { exact: true })).toHaveCount(
        0,
      );
      await expect(screen).toContainText("RECEIVED ON SSH");
      await page.getByRole("button", { name: "Close terminal log" }).click();
      await expect(screen).toHaveCount(0);
      await page.keyboard.press("Control+k");
      await modal.getByText("Add Node", { exact: true }).first().click();
      await modal.getByRole("button", { name: "SSH", exact: true }).click();
      await modal.getByLabel("Hostname / IP").fill("127.0.0.1");
      await modal.getByLabel("User", { exact: true }).fill("tester");
      await modal.getByLabel("Port", { exact: true }).fill(String(port));
      await modal.getByLabel("Identity File").fill("~/test_ssh_identity");
      await submit.click();
      await expect(screen).toContainText("REMOTE READY");
      expect(await targets()).toHaveLength(1);
      await page.locator(".xterm-helper-textarea").first().focus();
      await expect(page.getByText("In control", { exact: true })).toBeVisible();
      await page.keyboard.type("logout");
      await page.keyboard.press("Enter");
      await expect
        .poll(async () => (await sessions()).map((s) => s.exitCode).sort(), {
          timeout: 4000,
        })
        .toEqual([0, 17]);
      await expect(screen).toHaveCount(0);
    } finally {
      lines.close();
      child.kill();
      await stopped;
    }
  });
});
