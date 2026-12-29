"""Dedicated emulator only. Real pinned WSS to a private direct-only host."""

import argparse
import concurrent.futures
import json
import os
import re
import runpy
import shlex
import shutil
import ssl
import struct
from collections import Counter
import subprocess
import tempfile
import time
from pathlib import Path
from urllib.parse import urlsplit

from websockets.asyncio.client import connect

ui = runpy.run_path(str(Path(__file__).with_name("android-back-test.py")))
shell, tap, nodes, wait_for, find = (
    ui[k] for k in ("shell", "tap", "nodes", "wait_for", "find")
)
fixtures = Path(__file__).resolve().parents[1] / "e2e/android"
Api = runpy.run_path(str(fixtures / "offline_chat.py"))["Api"]
owner_rpc = runpy.run_path(str(fixtures / "owner_rpc.py"))
pending_response = owner_rpc["pending_response"]
app = ui["app"]
serial = ui["serial"]


def setup(directory):
    global root, runtime, ctx
    assert shell("getprop", "ro.kernel.qemu").strip() == "1"
    root = Path(directory)
    runtime = json.loads((root / "data/daemon.json").read_text())
    ctx = ssl.create_default_context(cafile=str(root / "data/dtls_cert.pem"))
    ctx.check_hostname = False


def owner_channel():
    return owner_rpc["owner_channel"](runtime, ctx, connect)


def rpc(method, **params):
    with owner_channel() as call:
        return call(method, **params)


def init_repo(project="mobile-project"):
    repo = root / project
    repo.mkdir(exist_ok=True)

    def git(*args):
        subprocess.run(["git", *args], cwd=repo, env=env, check=True,
                       capture_output=True, timeout=20)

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
    repo_id = rpc("repo.add", path=str(repo))["repository"]["id"]
    wid = rpc("worktree.list", repoId=repo_id)["worktrees"][0]["id"]
    default_project = project == "mobile-project"
    profile = (rpc("provider.upsertProfile", **api.profile())["profile"] if default_project
               else rpc("provider.listProfiles")["profiles"][0])
    for name in (("Review target", "Current chat") if default_project else ("Current chat",)):
        rpc(
            "thread.create",
            worktreeId=wid,
            provider="api",
            profileId=profile["id"],
            model=profile["model"],
            title=name,
            policy="request_review",
        )


def exact(*labels):
    return next(
        (n for n in nodes() if n["bounds"] != "[0,0][0,0]" and
            (n["text"] in labels or n["content-desc"] in labels)), None
    )


def hit(*labels):
    tap(wait_for(lambda: exact(*labels), labels[0]))


