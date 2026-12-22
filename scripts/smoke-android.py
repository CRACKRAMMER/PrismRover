"""Dedicated emulator only. Real pinned WSS to a private direct-only host."""

import argparse
import concurrent.futures
import json
import os
import runpy
import shlex
import ssl
import subprocess
import tempfile
import time
from pathlib import Path

from websockets.sync.client import connect

ui = runpy.run_path(str(Path(__file__).with_name("android-back-test.py")))
shell, tap, nodes, wait_for, find = (
    ui[k] for k in ("shell", "tap", "nodes", "wait_for", "find")
)
app = ui["app"]
serial = ui["serial"]


def setup(directory):
    global root, runtime, ctx
    assert shell("getprop", "ro.kernel.qemu").strip() == "1"
    root = Path(directory)
    runtime = json.loads((root / "data/daemon.json").read_text())
    ctx = ssl.create_default_context(cafile=str(root / "data/dtls_cert.pem"))
    ctx.check_hostname = False


def rpc(method, **params):
    with connect(
        runtime["localWsUrl"],
        ssl=ctx,
        proxy=None,
        open_timeout=5,
        additional_headers={"Authorization": "Bearer " + runtime["authToken"]},
    ) as client:
        client.send(
            json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, "params": params})
        )
        while True:
            result = json.loads(
                client.recv(timeout=180 if method == "permission.request" else 15)
            )
            if result.get("id") == 1:
                if "error" in result:
                    raise RuntimeError(
                        method + " failed: " + str(result["error"].get("message"))
                    )
                return result["result"]


def init_repo():
    repo = root / "mobile-project"
    repo.mkdir(exist_ok=True)

    def git(*args):
        subprocess.run(["git", *args], cwd=repo, check=True, capture_output=True)

    git("init", "-b", "main")
    (repo / "README.md").write_text("Android offline review\n")
    git("add", "README.md")
    git(
        "-c",
        "user.name=Smoke",
        "-c",
        "user.email=smoke@example.invalid",
        "commit",
        "-m",
        "initial",
    )
    rpc("repo.add", path=str(repo))
    wid = rpc("worktree.list")["worktrees"][0]["id"]
    for name in ("Review target", "Current chat"):
        rpc(
            "thread.create",
            worktreeId=wid,
            provider="api",
            title=name,
            policy="request_review",
        )


def exact(*labels):
    return next(
        (n for n in nodes() if n["text"] in labels or n["content-desc"] in labels), None
    )


def hit(*labels):
    tap(wait_for(lambda: exact(*labels), labels[0]))


def pair():
    if not ui["dialog"]():
        tap(wait_for(ui["landing"], "connection"))

    def invitation_field():
        fields = [
            n
            for n in nodes()
            if n["class"] == "android.widget.EditText" and n["password"] == "true"
        ]
        return fields[1] if len(fields) > 1 else None

    field = wait_for(invitation_field, "invite field")
    tap(field)
    wait_for(ui["ime_visible"], "pairing keyboard")
    # Issue only once the editor is ready. Software-rendered CI emulators
    # dispatch each character as key events. Stay inside the 5 minute expiry.
    invitation = json.loads(rpc("device.invite")["code"])
    invitation["urls"] = [runtime["localWsUrl"].replace("127.0.0.1", "10.0.2.2")]
    raw = json.dumps(invitation, separators=(",", ":"))
    chunks = (raw[i : i + 32].replace(" ", "%s") for i in range(0, len(raw), 32))
    # Keep the transient pairing code out of the command line and test output.
    subprocess.run(
        ["adb", "-s", serial, "shell"],
        input="".join(
            "input text " + shlex.quote(chunk) + "\nsleep 0.15\n" for chunk in chunks
        ),
        text=True,
        check=True,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        timeout=180,
    )
    if ui["ime_visible"]():
        shell("input", "keyevent", "BACK")
    hit("Pair", "配对")
    device = wait_for(
        lambda: next(
            (d for d in rpc("device.list")["devices"] if d["access"] == "pending"), None
        ),
        "pending device",
    )
    rpc("device.setAccess", id=device["id"], access="control")
    hit("已确认，连接", "Connect after approval")
    return device["id"]


def create_recorder(name):
    recorder = root / name
    recorder.write_text("""#!/usr/bin/python3
import sys, os, tty
tty.setraw(0)
print("READY", flush=True)
with open(sys.argv[0]+".raw","wb",buffering=0) as log:
    while True:
        data=os.read(0,1024)
        if not data:break
        log.write(data)
""")
    recorder.chmod(0o700)
    wid = rpc("worktree.list")["worktrees"][0]["id"]
    rpc("pty.create", title=name, worktreeId=wid, shell=str(recorder))


