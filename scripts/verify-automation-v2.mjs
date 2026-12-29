// Live end-to-end verification for Browser Use v2 & Computer Use v2 (Isolated Virtual Display).
import { fixtureEnv, shutdownFixture } from "./automation-fixture.mjs";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile, mkdir, symlink, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const [host, engine] = process.argv.slice(2).map((p) => resolve(p));
const home = await mkdtemp(join(tmpdir(), "rover-v2-auto-"));
const env = fixtureEnv(home);
const apiServer = createServer((req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, GET, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  if (req.method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return;
  }
  res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify({ status: "API_CROSS_PORT_OK" }));
});

const appServer = createServer((req, res) => {
  const apiPort = apiServer.address().port;
  res.setHeader("Content-Type", "text/html");
  if (req.url === "/frame") {
    res.end("<p>Embedded preview frame</p>");
    return;
  }
  res.end(`<!doctype html>
  <html><head><meta name="viewport" content="width=device-width,initial-scale=1"><title>Design Token Workbench</title></head>
  <body style="margin:0;padding:24px;font-family:sans-serif">
    <h1>Design Token Inspector</h1>
    <iframe src="/frame" width="220" height="40"></iframe>
    <button id="go" style="position:fixed;left:40px;top:140px;width:180px;height:48px"
      onclick="fetch('http://127.0.0.1:${apiPort}/api/ping',{method:'POST'}).then(r=>r.json()).then(d=>{document.getElementById('out').textContent=d.status})">
      Call Cross-Port API
    </button>
    <p id="out">IDLE</p>
  </body></html>`);
});

const children = [];
const sockets = [];

async function waitForDaemon(child) {
  for (let i = 0; i < 150; i++) {
    assert.equal(child.exitCode, null, "proverd exited unexpectedly");
    try {
      const rt = JSON.parse(await readFile(join(home, "daemon.json"), "utf8"));
      if (rt.pid === child.pid) return rt;
    } catch (e) {
      if (e.code !== "ENOENT") throw e;
    }
    await delay(100);
  }
  throw new Error("proverd startup timeout");
}

async function connect(rt) {
  const u = new URL(rt.localWsUrl);
  u.searchParams.set("token", rt.authToken);
  const ws = new WebSocket(u);
  sockets.push(ws);
  await once(ws, "open", { signal: AbortSignal.timeout(5000) });
  let seq = 0;
  return (method, params = {}) =>
    new Promise((ok, fail) => {
      const id = ++seq;
      const timer = setTimeout(() => fail(Error("timeout " + method)), 30000);
      const onMsg = ({ data }) => {
        const msg = JSON.parse(data);
        if (msg.id !== id) return;
        clearTimeout(timer);
        ws.removeEventListener("message", onMsg);
        if (msg.error) fail(Error(msg.error.message));
        else ok(msg.result);
      };
      ws.addEventListener("message", onMsg);
      ws.send(JSON.stringify({ id, method, params, jsonrpc: "2.0" }));
    });
}