def pair(invitation=None, wrong_pin=False):
    if not ui["dialog"]():
        tap(wait_for(ui["landing"], "connection"))

    def invitation_field():
        fields = [
            n
            for n in nodes()
            if n["class"] == "android.widget.EditText" and n["password"] == "true"
        ]
        # The optional coordinator is collapsed. Use the invite's hint when
        # exposed by WebView and never type into the direct host token field.
        return next((n for n in fields if any(hint in (n.get("text", "") + n.get("content-desc", "") + n.get("hint", ""))
                   for hint in ("paste invitation", "粘贴配对码"))), fields[0] if fields else None)

    field = wait_for(invitation_field, "invite field")
    tap(field)
    wait_for(ui["ime_visible"], "pairing keyboard")
    # Issue only once the editor is ready. Software-rendered CI emulators
    # dispatch each character as key events. Stay inside the 5 minute expiry.
    resubmitting = invitation is not None
    if invitation is None:
        invitation = json.loads(rpc("device.invite")["code"])
        invitation["urls"] = [runtime["phoneUrl"]]
    code = invitation
    if wrong_pin:
        # Change only the identity, keeping the wire encoding valid. The
        # very same one-time invitation has to work with the correct pin.
        fp = invitation["fingerprint"]
        code = dict(invitation, fingerprint=fp[:-1] + ("1" if fp[-1] == "0" else "0"))
    raw = json.dumps(code, separators=(",", ":"))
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
    if not resubmitting and ui["ime_visible"]():
        shell("input", "keyevent", "BACK")
        wait_for(lambda: not ui["ime_visible"](), "pairing keyboard dismissal")
    # The navigation tab and the submit button both say "Pair". Select the
    # button aligned with the invitation field, never the first matching tab.
    def submit_invite():
        snapshot = nodes()
        editor = next((n for n in snapshot if n["class"] == "android.widget.EditText"
                       and n["password"] == "true" and len(n["text"]) == len(raw)), None)
        if not editor:
            return None
        def row(node):
            _, y1, _, y2 = map(int, re.findall(r"-?\d+", node["bounds"]))
            return y1, y2
        top, bottom = row(editor)
        return next((n for n in snapshot if n["enabled"] == "true"
                     and (n["text"] or n["content-desc"]) in ("Pair", "配对", "Pair device", "请求配对")
                     and row(n)[0] < bottom and row(n)[1] > top), None)
    button = wait_for(submit_invite, "complete invitation and enabled button")
    if resubmitting:
        # Exercise the editor's Enter handler on the cold start. Avoid a
        # coordinate tap while the keyboard and the WebView are resizing.
        shell("input", "keyevent", "ENTER")
    else:
        tap(button)
    if wrong_pin:
        wait_for(lambda: find(["Cannot reach host", "无法直连主机", "fingerprint mismatch", "指纹不匹配"]),
                 "certificate rejection")
        assert not rpc("device.list")["devices"], "wrong pin created a device"
        # Retire the failed editor without sending or saving the test code.
        shell("am", "force-stop", app)
        shell("am", "start", "-W", "-n", app + "/.MainActivity")
        wait_for(ui["current"], "app foreground after wrong pin", attempts=90)
        return invitation
    # Allow the native handshake to finish before opening the owner's
    # connection. The earlier 7s owner poll could expire on a cold emulator.
    # Record fixed error categories only. Never echo an editor or alert.
    def awaiting_approval():
        snapshot = [n["text"] + n["content-desc"] for n in nodes()]
        for text, category in [
            ("Invalid or expired invitation", "invalid or expired invitation"),
            ("Cannot reach host", "pinned transport failed"),
            ("Pairing failed", "device identity or keystore unavailable"),
        ]:
            if any(text in item for item in snapshot):
                raise RuntimeError("Android pairing: " + category)
        if any(label in item for item in snapshot
               for label in ("Connect after approval", "已确认，连接")):
            return snapshot
        return None

    confirmation = wait_for(awaiting_approval, "Android pairing confirmation")
    # The owner's approval is one interaction. Do not drop its connection
    # between observing a pending device and granting it, or retry a write
    # whose result is unknown. The Android app still connects independently.
    with owner_channel() as owner:
        device = wait_for(
            lambda: next(
                (d for d in owner("device.list")["devices"] if d["access"] == "pending"), None
            ),
            "pending device",
        )
        assert any(device["id"][-6:] in item for item in confirmation), (
            "pending device does not match the code displayed on Android"
        )
        result = owner("device.setAccess", id=device["id"], access="control")
        assert result.get("updated") is True
        allowed = [d["id"] for d in owner("device.list")["devices"] if d["access"] == "control"]
        assert allowed == [device["id"]], "unexpected device after pairing approval"
        print("PASS owner checked the displayed suffix and approved once on the same WSS connection")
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

    wait_for(panes, "two terminal panes")
    def takeover_buttons():
        return [n for n in nodes() if (n["text"] or n["content-desc"]) in
                ("只读 · 接管终端", "Watching · Take control") and n["enabled"] == "true"]
    assert not exact("Esc", "Ctrl+C"), "virtual keys shown while observing"
    buttons = wait_for(lambda: both if len(both := takeover_buttons()) == 2 else None, "two takeover actions")
    tap(buttons[1])
    wait_for(lambda: exact("Esc"), "secondary takeover")
    ui["capture"]("terminal-takeover")

    def button(label, ns):
        return next((n for n in ns if label in (n["text"], n["content-desc"])), None)

    keys = wait_for(lambda: ns if button("Esc", ns := nodes()) else None, "keyboard")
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
    tap(wait_for(takeover_buttons, "primary terminal takeover")[0])
    wait_for(lambda: not takeover_buttons(), "both terminals controlled")
    hit("Tab")
    wait_for(lambda: (root / "echo1.raw").read_bytes() == b"\t", "primary exact bytes")
    assert (root / "echo2.raw").read_bytes() == expected
    print(
        "PASS Android scroll cancellation, two PTY panes, Ctrl, Alt, arrows, interrupt"
    )


def deliver(sample="normal"):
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
        "--es",
        "sample",
        sample,
    )
    return "result=200" in result


def wait_for_usage():
    wait_for(lambda: find(["总 Token", "Total tokens", "本时段暂无用量记录",
                           "No requests in this period"]), "paired usage loaded")


def register():
    # Explicitly wake the newly installed distributor before implicit registration.
    deliver()
    hit("设置", "Settings")
    wait_for(lambda: exact("总用量", "Total usage"), "settings directory")
    ui["capture"]("mobile-settings")
    hit("总用量", "Total usage")
    wait_for_usage()
    ui["capture"]("mobile-usage")
    shell("input", "keyevent", "BACK")
    hit("主机与设备", "Host & devices")
    print("PASS paired usage in settings, Android back to directory and open host devices")
    hit("io.heckel.ntfy")
    shell("input", "keyevent", "KEYCODE_MOVE_END")
    shell("input", "keyevent", *(["KEYCODE_DEL"] * 18))
    shell("input", "text", "test.rover.push")
    time.sleep(0.5)
    if ui["ime_visible"]():
        shell("input", "keyevent", "BACK")
    hit("注册 UnifiedPush", "Register Push")
    wait_for(lambda: find(["仅本机注册", "Registered locally"]), "distributor endpoint")
    hit("完成", "Done")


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


def wake_records():
    return [
        line
        for line in shell("dumpsys", "notification").splitlines()
        if "NotificationRecord(" in line and "pkg=" + app in line and "id=2042" in line
    ]