def verify_keys():
    hit("终端", "Terminal")
    hit("echo1")
    hit("上下分屏终端", "Split terminal vertically")

    def panes():
        items = [
            n for n in nodes() if "Interactive PTY" in n["text"] + n["content-desc"]
        ]
        return items if len(items) == 2 else None

    tap(wait_for(panes, "two terminal panes")[1])
    time.sleep(1)

    def button(label, ns):
        return next((n for n in ns if label in (n["text"], n["content-desc"])), None)

    keys = wait_for(lambda: ns if button("Esc", ns := nodes()) else None, "keyboard")
    import re

    x, y, right, bottom = map(int, re.findall(r"\d+", button("Ctrl+C", keys)["bounds"]))
    shell(
        "input",
        "swipe",
        str((x + right) // 2),
        str((y + bottom) // 2),
        str(x - 380),
        str((y + bottom) // 2),
        "350",
    )
    shell(
        "input",
        "swipe",
        "80",
        str((y + bottom) // 2),
        str(x),
        str((y + bottom) // 2),
        "350",
    )
    time.sleep(0.6)
    assert not (root / "echo2.raw").read_bytes()
    for label in ["Esc", "Tab", "↑", "↓", "←", "→", "Ctrl+C", "Ctrl", "↑", "Alt", "←"]:
        hit(label)

    expected = b"\x1b\t\x1b[A\x1b[B\x1b[D\x1b[C\x03\x1b[1;5A\x1b[1;3D"
    wait_for(
        lambda: (root / "echo2.raw").read_bytes() == expected, "secondary exact bytes"
    )
    assert not (root / "echo1.raw").read_bytes()
    tap(wait_for(panes, "primary terminal")[0])
    hit("Tab")
    wait_for(lambda: (root / "echo1.raw").read_bytes() == b"\t", "primary exact bytes")
    assert (root / "echo2.raw").read_bytes() == expected
    print(
        "PASS Android scroll cancellation, two PTY panes, Ctrl, Alt, arrows, interrupt"
    )


def deliver():
    result = shell(
        "am",
        "broadcast",
        "-a",
        "test.rover.push.SEND",
        "-n",
        "test.rover.push/.Distributor",
        "--es",
        "host",
        runtime["nodeId"],
    )
    return "result=200" in result


def register():
    # Explicitly wake the newly installed distributor before implicit registration.
    deliver()
    hit("设置", "Settings")
    hit("协调服务", "Coordinator")
    hit("io.heckel.ntfy")
    shell("input", "keyevent", "KEYCODE_MOVE_END")
    shell("input", "keyevent", *(["KEYCODE_DEL"] * 18))
    shell("input", "text", "test.rover.push")
    time.sleep(0.5)
    if ui["ime_visible"]():
        shell("input", "keyevent", "BACK")
    hit("注册 UnifiedPush", "Register Push")
    wait_for(lambda: find(["仅本机注册", "Registered locally"]), "distributor endpoint")
    hit("关闭", "Close")


def click_notification():
    import xml.etree.ElementTree as ET

    shell("cmd", "statusbar", "expand-notifications")

    def notification():
        path = "/sdcard/prism-push.xml"
        try:
            if "dumped to" not in shell("uiautomator", "dump", path):
                return None
        except subprocess.CalledProcessError:
            return None
        try:
            return next(
                (
                    n.attrib
                    for n in ET.fromstring(shell("cat", path)).iter("node")
                    if "主机状态更新" in n.get("text", "")
                ),
                None,
            )
        finally:
            shell("rm", "-f", path)

    tap(wait_for(notification, "blind notification"))


def approve(no_notifications):
    target = next(
        t for t in rpc("thread.list")["threads"] if t["title"] == "Review target"
    )
    with concurrent.futures.ThreadPoolExecutor() as pool:
        task = pool.submit(
            rpc,
            "permission.request",
            threadId=target["id"],
            toolName="smoke",
            input={"command": "echo Android-SMOKE"},
            reason="Mobile gate",
        )
        try:
            wait_for(
                lambda: rpc("permission.list", status="pending")["permissions"],
                "pending permission",
            )
            assert deliver() and deliver()

            def records():
                return [
                    line
                    for line in shell("dumpsys", "notification").splitlines()
                    if "NotificationRecord(" in line
                    and "pkg=" + app in line
                    and "id=2042" in line
                ]

            if no_notifications:
                time.sleep(1)
                assert not records()
                shell("am", "start", "-W", "-n", app + "/.MainActivity")
                wait_for(ui["current"], "cold re-open")
            else:
                assert len(wait_for(records, "wake notification")) == 1, (
                    "expected a single host wakeup"
                )
                click_notification()
            wait_for(
                lambda: find(["Android-SMOKE"]), "approval summary from paired host"
            )
            assert not exact("放行一次", "Allow once")
            hit("查看详情", "Review")
            if no_notifications:
                hit("拒绝", "Deny")
            else:
                hit("放行一次", "Allow once")
            assert task.result(timeout=10)["allowed"] is (not no_notifications)
            assert not rpc("permission.list", status="pending")["permissions"]
        finally:
            if not task.done():
                for p in rpc("permission.list", status="pending")["permissions"]:
                    rpc("permission.resolve", permissionId=p["id"], decision="deny")
    if no_notifications:
        print("PASS no notification, manual reopen, rejection confirmed by host")
    else:
        print("PASS Android wake notification, WSS readback, cross-session approval")


def verify_rotation():
    field = wait_for(
        lambda: next(
            (
                n
                for n in nodes()
                if n["class"] == "android.widget.EditText" and n["password"] == "false"
            ),
            None,
        ),
        "composer",
    )
    tap(field)
    shell("input", "text", "UnsavedDraft")
    wait_for(lambda: find(["UnsavedDraft"]), "draft")
    if ui["ime_visible"]():
        shell("input", "keyevent", "BACK")
    original = shell("wm", "user-rotation").strip()
    try:
        for orientation in ("1", "0"):
            shell("wm", "user-rotation", "lock", orientation)
            time.sleep(1)
            wait_for(lambda: find(["UnsavedDraft"]), "draft on rotation")
    finally:
        shell("wm", "user-rotation", *original.split())
    print("PASS draft across rotation")


def journey(no_notifications):
    assert shell("getprop", "ro.kernel.qemu").strip() == "1"
    # The preceding Back test can still be finishing its activity on the launcher.
    # Start the pairing journey cold. The later wake test only uses am kill.
    shell("am", "force-stop", app)
    shell("pm", "grant", app, "android.permission.POST_NOTIFICATIONS")
    shell("am", "start", "-W", "-n", app + "/.MainActivity")
    wait_for(ui["current"], "app foreground", attempts=90)
    init_repo()
    device_id = pair()
    print("PASS pinned WSS pairing")
    hit("打开节点与 Worktree 抽屉", "Open nodes and worktrees drawer")
    wait_for(lambda: find(["Review target"]), "host drawer")
    hit("关闭", "Close")
    register()
    print("PASS distributor registration")
    if no_notifications:
        verify_rotation()
    shell("input", "keyevent", "HOME")
    wait_for(lambda: not ui["current"](), "launcher in foreground")

    def reclaim():
        # am kill only reclaims cached processes. Wait out Android's transition grace period.
        shell("am", "kill", app)
        time.sleep(0.6)
        return app not in shell("ps", "-A")

    wait_for(reclaim, "background process reclamation")
    if no_notifications:
        shell("pm", "revoke", app, "android.permission.POST_NOTIFICATIONS")
    try:
        approve(no_notifications)
    finally:
        if no_notifications:
            shell("pm", "grant", app, "android.permission.POST_NOTIFICATIONS")
    hit("设置", "Settings")
    hit("协调服务", "Coordinator")
    hit("注销", "Unregister")
    time.sleep(0.8)
    assert not deliver()
    hit("关闭", "Close")
    if no_notifications:
        return
    create_recorder("echo1")
    create_recorder("echo2")
    verify_keys()
    rpc("device.setAccess", id=device_id, access="view")

    def readonly():
        controls = nodes()
        return any(
            "Interactive PTY" in n["text"] + n["content-desc"] for n in controls
        ) and not any(
            value in ("Esc", "Ctrl+C")
            for n in controls
            for value in (n["text"], n["content-desc"])
        )

    wait_for(readonly, "read-only terminal without input actions")
    rpc("device.setAccess", id=device_id, access="control")
    wait_for(lambda: exact("Esc"), "control restored")
    print("PASS live access downgrade and restore")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--no-notifications", action="store_true")
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix="rover-android-") as home:
        env = {
            "PATH": "/usr/bin:/bin",
            "HOME": home,
            "PRISM_ROVER_DATA_DIR": home + "/data",
            "PRISM_ROVER_CONFIG_DIR": home + "/config",
        }
        host = Path(os.environ.get("PROVERD", "target/release/proverd")).resolve(
            strict=True
        )
        import secrets

        daemon = subprocess.Popen(
            [
                host,
                "--direct-only",
                "--tls",
                "--listen",
                "127.0.0.1:0",
                "--token",
                secrets.token_hex(32),
            ],
            env=env,
            cwd=home,
            stdout=subprocess.DEVNULL,
        )
        try:
            wait_for(lambda: (Path(home) / "data/daemon.json").exists(), "private host")
            setup(home)
            journey(args.no_notifications)
        finally:
            daemon.terminate()
            try:
                daemon.wait(timeout=8)
            except subprocess.TimeoutExpired:
                daemon.kill()
                daemon.wait(timeout=5)
