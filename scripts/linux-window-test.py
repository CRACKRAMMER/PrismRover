"""Verify the AppImage close button on an isolated KWin Wayland desktop.

Usage: python3 scripts/linux-window-test.py /absolute/path/to/PrismRover.AppImage
Requires kwin_wayland, qdbus6, dbus-run-session, python-dbus and PyGObject.
"""

import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import time


def run_isolated(app):
    with tempfile.TemporaryDirectory(prefix="rover-window-", ignore_cleanup_errors=True) as home:
        root = Path(home)
        (root / "run").mkdir(mode=0o700)
        env = dict(HOME=home, PATH="/usr/bin:/bin", TMPDIR=home, LANG="C.UTF-8",
                   XDG_RUNTIME_DIR=str(root / "run"), XDG_CURRENT_DESKTOP="rovertest",
                   XDG_DATA_HOME=str(root / "data"), XDG_CONFIG_HOME=str(root / "config"),
                   WAYLAND_DISPLAY="wayland-rover", GDK_BACKEND="wayland",
                   QT_QPA_PLATFORMTHEME="generic", APPIMAGE_EXTRACT_AND_RUN="1")
        subprocess.run(["dbus-run-session", "--", sys.executable, str(Path(__file__).resolve()),
                        app], cwd=home, env=env, check=True)


def check_windows(app):
    import dbus
    import dbus.mainloop.glib
    import dbus.service
    from gi.repository import GLib

    dbus.mainloop.glib.DBusGMainLoop(set_as_default=True)
    bus = dbus.SessionBus()
    watcher = "org.kde.StatusNotifierWatcher"
    probe = "org.prismrover.WindowCheck"
    reports = []

    def wait_for(check, description, seconds=10):
        loop = GLib.MainContext.default()
        end = time.monotonic() + seconds
        while time.monotonic() < end:
            while loop.pending():
                loop.iteration(False)
            if check():
                return
            time.sleep(0.04)
        raise RuntimeError("Timeout waiting for " + description)

    class Observer(dbus.service.Object):
        @dbus.service.method(probe, in_signature="i", out_signature="")
        def Report(self, count):
            reports.append(int(count))

    class Watcher(dbus.service.Object):
        host = True
        registered = False

        @dbus.service.method("org.freedesktop.DBus.Properties", in_signature="s", out_signature="a{sv}")
        def GetAll(self, interface):
            return {"IsStatusNotifierHostRegistered": dbus.Boolean(self.host),
                    "ProtocolVersion": dbus.Int32(0),
                    "RegisteredStatusNotifierItems": dbus.Array([], signature="s")}

        @dbus.service.method("org.freedesktop.DBus.Properties", in_signature="ss", out_signature="v")
        def Get(self, interface, key):
            return self.GetAll(interface)[key]

        @dbus.service.method(watcher, in_signature="s", out_signature="", sender_keyword="sender")
        def RegisterStatusNotifierItem(self, item, sender=None):
            self.service = sender if item.startswith("/") else str(item)
            self.path = str(item) if item.startswith("/") else "/StatusNotifierItem"
            self.registered = True

        def check_text_menu(self):
            item = bus.get_object(self.service, self.path)
            props = dbus.Interface(item, "org.freedesktop.DBus.Properties")
            path = props.Get("org.kde.StatusNotifierItem", "Menu")
            menu = dbus.Interface(bus.get_object(self.service, path), "com.canonical.dbusmenu")
            _, layout = menu.GetLayout(0, -1, dbus.Array([], signature="s"))
            labels = [attrs for _, attrs, _ in layout[2] if attrs.get("label")]
            if not labels or any(row.get("icon-data") or row.get("icon-name") for row in labels):
                raise RuntimeError("Expected a text-only tray menu")
            self.menu = menu
            self.actions = [item_id for item_id, attrs, _ in layout[2] if attrs.get("label")]
            print("PASS text-only tray menu", len(labels), flush=True)

        def activate(self, index):
            self.menu.Event(self.actions[index], "clicked", dbus.Int32(0, variant_level=1), dbus.UInt32(0))

    def inspect(close):
        script = Path(f"inspect-{len(reports)}.js").resolve()
        script.write_text('''
            const windows = workspace.windowList().filter(w => String(w.caption).includes("PrismRover"));
            callDBus("org.prismrover.WindowCheck", "/test", "org.prismrover.WindowCheck", "Report", windows.length);
        ''' + ('if (windows.length === 1) windows[0].closeWindow();' if close else ''))
        args = ["qdbus6", "org.kde.KWin"]
        idx = subprocess.check_output([*args, "/Scripting", "org.kde.kwin.Scripting.loadScript",
                                       str(script)], text=True).strip()
        before = len(reports)
        subprocess.run([*args, "/Scripting/Script" + idx, "org.kde.kwin.Script.run"], check=True)
        wait_for(lambda: len(reports) > before, "window count")
        return reports[-1]

    if bus.name_has_owner("org.kde.KWin") or bus.name_has_owner(watcher):
        raise RuntimeError("Expected a private desktop")
    observer = Observer(dbus.service.BusName(probe, bus), "/test")
    kwin = subprocess.Popen(["kwin_wayland", "--virtual", "--width", "1280", "--height", "800",
                             "--no-lockscreen", "--socket", os.environ["WAYLAND_DISPLAY"]])
    try:
        wait_for(lambda: bus.name_has_owner("org.kde.KWin"), "KWin")
        for mode in ("absent", "visible", "no-panel"):
            if mode == "visible":
                panel = Watcher(dbus.service.BusName(watcher, bus), "/StatusNotifierWatcher")
            if mode != "absent":
                panel.host = True
                panel.registered = False
            client = subprocess.Popen([app], start_new_session=True)
            try:
                if mode != "absent":
                    wait_for(lambda: panel.registered, "indicator registration")
                wait_for(lambda: inspect(False) == 1, "main window", 25)
                time.sleep(2)  # allow the initial WebView navigation to finish
                if mode == "visible":
                    panel.check_text_menu()
                if mode == "no-panel":
                    # The indicator is still registered but its panel went away.
                    panel.host = False
                if inspect(True) != 1:
                    raise RuntimeError("Window missing before close")
                if mode == "visible":
                    wait_for(lambda: inspect(False) == 0, "hidden window")
                    time.sleep(0.5)
                    if client.poll() is not None:
                        raise RuntimeError("Client exited despite a tray host")
                    panel.activate(0)
                    wait_for(lambda: inspect(False) == 1, "restored by tray menu")
                    panel.activate(-1)
                    wait_for(lambda: client.poll() is not None, "explicit tray quit")
                    if client.returncode != 0:
                        raise RuntimeError(f"Tray quit exited with {client.returncode}")
                    print("PASS tray restore and explicit exit", flush=True)
                else:
                    wait_for(lambda: client.poll() is not None, "clean exit without a tray")
                    if client.returncode != 0:
                        raise RuntimeError(f"Client exited with {client.returncode}")
                print("PASS", mode, flush=True)
            finally:
                if client.poll() is None:
                    os.killpg(client.pid, signal.SIGTERM)
                    client.wait(timeout=5)
    finally:
        kwin.terminate()
        kwin.wait(timeout=5)


if __name__ == "__main__":
    image = str(Path(sys.argv[1]).resolve(strict=True))
    if os.environ.get("XDG_CURRENT_DESKTOP") == "rovertest" and Path.cwd() == Path.home():
        check_windows(image)
    else:
        run_isolated(image)