def tap_offline(tunnel):
    if not tunnel:
        click_notification()
        return
    # This mapping belongs only to this test run and the app was just
    # reclaimed, so there can be no previous authenticated connection.
    reverse = ["adb", "-s", serial, "reverse"]
    subprocess.run([*reverse, "--remove", f"tcp:{tunnel}"], check=True, timeout=10)
    try:
        click_notification()
        wait_for(ui["current"], "offline cold start")
        time.sleep(1)
        assert not find(["Android-SMOKE"]) and not exact("允许本次", "Allow Once")
        assert rpc("permission.list", status="pending")["permissions"]
        print("PASS offline notification tap exposes no approval details before direct reconnect")
    finally:
        port = urlsplit(runtime["localWsUrl"]).port
        subprocess.run([*reverse, "--no-rebind", f"tcp:{tunnel}", f"tcp:{port}"],
                       check=True, timeout=10, stdout=subprocess.DEVNULL)


def choose_current(project, *, previous_release=False):
    """Select one of two same-titled conversations by its project in the drawer."""
    def row():
        sections = {}
        tree = nodes()
        for n in tree:
            if n["bounds"] == "[0,0][0,0]":
                continue
            label = n["text"] or n["content-desc"]
            top = int(re.findall(r"-?\d+", n["bounds"])[1])
            for name in ("mobile-project", "second-project"):
                if label == name:
                    sections[top] = name
        if set(sections.values()) != {"mobile-project", "second-project"}:
            return None
        matches = {}
        for n in tree:
            label = n["text"] or n["content-desc"]
            if "Current chat" not in label or n["bounds"] == "[0,0][0,0]":
                continue
            top = int(re.findall(r"-?\d+", n["bounds"])[1])
            previous = [y for y in sections if y < top]
            if previous:
                matches[sections[max(previous)]] = n
        return matches.get(project) if len(matches) == 2 else None
    tap(wait_for(row, "matching project and thread", attempts=4))
    # Older releases only displayed the title, even for same-titled chats.
    header = "Current chat" if previous_release else project
    wait_for(lambda: find([header]) and not exact("关闭", "Close"),
             "current conversation in chat header", attempts=5)


def verify_twin_draft():
    ui["capture"]("mobile-projects")
    choose_current("second-project")
    field = wait_for(lambda: next((n for n in nodes() if n["class"] == "android.widget.EditText"
                     and n["password"] == "false" and n["bounds"] != "[0,0][0,0]"), None), "draft")
    tap(field)
    shell("input", "text", "SiblingDraft")
    wait_for(lambda: find(["SiblingDraft"]), "same-title draft")
    if ui["ime_visible"]():
        shell("input", "keyevent", "BACK")
    for project in ("mobile-project", "second-project", "mobile-project"):
        hit("打开节点与 Worktree 抽屉", "Open nodes and worktrees drawer")
        choose_current(project)
        if project == "second-project":
            wait_for(lambda: find(["SiblingDraft"]), "restored draft")
        else:
            assert not find(["SiblingDraft"]), "draft crossed projects"
    assert not api.history
    print("PASS same-title chats in different projects keep separate Android drafts")


def verify_pending():
    # Eight simultaneous host questions exceed the compact sidebar. Check
    # the real accessibility tree without using an app-specific test bridge.
    tid = next(t["id"] for t in rpc("thread.list")["threads"] if t["title"] == "Review target")

    def badge(n):
        return exact(f"会话 · {n} 待处理", f"Chat & Approvals · {n} pending")

    with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
        requests = [
            pool.submit(rpc, "question.ask", threadId=tid, title=f"Review {i}",
                        questions=[{"id":"q", "prompt":f"Review decision {i}?", "allowCustom":True,
                                    "options":[{"id":"yes","label":"Yes"},{"id":"no","label":"No"}]}])
            for i in range(8)
        ]
        try:
            wait_for(lambda: badge(8), "eight actual requests in Android chat badge")
            rows = rpc("question.list")["questions"]
            assert len(rows) == 8
            for i, row in enumerate(rows):
                rpc("question.answer", questionId=row["id"], answers={"q": ["Yes"]})
                if not i:
                    wait_for(lambda: badge(7), "seven requests after first answer")
            wait_for(lambda: exact("会话", "Chat & Approvals"), "empty Android inbox")
            assert all(r.result(timeout=10)["answers"] == {"q":["Yes"]} for r in requests)
        finally:
            for row in rpc("question.list")["questions"]:
                if row["threadId"] == tid:
                    rpc("question.answer", questionId=row["id"], answers={}, cancelled=True)
    print("PASS 8 Android requests, 7 after one answer, 0 after processing all")