try {
  apiServer.listen(0, "127.0.0.1");
  appServer.listen(0, "127.0.0.1");
  await Promise.all([once(apiServer, "listening"), once(appServer, "listening")]);

  const daemon = spawn(host, ["--direct-only", "--listen", "127.0.0.1:0"], {
    env,
    cwd: home,
    stdio: "ignore",
  });
  children.push(daemon);
  const rt = await waitForDaemon(daemon);
  const call = await connect(rt);

  const eng = spawn(engine, [rt.instanceId, join(home, "daemon.json")], {
    cwd: home,
    env,
    stdio: "inherit",
  });
  children.push(eng);

  for (let i = 0; i < 60; i++) {
    const st = await call("engine.status");
    if (st.core?.build) break;
    await delay(100);
  }

  const run = (op, params = {}) => call("automation.run", { op, ...params });

  // 1. Capabilities check
  const caps = await run("capabilities");
  assert.equal(caps.browser, true, "Chromium/Chrome should be detected");
  assert.equal(caps.desktop?.isolatedVirtualDisplay, true, "Isolated Virtual Display should be detected");
  console.log("PASS capabilities:", JSON.stringify({ browser: caps.browser, desktop: caps.desktop }));

  // 2. Standalone SSRF guard
  for (const bad of [
    "file:///etc/passwd",
    "chrome://settings",
    "http://169.254.169.254/latest/meta-data/",
    "http://127.0.0.1:7420/ws",
  ]) {
    await assert.rejects(
      run("start", { kind: "browser", mode: "standalone", url: bad }),
      `SSRF URL ${bad} must be blocked`,
    );
  }
  console.log("PASS Browser v2 Standalone SSRF guard");

  // 3. Browser Use v2 Dev mode: iframe + "token" text NOT falsely redacted + cross-port API + coordinate virtual cursor click
  const appUrl = `http://127.0.0.1:${appServer.address().port}`;
  const startProfile = profile=>run("start",{kind:"browser",mode:"dev",profile,url:appUrl});
  const paths = join(env.XDG_DATA_HOME,"prism-rover","browser-profiles");
  const foreign = join(home,"outside-preview");
  await mkdir(paths,{recursive:true,mode:0o700});
  await mkdir(foreign,{mode:0o700});
  await symlink(foreign,join(paths,"linked"));
  for (const invalid of ["../default"," a ","a.b","x".repeat(41),"linked"]) {
    await assert.rejects(startProfile(invalid),/profile|directory|private/i);
  }
  assert.deepEqual(await readdir(foreign),[]);
  assert(!(await run("capabilities")).browserProfiles.includes("linked"));
  const bSnap = await run("start", {
    kind: "browser",
    mode: "dev",
    profile: "v2-test-profile",
    url: appUrl,
    width: 1280,
    height: 800,
  });
  assert.equal(bSnap.sensitive, false, "iframe and 'Design Token' prose must NOT false-trigger sensitive blackout");
  assert.equal(bSnap.mode, "dev");
  assert.equal(bSnap.profile, "v2-test-profile");

  // Click button at fixed pixel coordinates (130, 164) using true CDP Input.dispatchMouseEvent!
  const clicked = await run("click", { x: 130, y: 164, button: "left", clickCount: 1 });
  assert.equal(clicked.cursor.x, 130);
  assert.equal(clicked.cursor.y, 164);
  // Wait briefly for cross-port fetch response to render
  await run("wait_for", { text: "API_CROSS_PORT_OK", timeoutMs: 4000 });
  const checked = await run("assert", { text: "API_CROSS_PORT_OK" });
  assert.equal(checked.passed, true, "Cross-port localhost fetch triggered by virtual cursor click must succeed");

  // Responsive viewport resize + visual_snapshot
  const mobile = await run("set_viewport", { width: 390, height: 844 });
  assert.equal(mobile.viewport.width, 390);
  const vsnap = await run("visual_snapshot");
  assert(vsnap.imageBase64 && vsnap.imageBase64.length > 200);
  await run("stop");
  assert((await run("capabilities")).browserProfiles.includes("v2-test-profile"));
  assert.equal((await startProfile("v2-test-profile")).profile, "v2-test-profile");
  await run("stop");
  console.log("PASS private profiles reject aliases and linked directories, release on stop");
  console.log("PASS Browser Use v2 (multi-port Dev, no false redaction, virtual cursor click, viewport resize, visual snapshot)");

  // 4. Computer Use v2: Isolated Virtual Display (zero interference with physical desktop!)
  const sentinel = join(home, "virtual-clicked.txt");
  const gtkScript = join(home, "virtual_app.py");
  const gtkProgress = join(home, "gtk-progress.txt");
  const showWindow = join(home, "show-window");
  const windowTitle = "PrismRover Virtual App";
  await writeFile(
    gtkScript,
    `
import os, pathlib
os.environ["NO_AT_BRIDGE"] = "1"
progress = pathlib.Path(${JSON.stringify(gtkProgress)})
progress.write_text("loading PyGObject")
import gi
gi.require_version("Gtk", "3.0")
from gi.repository import Gtk, GLib
progress.write_text("connecting to isolated X11")
win = Gtk.Window(title=${JSON.stringify(windowTitle)})
win.set_default_size(640, 480)
win.move(0, 0)
btn = Gtk.Button(label="Virtual Click Target")
def on_click(b):
    b.set_label("VIRTUAL_CLICK_OK")
    win.set_title("Virtual Click Confirmed")
    pathlib.Path(${JSON.stringify(sentinel)}).write_text("CLICKED_IN_ISOLATED_DISPLAY")
btn.connect("clicked", on_click)
win.add(btn)
progress.write_text("waiting for first snapshot")
def show_when_ready():
    if not pathlib.Path(${JSON.stringify(showWindow)}).exists():
        return True
    win.show_all()
    progress.write_text("window shown")
    return False
GLib.timeout_add(50, show_when_ready)
Gtk.main()
`,
  );

  const firstFrame = await run("start", {
    kind: "computer",
    desktopMode: "isolated",
    command: "/usr/bin/python3",
    args: [gtkScript],
    width: 640,
    height: 480,
  });
  assert.equal(firstFrame.isolated, true);
  const findWindow = (frame) => frame.items.find((item) => item.label === windowTitle);
  // Deliberately map the window *after* start returns. The first frame is
  // allowed to be empty, especially with cold font caches on CI runners.
  assert.equal(findWindow(firstFrame), undefined);
  await writeFile(showWindow, "show");
  const deadline = performance.now() + 12_000;
  let vSnap;
  let targetWin;
  do {
    await delay(150);
    vSnap = await run("visual_snapshot");
    assert.equal(vSnap.isolated, true);
    assert.equal(vSnap.display, firstFrame.display);
    targetWin = findWindow(vSnap);
  } while (!targetWin && performance.now() < deadline);
  if (!targetWin) {
    const phase = await readFile(gtkProgress, "utf8").catch(() => "before Python startup");
    assert.fail(`Isolated GTK3 window did not appear (last phase: ${phase})`);
  }
  assert.equal(vSnap.imageFormat, "png");
  const pngBytes = Buffer.from(vSnap.image, "base64");
  assert.deepEqual(
    [...pngBytes.subarray(0, 8)],
    [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
    "Virtual display screenshot must be a valid PNG",
  );

  // Click exactly once, only on the expected isolated test window.
  const afterClick = await run("click", { x: targetWin.cx, y: targetWin.cy, button: "left", clickCount: 1 });
  let marker = "";
  for (let i = 0; i < 20; i++) {
    try {
      marker = await readFile(sentinel, "utf8");
      break;
    } catch {
      await delay(100);
    }
  }
  assert.equal(marker, "CLICKED_IN_ISOLATED_DISPLAY", "GTK3 button inside isolated virtual display MUST receive XTEST click!");
  assert(afterClick.image && afterClick.image.length > 200);
  await run("stop");
  console.log("PASS Computer Use v2 virtual display (XTEST click, PNG virtual cursor, clean teardown)");
} finally {
  await shutdownFixture(children, sockets, apiServer, appServer);
  await rm(home, { recursive: true, force: true });
}
