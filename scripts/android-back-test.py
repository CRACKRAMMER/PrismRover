"""Test the installed APK on a clean, dedicated Android emulator.

Run PRISM_DISPOSABLE_ANDROID=1 ANDROID_SERIAL=emulator-XXXX python3 scripts/android-back-test.py.
The first-run screen must be available. Does not create or connect to a host.
"""
import os
import re
import subprocess
import time
import xml.etree.ElementTree as ET
from pathlib import Path

if not __debug__ or os.environ.get("PRISM_DISPOSABLE_ANDROID") != "1":
    raise SystemExit("Require a disposable emulator, PRISM_DISPOSABLE_ANDROID=1 and enabled assertions")
serial = os.environ.get("ANDROID_SERIAL", "")
if not re.fullmatch(r"emulator-\d+", serial):
    raise SystemExit("Set ANDROID_SERIAL to the dedicated test emulator")
devices = subprocess.check_output(["adb", "devices"], text=True, timeout=15).splitlines()
if [line.split()[:2] for line in devices[1:] if line.strip()] != [[serial, "device"]]:
    raise SystemExit("Expected exactly one dedicated emulator")
app = "com.crackrammer.prismrover"


def shell(*args):
    return subprocess.check_output(["adb", "-s", serial, "shell", *args], text=True, timeout=30)


def focus():
    return shell("dumpsys -t 8 window | grep mCurrentFocus= || true")


def current():
    window = focus()
    if "mCurrentFocus=" not in window:
        raise RuntimeError("Missing Android window state")
    return app in window


def wait_for(predicate, label, attempts=20):
    for _ in range(attempts):
        result = predicate()
        if result:
            return result
        time.sleep(0.35)
    window = focus()
    owner = ("app" if app in window else "system" if "systemui" in window
             else "launcher" if "launcher" in window else "none" if "Window{" not in window else "other")
    running = bool(shell("pidof " + app + " || true").strip())
    raise RuntimeError(f"Timed out waiting for {label} (focus={owner}, running={running})")


def nodes():
    path = f"/sdcard/prismrover-ui-{os.getpid()}.xml"
    try:
        if "dumped to" not in shell("uiautomator", "dump", path):
            return []
        xml = shell("cat", path)
    except subprocess.CalledProcessError:
        # WebView may be between accessibility roots while a sheet opens.
        return []
    finally:
        shell("rm", "-f", path)
    return [node.attrib for node in ET.fromstring(xml).iter("node") if node.get("package") == app]


def capture(label):
    if dest := os.getenv("ANDROID_TEST_OUTPUT"):
        png = subprocess.check_output(["adb", "-s", serial, "exec-out", "screencap", "-p"], timeout=20)
        Path(dest, label + ".png").write_bytes(png)


def find(labels):
    return next((node for node in nodes() if any(
        text in (node["text"] + node["content-desc"]) for text in labels)), None)


def tap(node):
    left, top, right, bottom = map(int, re.findall(r"-?\d+", node["bounds"]))
    shell("input", "tap", str((left + right) // 2), str((top + bottom) // 2))


def ime_visible():
    # Filter on device. Only read the IME state, never transfer its full dump.
    state = shell("dumpsys -t 8 input_method | grep -o 'mInputShown=[a-z]*' || true")
    if "mInputShown=" not in state:
        raise RuntimeError("Missing Android input method state")
    return "mInputShown=true" in state


def dialog():
    return find(["添加计算节点", "Add Compute Node", "DevBox-A100"])


def landing():
    return find(["连接远程主机", "Connect Remote Host", "LAN / Tailscale"])


if __name__ == "__main__":
    if shell("getprop", "ro.kernel.qemu").strip() != "1":
        raise SystemExit("Expected emulator")
    print("Android", shell("getprop", "ro.build.version.release").strip(),
          shell("getprop", "ro.product.cpu.abi").strip(), flush=True)
    shell("am", "start", "-W", "-n", app + "/.MainActivity")
    wait_for(current, "app foreground", attempts=90)
    for i, key in enumerate(["BACK", "ESCAPE", "BACK"]):
        tap(wait_for(landing, "connect action"))
        wait_for(dialog, "connection dialog")
        if i == 0 and not ime_visible():
            field = wait_for(lambda: next((node for node in nodes()
                              if node["class"] == "android.widget.EditText"), None), "name field")
            tap(field)
            wait_for(ime_visible, "soft keyboard (enable show_ime_with_hard_keyboard)")
        if ime_visible():
            shell("input", "keyevent", "KEYCODE_BACK")
            wait_for(lambda: not ime_visible(), "IME dismissed")
            wait_for(dialog, "dialog retained after IME dismissal")
            print("IME Back retained dialog", flush=True)
        if i == 0:
            capture("connection-dialog")
        shell("input", "keyevent", "KEYCODE_" + key)
        wait_for(lambda: current() and not dialog() and landing(), key + " closes only the dialog")
        if i == 0:
            capture("after-back")
        print(key, "closed dialog and kept app in foreground", flush=True)
    shell("input", "keyevent", "KEYCODE_BACK")
    wait_for(lambda: not current(), "normal system fallback")
    if not shell("pidof", app).strip():
        raise RuntimeError("App exited unexpectedly")
    print("No dialog: Back reached system fallback")