def approve(no_notifications, tunnel):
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
                lambda: pending_response(
                    task, lambda: rpc("permission.list", status="pending")["permissions"]
                ),
                "pending permission",
            )
            if not no_notifications:
                assert deliver("extra") and deliver("malformed")
                time.sleep(0.8)
                assert not wake_records()
                print("PASS malformed and non-blind distributor messages ignored")
            assert deliver() and deliver()

            if no_notifications:
                time.sleep(1)
                assert not wake_records()
                shell("am", "start", "-W", "-n", app + "/.MainActivity")
                wait_for(ui["current"], "cold re-open")
            else:
                assert len(wait_for(wake_records, "wake notification")) == 1, (
                    "expected a single host wakeup"
                )
                tap_offline(tunnel)
            # WebView exposes the whole banner as one accessible button.
            # Match the request, not the word "Review" in a chat title.
            def pending_banner():
                for n in nodes():
                    label = n["text"] + n["content-desc"]
                    if (n["class"] == "android.widget.Button" and n["clickable"] == "true"
                            and n["bounds"] != "[0,0][0,0]" and "Android-SMOKE" in label
                            and "Review target" in label
                            and ("查看详情" in label or label.strip().endswith("Review"))):
                        return n
                return None

            banner = wait_for(pending_banner, "approval from paired host in another chat")
            assert not exact("允许本次", "Allow Once", "确认拒绝", "Confirm Deny")
            tap(banner)
            wait_for(lambda: exact("允许本次", "Allow Once"), "approval details")
            assert find(["Android-SMOKE"]), "opened a different approval"
            if no_notifications:
                hit("拒绝", "Deny")
                wait_for(lambda: exact("确认拒绝", "Confirm Deny"), "denial confirmation")
                assert not task.done(), "rejected before confirmation"
                hit("确认拒绝", "Confirm Deny")
            else:
                hit("允许本次", "Allow Once")
            assert task.result(timeout=10)["allowed"] is (not no_notifications)
            assert not rpc("permission.list", status="pending")["permissions"]
        finally:
            if not task.done():
                for p in rpc("permission.list", status="pending")["permissions"]:
                    rpc("permission.resolve", permissionId=p["id"], decision="deny")
    if no_notifications:
        print("PASS no notification, manual reopen, rejection confirmed by host")
    else:
        assert deliver()
        time.sleep(0.6)
        assert not wake_records(), "same blind event was delivered again after acknowledgement"
        print("PASS Android wake notification, WSS readback, cross-session approval and replay suppression")


def chat_review():
    def visible(n):
        return n.get("bounds") != "[0,0][0,0]"

    def composer():
        return next((n for n in reversed(nodes()) if visible(n)
                     and n["class"] == "android.widget.EditText" and n["password"] == "false"), None)

    def has_text(text):
        # WebView splits formatted text into spans (e.g. "Mobile **ready**").
        fragments = [n["text"] or n["content-desc"] for n in nodes() if visible(n)]
        return text in "".join(fragments)

    def see(text):
        try:
            wait_for(lambda: has_text(text), "chat result " + text, attempts=8)
        except RuntimeError:
            # Capture only this isolated chat, never the pairing screen.
            ui["capture"]("mobile-result-timeout")
            print("Missing visible result, fixture requests", len(api.history),
                  "IME", ui["ime_visible"](), "in accessible tree",
                  any(text in (n["text"] or n["content-desc"]) for n in nodes()))
            raise

    def compose_chinese():
        # Real Android composing spans through the installed, fixed-text IME.
        # It is enabled only for this one editor after the pairing step.
        ime = "test.rover.push/.FixtureIme"
        def selected():
            return shell("settings", "get", "secure", "default_input_method").strip()
        original = selected()
        assert re.fullmatch(r"[.\w]+/[.\w]+", original) and original != ime
        try:
            shell("ime", "enable", ime)
            shell("ime", "set", ime)
            wait_for(lambda: selected() == ime, "offline test IME")
            tap(wait_for(composer, "Chinese message editor", attempts=8))
            wait_for(ui["ime_visible"], "Chinese keyboard")
            shell("input", "keyevent", "KEYCODE_F8")
            see("审查文件")
            assert not api.history, "composition submitted a message"
            ui["capture"]("mobile-composition")
        finally:
            shell("ime", "set", original)
            shell("ime", "disable", ime)
            wait_for(lambda: selected() == original, "original test keyboard")

    def type_message(text, append=False):
        tap(wait_for(composer, "message editor", attempts=8))
        if append:
            shell("input", "keyevent", "KEYCODE_MOVE_END")
        shell("input", "text", text)
        if text in ("/grill-me", "/usage"):
            def slash_option():
                return next((n for n in nodes() if visible(n)
                             and n["class"] in ("android.view.View", "android.widget.Button")
                             and text in (n["text"], n["content-desc"])), None)
            tap(wait_for(slash_option, text + " menu item", attempts=5))
            if text == "/usage":
                return
        if ui["ime_visible"]():
            shell("input", "keyevent", "BACK")
        hit("发送", "Send")

    def idle():
        return not rpc("question.list")["questions"] and all(
            t["status"] == "idle" for t in rpc("thread.list")["threads"])

    compose_chinese()
    type_message("InspectMobile", append=True)
    see("Mobile ready")
    print("PASS Android composition committed Chinese text once, without sending the preedit")
    ui["capture"]("mobile-chat")
    hit("复制", "Copy")
    hit("重新编辑", "Edit prompt")
    type_message("Again", append=True)
    see("Edit received")
    print("PASS Android streamed Markdown and re-edit as a new message")

    type_message("/usage")
    wait_for_usage()
    ui["capture"]("mobile-usage-shortcut")
    hit("完成", "Done")
    see("Edit received")
    assert len(api.history) == 2, "Usage navigation submitted a prompt"
    print("PASS Android /usage opens total usage and returns to the chat without sending")

    type_message("/grill-me")
    see("Choose a channel")
    ui["capture"]("mobile-question")
    hit("跳过", "Skip")
    wait_for(idle, "idle after skipping")
    assert len(api.history) == 3, "Skip issued an extra request"
    type_message("AfterSkip")
    see("Conversation resumed")
    type_message("/grill-me")
    see("Choose a channel")
    tap(wait_for(lambda: find(["Online"]), "recommended option"))
    hit("提交回答", "Submit")
    see("Online confirmed")
    print("PASS Android slash picker, skip, continue and answer")

    path = root / "mobile-project" / "README.md"
    type_message("UpdateReadme")
    wait_for(lambda: rpc("permission.list", status="pending")["permissions"], "pending edit")
    assert path.read_text() == "Android offline review\n"
    ui["capture"]("mobile-tool-review")
    hit("允许本次", "Allow Once")
    see("Ready for review")
    assert not api.failed and len(api.history) == 8
    assert path.read_text() == "Reviewed from Android\n"
    wait_for(idle, "idle after editing")
    ui["capture"]("mobile-changes")
    # UIAutomator may report bounds of messages clipped by the dock. A tap
    # there would accidentally activate the navigation bar underneath.
    def review_button():
        tree = nodes()
        box = next((n for n in reversed(tree) if n["class"] == "android.widget.EditText" and visible(n)), None)
        if not box:
            return None
        top = int(re.findall(r"\d+", box["bounds"])[1])
        return next((n for n in tree if visible(n)
                     and any(s in ("审查", "Review") for s in (n["text"], n["content-desc"]))
                     and int(re.findall(r"\d+", n["bounds"])[3]) <= top), None)
    tap(wait_for(review_button, "review summary in visible timeline", attempts=5))
    see("README.md")
    see("Reviewed from Android")
    def turn_label():
        labels = [n["text"] or n["content-desc"] for n in nodes()]
        return next((s for s in labels if re.search(r"(第 *\d+ *轮更改|Turn \d+ changes)", s)), "")
    title = wait_for(turn_label, "reviewed turn number")
    assert len(re.findall(r"(第 *\d+ *轮|Turn \d+)", title)) == 1, "duplicated turn number"
    ui["capture"]("mobile-review")
    hit("会话", "Chat & Approvals")
    see("Ready for review")
    print("PASS approved Android edit and file review with host readback")


def verify_chart(device_id):
    # Only the host publishes a projection. The APK uses the same production
    # read protocol as the paired browser; no BI service is installed here.
    threads = rpc("thread.list")["threads"]
    first = next(t for t in threads if t["title"] == "Review target")
    target = next(t for t in threads if t["title"] == "Current chat"
                  and t["worktreeId"] == first["worktreeId"])
    scope = dict(threadId=target["id"], worktreeId=target["worktreeId"])
    current = rpc("chart.share", action="list", **scope)
    shared = rpc("chart.share", **scope, action="publish", deviceId=device_id,
                 generation=current["generation"], chart={
                     "board":"Store performance", "title":"Regional sales", "revision":"r3",
                     "category":"Area", "measure":"Sales",
                     "rows":[{"label":"North", "value":122}, {"label":"South", "value":82}],
                 })
    item, = shared["items"]
    hit("工作区工具", "Tools")
    hit("看板", "Boards")
    tap(wait_for(lambda: find(["Regional sales"]), "granted snapshot"))
    def values():
        return {n["text"] or n["content-desc"] for n in nodes() if n["bounds"] != "[0,0][0,0]"}
    wait_for(lambda: {"122", "82"}.issubset(values()), "two chart values")
    hit("South")
    wait_for(lambda: "82" in (v := values()) and "122" not in v, "only filtered value")
    ui["capture"]("mobile-bi-filter")
    rpc("chart.share", **scope, action="withdraw", snapshotId=item["id"], generation=shared["generation"])
    wait_for(lambda: find(["此会话暂无可查看的快照", "No snapshots"]), "withdrawal")
    assert "82" not in values()
    assert not api.history
    hit("会话", "Chat & Approvals")
    print("PASS mobile BI projection, local filter and immediate withdrawal")


def check_banner_paint(banner, editor):
    # An old WebView can render a second copy of the banner in a child
    # scroll layer even when UIAutomator reports exactly one action.
    # Read the emulator's raw RGBX/RGBA buffer only in memory. Sample the
    # gutter without comparing fonts or retaining any pixel data.
    pixels = subprocess.check_output(
        ["adb", "-s", serial, "exec-out", "screencap"], timeout=20)
    width, height, fmt = struct.unpack_from("<III", pixels)
    offset = len(pixels) - width * height * 4
    assert fmt in (1, 2) and offset in (12, 16), "unsupported emulator screenshot"
    _, top, _, bottom = map(int, re.findall(r"-?\d+", banner["bounds"]))
    draft_top = int(re.findall(r"-?\d+", editor["bounds"])[1])
    size = bottom - top
    assert 0 < top < bottom < draft_top < height and size > 8
    start = bottom + size // 2
    assert draft_top > start, "no visible chat area between banner and draft"

    def gutter(y):
        # Stay inside the inset, away from icons and the vertical scrollbar.
        i = offset + 4 * (y * width + width // 110)
        return pixels[i:i+3]

    tint, count = Counter(gutter(y) for y in range(top, bottom)).most_common(1)[0]
    assert count > size // 2, "unstable approval banner paint"
    painted = sum(gutter(y) == tint for y in range(start, draft_top))
    assert painted < size // 3, "approval banner painted twice over chat"


def verify_prompt_resume():
    # Focus the composer first and then create the foreign approval. The
    # banner must remain reachable with a soft keyboard. A host-side denial
    # from another window has to win even if a detail sheet is being read.
    def editor():
        return next((n for n in nodes() if n["class"] == "android.widget.EditText"
                     and n["password"] == "false" and n["bounds"] != "[0,0][0,0]"), None)
    target = next(t for t in rpc("thread.list")["threads"] if t["title"] == "Review target")
    tap(wait_for(editor, "fresh composer"))
    wait_for(ui["ime_visible"], "keyboard before banner")
    shell("input", "text", "BeforeJump")
    wait_for(lambda: find(["BeforeJump"]), "original draft")
    with concurrent.futures.ThreadPoolExecutor() as pool:
        task = pool.submit(rpc, "permission.request", threadId=target["id"], toolName="smoke",
                           input={"command":"echo CrossDecision"}, reason="Approval return test")
        try:
            banner = wait_for(
                lambda: pending_response(task, lambda: find(["CrossDecision"])), "banner with keyboard"
            )
            assert ui["ime_visible"](), "incoming approval dismissed the keyboard"
            ui["capture"]("mobile-banner")
            check_banner_paint(banner, wait_for(editor, "draft under banner"))
            tap(banner)
            wait_for(lambda: exact("返回原会话", "Return to conversation"), "return from approval")
            assert not find(["BeforeJump"]), "cross-thread draft leak"
            pending, = rpc("permission.list", status="pending")["permissions"]
            assert pending["threadId"] == target["id"]
            rpc("permission.resolve", permissionId=pending["id"], decision="deny")
            assert task.result(timeout=10)["allowed"] is False
            wait_for(lambda: not find(["CrossDecision"]), "already decided")
            hit("返回原会话", "Return to conversation")
            wait_for(lambda: find(["BeforeJump"]), "draft after one-tap return")
            assert not rpc("permission.list", status="pending")["permissions"] and not api.history
        finally:
            if not task.done():
                for p in rpc("permission.list", status="pending")["permissions"]:
                    rpc("permission.resolve", permissionId=p["id"], decision="deny")
    if ui["ime_visible"]():
        shell("input", "keyevent", "BACK")
    print("PASS live approval banner, host decision and return to unfinished draft")


def verify_workflow_decisions():
    # Exercise the native drawer-free path. Two consecutive decisions belong
    # to one run, but the old confirmation must never target the second step.
    thread = next(t for t in rpc("thread.list")["threads"] if t["title"] == "Review target")
    wid = thread["worktreeId"]
    tree = next(t for t in rpc("worktree.list")["worktrees"] if t["id"] == wid)
    workflow = rpc("workflow.upsert", repoId=tree["repoId"], name="Mobile workflow",
                   steps=[{"id": "scope", "kind": "human_signal", "title": "Scope",
                           "prompt": "Check original decision?"},
                          {"id": "export", "kind": "human_signal", "title": "Delivery",
                           "prompt": "Check separate decision?"}])["workflow"]
    launched = rpc("workflow.start", workflowId=workflow["id"], worktreeId=wid,
                   expectedVersion=workflow["version"], requestId="android_review")["run"]
    assert launched["status"] == "waiting_signal"

    def pending():
        return rpc("workflow.pending")["requests"]

    def open_request(title):
        tap(wait_for(lambda: find(["Mobile workflow"]), "workflow decision banner"))
        wait_for(lambda: find([title]), "matching workflow request")
        assert not find(["BeforeJump"]), "chat draft shown in workflow"

    def resume():
        wait_for(lambda: find(["此请求已处理或失效", "This request is no longer pending"]),
                 "workflow acknowledgement")
        assert not exact("确认并继续", "Approve and continue"), "next decision targeted implicitly"
        hit("返回原会话", "Return to conversation")
        wait_for(lambda: find(["BeforeJump"]), "chat draft after workflow")

    first, = pending()
    assert first["requestId"] == launched["activeRequestId"]
    open_request("Check original decision?")
    ui["capture"]("mobile-workflow")
    hit("确认并继续", "Approve and continue")
    resume()
    second, = pending()
    assert first["runId"] == second["runId"] and first["requestId"] != second["requestId"]
    open_request("Check separate decision?")
    hit("拒绝", "Reject")
    resume()
    assert not pending()
    journal, = rpc("workflow.runs", workflowId=workflow["id"])["runs"]
    assert journal["run"]["status"] == "cancelled" and not api.history
    print("PASS Android workflow decisions, no implicit second approval, host readback and chat draft")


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


def revoked_wake(device_id, reclaim):
    shell("input", "keyevent", "HOME")
    wait_for(lambda: not ui["current"](), "background before revoke")
    wait_for(reclaim, "release authenticated transport")
    assert rpc("device.setAccess", id=device_id, access="revoke")["updated"]
    target = next(t for t in rpc("thread.list")["threads"] if t["title"] == "Review target")
    with concurrent.futures.ThreadPoolExecutor() as pool:
        task = pool.submit(
            rpc, "permission.request", threadId=target["id"], toolName="smoke",
            input={"command": "echo Android-REVOKED"}, reason="After removal",
        )
        try:
            pending = wait_for(
                lambda: pending_response(
                    task, lambda: rpc("permission.list", status="pending")["permissions"]
                ),
                "host decision after revoke",
            )
            assert deliver("next") and deliver("next")
            assert len(wait_for(wake_records, "generic update after revoke")) == 1
            click_notification()
            wait_for(ui["current"], "revoked device cold start")
            wait_for(lambda: nodes(), "workbench or reconnect screen")
            for _ in range(3):
                assert not find(["Android-REVOKED", "After removal", "放行一次", "Allow once"])
                assert not task.done()
                time.sleep(0.6)
            assert rpc("permission.list", status="pending")["permissions"] == pending
            assert not wake_records(), "opening notification should consume it"
            print("PASS revoked Android device cannot read or resolve a new request after wake")
        finally:
            if not task.done():
                for p in rpc("permission.list", status="pending")["permissions"]:
                    rpc("permission.resolve", permissionId=p["id"], decision="deny")


def verify_upgrade(apk):
    """Run only in a fresh emulator with the prior signed release installed."""
    assert shell("getprop", "ro.kernel.qemu").strip() == "1"
    package = subprocess.check_output(
        ["aapt2", "dump", "badging", str(apk)], text=True, timeout=30
    ).splitlines()
    assert any(line.startswith(f"package: name='{app}' ") for line in package), (
        "Expected a PrismRover upgrade APK"
    )

    def start():
        result = shell("am", "start", "-W", "-n", app + "/.MainActivity")
        assert "Status: ok" in result
        wait_for(ui["current"], "app foreground after launch", attempts=90)

    def open_threads():
        hit("打开节点与 Worktree 抽屉", "Open nodes and worktrees drawer")
        wait_for(lambda: find(["Review target"]), "paired host drawer")

    shell("am", "force-stop", app)
    start()
    init_repo()
    init_repo("second-project")
    device = pair()
    open_threads()
    choose_current("mobile-project", previous_release=True)
    tap(wait_for(lambda: next((n for n in reversed(nodes())
                               if n["class"] == "android.widget.EditText"
                               and n["password"] == "false"
                               and n["bounds"] != "[0,0][0,0]"), None), "chat composer"))
    shell("input", "text", "BeforeUpdate")
    wait_for(lambda: find(["BeforeUpdate"]), "draft before upgrade")
    if ui["ime_visible"]():
        shell("input", "keyevent", "BACK")
    assert not api.history
    before = sorted(t["id"] for t in rpc("thread.list")["threads"])
    print("PASS previous release paired and kept an unsent draft")

    # A normal package replacement retains the existing app's private storage.
    # Never retry as a fresh install, permit a downgrade, or copy any secrets.
    shell("input", "keyevent", "HOME")
    wait_for(lambda: not ui["current"](), "background before package replacement")
    subprocess.run(["adb", "-s", serial, "install", "--no-incremental", "-r", str(apk)],
                   check=True, timeout=120)
    start()
    open_threads()
    choose_current("second-project")
    assert not find(["BeforeUpdate"]), "draft appeared in a different conversation"
    open_threads()
    choose_current("mobile-project")
    wait_for(lambda: find(["BeforeUpdate"]), "same draft after Android package update")
    print("PASS prior draft in exact original project after update")
    devices = rpc("device.list")["devices"]
    assert len(devices) == 1 and devices[0]["id"] == device and devices[0]["access"] == "control"
    hit("设置", "Settings")
    hit("总用量", "Total usage")
    wait_for_usage()
    hit("完成", "Done")
    wait_for(lambda: find(["BeforeUpdate"]), "draft after settings return")
    assert before == sorted(t["id"] for t in rpc("thread.list")["threads"])
    assert not api.history
    print("PASS upgrade on the same identity, activity, permission and usage, without a prompt or new session")


def journey(no_notifications, tunnel):
    assert shell("getprop", "ro.kernel.qemu").strip() == "1"
    # The preceding Back test can still be finishing its activity on the launcher.
    # Start the pairing journey cold. The later wake test only uses am kill.
    shell("am", "force-stop", app)
    shell("pm", "grant", app, "android.permission.POST_NOTIFICATIONS")
    shell("am", "start", "-W", "-n", app + "/.MainActivity")
    wait_for(ui["current"], "app foreground", attempts=90)
    init_repo()
    if no_notifications:
        init_repo("second-project")
    invitation = pair(wrong_pin=True) if no_notifications else None
    device_id = pair(invitation)
    if no_notifications:
        print("PASS Android wrong WSS pin refused, same invitation accepted with original pin")
    print("PASS pinned WSS pairing")
    hit("打开节点与 Worktree 抽屉", "Open nodes and worktrees drawer")
    wait_for(lambda: find(["Review target"]), "host drawer")
    if no_notifications:
        verify_twin_draft()
        verify_chart(device_id)
        verify_pending()
        verify_prompt_resume()
        verify_workflow_decisions()
    else:
        hit("关闭", "Close")
        chat_review()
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
        approve(no_notifications, tunnel)
    finally:
        if no_notifications:
            shell("pm", "grant", app, "android.permission.POST_NOTIFICATIONS")
    if no_notifications:
        revoked_wake(device_id, reclaim)
    hit("设置", "Settings")
    hit("主机与设备", "Host & devices")
    if not no_notifications:
        assert deliver("next")
        wait_for(wake_records, "second notification")
    hit("注销", "Unregister")
    time.sleep(0.8)
    assert not deliver()
    assert not wake_records(), "unregister left a stale pending notification"
    print("PASS distributor unregistration clears pending notifications")
    hit("完成", "Done")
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
    tap(wait_for(lambda: exact("只读 · 接管终端", "Watching · Take control"), "take control again"))
    wait_for(lambda: exact("Esc"), "control restored")
    print("PASS live access downgrade and restore")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--no-notifications", action="store_true")
    parser.add_argument("--adb-reverse", action="store_true",
                        help="Use an ephemeral TCP tunnel on an emulator with no network interface")
    parser.add_argument("--upgrade-to", type=Path,
                        help="Check in-place replacement of a prior release on a fresh test emulator")
    args = parser.parse_args()
    if args.upgrade_to:
        if args.no_notifications or not args.adb_reverse:
            parser.error("--upgrade-to requires --adb-reverse and its own fresh emulator")
        args.upgrade_to = args.upgrade_to.resolve(strict=True)
        if not args.upgrade_to.is_file() or args.upgrade_to.suffix != ".apk":
            parser.error("Expected an APK file")
    with tempfile.TemporaryDirectory(prefix="rover-android-") as home:
        tools = Path(home, "bin")
        tools.mkdir()
        for name in ("sh", "bash", "git", "env", "ls", "stty", "date", "cat", "sleep", "true", "false", "uname"):
            if path := shutil.which(name, path="/usr/bin:/bin"):
                (tools / name).symlink_to(path)
        env = {
            "PATH": str(tools),
            "PRISM_ROVER_CLI_DISCOVERY": "explicit",
            "PRISM_ROVER_VAULT_BACKEND": "file-fallback",
            "GIT_CONFIG_NOSYSTEM": "1",
            "GIT_CONFIG_GLOBAL": os.devnull,
            "HOME": home,
            "PRISM_ROVER_DATA_DIR": home + "/data",
            "PRISM_ROVER_CONFIG_DIR": home + "/config",
        }
        host = Path(os.environ.get("PROVERD", "target/release/proverd")).resolve(
            strict=True
        )
        daemon = subprocess.Popen(
            [
                host,
                "--direct-only",
                "--tls",
                "--listen",
                "127.0.0.1:0",
            ],
            env=env,
            cwd=home,
            stdout=subprocess.DEVNULL,
        )
        try:
            wait_for(lambda: (Path(home) / "data/daemon.json").exists(), "private host")
            setup(home)
            tunnel = None
            try:
                if args.adb_reverse:
                    # Only forward encrypted transport bytes. The installed app
                    # still validates the real host pin, invite and device role.
                    port = urlsplit(runtime["localWsUrl"]).port
                    tunnel = int(subprocess.check_output(
                        ["adb", "-s", serial, "reverse", "tcp:0", f"tcp:{port}"],
                        text=True, timeout=10).strip())
                    runtime["phoneUrl"] = f"wss://127.0.0.1:{tunnel}/ws"
                else:
                    runtime["phoneUrl"] = runtime["localWsUrl"].replace("127.0.0.1", "10.0.2.2")
                with Api() as api:
                    if args.upgrade_to:
                        verify_upgrade(args.upgrade_to)
                    else:
                        journey(args.no_notifications, tunnel)
            finally:
                if tunnel is not None:
                    subprocess.run(["adb", "-s", serial, "reverse", "--remove", f"tcp:{tunnel}"],
                                   check=True, timeout=10)
        finally:
            daemon.terminate()
            try:
                daemon.wait(timeout=8)
            except subprocess.TimeoutExpired:
                daemon.kill()
                daemon.wait(timeout=5)
