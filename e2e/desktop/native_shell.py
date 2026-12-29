"""A private X11 panel and portal for the desktop smoke, without a host desktop."""

import json
import os
import signal
import subprocess
import sys
import time
from pathlib import Path
from contextlib import contextmanager

import dbus
import dbus.service
from dbus.mainloop.glib import DBusGMainLoop
from gi.repository import GLib
from Xlib import X, display, error, protocol


PROPS = "org.freedesktop.DBus.Properties"
WATCHER = "org.kde.StatusNotifierWatcher"
PORTAL = "org.freedesktop.portal.Desktop"
PICKER = "org.freedesktop.portal.FileChooser"
HOTKEYS = "org.freedesktop.portal.GlobalShortcuts"
FIXTURE = "org.example.PrismRover.ShortcutTest"
ROOT = Path.home()
FOLDER = ROOT / "临时目录 + #1"
FILES = ("图表 1.json", "data+2.json")


def require_private_desktop():
    # Never register a panel or stop a service on the user's bus.
    key = os.environ["PRISM_TEST_DESKTOP"]
    if (
        len(key) != 32
        or ROOT != Path.cwd()
        or not ROOT.name.startswith("rover-native-")
        or (ROOT / ".smoke").read_text() != key
        or not os.environ["DBUS_SESSION_BUS_ADDRESS"].startswith(f"unix:path={ROOT}/bus")
        or not os.environ["XAUTHORITY"].startswith(str(ROOT) + "/")
    ):
        raise RuntimeError("Missing disposable desktop")


def wait_for(predicate, name, seconds=7):
    stop = time.monotonic() + seconds
    while True:
        value = predicate()
        if value:
            return value
        if time.monotonic() >= stop:
            raise TimeoutError(name)
        time.sleep(0.06)


@contextmanager
def private_accessibility():
    # The disposable session bus intentionally cannot auto-start services.
    # Provide its own registry, with no connection to a real desktop.
    require_private_desktop()
    children = []

    def start(name, *args):
        exe = next((path for base in ("/usr/lib", "/usr/libexec", "/usr/lib/at-spi2-core")
                    if (path := Path(base) / name).is_file()), None)
        if not exe:
            raise FileNotFoundError(name)
        children.append(subprocess.Popen([exe, *args], start_new_session=True))

    try:
        start("at-spi-bus-launcher", "--launch-immediately")
        bus = dbus.SessionBus(private=True)
        wait_for(lambda: bus.name_has_owner("org.a11y.Bus"), "private accessibility bus")
        address = dbus.Interface(bus.get_object("org.a11y.Bus", "/org/a11y/bus"),
                                 "org.a11y.Bus").GetAddress()
        registry = dbus.bus.BusConnection(str(address))
        if not registry.name_has_owner("org.a11y.atspi.Registry"):
            start("at-spi2-registryd")
            wait_for(lambda: registry.name_has_owner("org.a11y.atspi.Registry"), "private registry")
        yield
    finally:
        for child in reversed(children):
            if child.poll() is None:
                child.terminate()
                try:
                    child.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    os.killpg(child.pid, signal.SIGKILL)
                    child.wait()


def activate_usage_via_atspi(js):
    require_private_desktop()
    import gi
    gi.require_version("Atspi", "2.0")
    from gi.repository import Atspi

    # Resolve labels in the active locale, then navigate using the native
    # accessibility tree and the actual button action, without a JS click.
    labels = js("""
        return Object.fromEntries(Array.from(
            document.querySelectorAll('[data-testid^=settings-group-]'),
            el => [el.dataset.testid.slice('settings-group-'.length), el.innerText.trim()]
        ))
    """)
    assert len(set(labels.values())) == 12 and all(labels.values())
    # Older libatspi uses PUSH_BUTTON for the same role.
    button_role = Atspi.Role.BUTTON if hasattr(Atspi.Role, "BUTTON") else Atspi.Role.PUSH_BUTTON
    Atspi.init()

    def find_usage():
        context = GLib.MainContext.default()
        for _ in range(100):
            if not context.pending():
                break
            context.iteration(False)
        stack = [Atspi.get_desktop(0)]
        visible = {}
        while stack:
            node = stack.pop()
            if node is None:
                continue
            try:
                if node.get_role() == button_role and node.get_n_actions():
                    visible[node.get_name()] = node
                stack.extend(node.get_child_at_index(i) for i in range(node.get_child_count()))
            except GLib.Error:
                # An old document or modal may have disappeared mid-traversal.
                continue
        if all(label in visible for label in labels.values()):
            return visible[labels["usage"]]

    button = wait_for(find_usage, "twelve named settings actions in the AT-SPI tree")
    assert button.do_action(0), "AT-SPI failed to activate usage"
    print("PASS AT-SPI exposes all 12 settings actions and activates total usage")


@contextmanager
def private_kwin():
    require_private_desktop()
    runtime = ROOT / "run"
    assert Path(os.environ["XDG_RUNTIME_DIR"]) == runtime
    assert not (runtime / "wayland-smoke").exists()
    os.environ.pop("DISPLAY", None)
    os.environ["QT_QPA_PLATFORM"] = "wayland"
    kwin = subprocess.Popen(["kwin_wayland","--virtual","--no-lockscreen",
          "--no-global-shortcuts","--no-kactivities","--width","1680",
          "--height","1050","--socket","wayland-smoke"], start_new_session=True)
    try:
        wait_for(lambda: (runtime / "wayland-smoke").is_socket(), "private Wayland socket", 12)
        os.environ["WAYLAND_DISPLAY"] = "wayland-smoke"
        yield
    finally:
        if kwin.poll() is None:
            kwin.terminate()
            try:
                kwin.wait(timeout=5)
            except subprocess.TimeoutExpired:
                os.killpg(kwin.pid, signal.SIGKILL)
                kwin.wait(timeout=5)


class Login(dbus.service.Object):
    """Simulate logind with a real transferable FD on the disposable bus."""
    @dbus.service.method("org.freedesktop.login1.Manager", in_signature="ssss", out_signature="h")
    def Inhibit(self, what, who, why, mode):
        if (what, who, mode) != ("idle", "PrismRover", "block") or not why:
            raise dbus.DBusException("bad request")
        if (ROOT / ".deny-power").exists():
            raise dbus.DBusException("denied")
        read, write = os.pipe()
        marker = ROOT / (".inhibited-" + str(read))
        marker.touch()
        def released(*_):
            os.close(read)
            marker.unlink()
            return False
        GLib.io_add_watch(read, GLib.IO_HUP, released)
        fd = dbus.types.UnixFd(write)
        os.close(write)
        return fd


class Panel(dbus.service.Object):
    @dbus.service.method(WATCHER, in_signature="s", out_signature="", sender_keyword="sender")
    def RegisterStatusNotifierItem(self, item, sender=None):
        if item.startswith("/"):
            record = [sender, item]
        else:
            record = [item, "/StatusNotifierItem"]
        temp = ROOT / ".next"
        temp.write_text(json.dumps(record))
        temp.replace(ROOT / ".item")

    @dbus.service.method(PROPS, in_signature="ss", out_signature="v")
    def Get(self, interface, name):
        return self.GetAll(interface)[name]

    @dbus.service.method(PROPS, in_signature="s", out_signature="a{sv}")
    def GetAll(self, interface):
        assert interface == WATCHER
        return {
            "IsStatusNotifierHostRegistered": dbus.Boolean(not (ROOT / ".unplug").exists()),
            "ProtocolVersion": dbus.Int32(0),
            "RegisteredStatusNotifierItems": dbus.Array([], signature="s"),
        }


class Response(dbus.service.Object):
    @dbus.service.signal("org.freedesktop.portal.Request", signature="ua{sv}")
    def Response(self, status, args):
        pass


class Portal(dbus.service.Object):
    @dbus.service.method(PROPS, in_signature="ss", out_signature="v")
    def Get(self, interface, name):
        return self.GetAll(interface)[name]

    @dbus.service.method(PROPS, in_signature="s", out_signature="a{sv}")
    def GetAll(self, interface):
        return {"version": dbus.UInt32(4)} if interface == PICKER else {}

    # Signal before returning the request path. A client that subscribes
    # after the method call can miss this response on a fast session bus.
    def shortcut_response(self, sender, options, result, code=0):
        unique = sender[1:].replace(".", "_")
        path = f"/org/freedesktop/portal/desktop/request/{unique}/{options['handle_token']}"
        request = Response(self.connection, path)
        request.Response(code, result)
        request.remove_from_connection()
        return path

    @dbus.service.method(HOTKEYS, in_signature="a{sv}", out_signature="o", sender_keyword="sender")
    def CreateSession(self, options, sender=None):
        self.owner = sender
        unique = sender[1:].replace(".", "_")
        self.session = f"/org/freedesktop/portal/desktop/session/{unique}/{options['session_handle_token']}"
        return self.shortcut_response(sender, options, {"session_handle": self.session})

    @dbus.service.method(HOTKEYS, in_signature="oa(sa{sv})sa{sv}", out_signature="o",
                         sender_keyword="sender")
    def BindShortcuts(self, handle, chords, parent, options, sender=None):
        assert sender == self.owner and handle == self.session
        [(self.shortcut, chord)] = chords
        assert chord["preferred_trigger"] == "CTRL+ALT+SHIFT+p" and chord["description"]
        if (ROOT / ".deny").exists():
            return self.shortcut_response(sender, options, {}, 1)
        if (ROOT / ".hold").exists():
            (ROOT / ".asking").touch()
            return f"/org/freedesktop/portal/desktop/request/{sender[1:].replace('.', '_')}/{options['handle_token']}"
        trigger = "Ctrl+Shift+P" if (ROOT / ".remapped").exists() else "Ctrl+Shift+Alt+P"
        shortcuts = dbus.Array([(self.shortcut, {"trigger_description": trigger})], signature="(sa{sv})")
        return self.shortcut_response(sender, options, {"shortcuts": shortcuts})

    @dbus.service.signal(HOTKEYS, signature="osta{sv}")
    def Activated(self, session, action, timestamp, options):
        pass

    @dbus.service.signal(HOTKEYS, signature="oa(sa{sv})")
    def ShortcutsChanged(self, session, shortcuts):
        pass

    @dbus.service.method(FIXTURE, in_signature="s", out_signature="")
    def ReportWindow(self, fields):
        (ROOT / ".kwin-window").write_text(fields)

    @dbus.service.method(FIXTURE, in_signature="s", out_signature="s")
    def Fire(self, mode):
        if mode == "revoke":
            self.ShortcutsChanged(self.session, [])
        elif mode == "activate":
            self.Activated("/another/session", self.shortcut, 1, {})
            self.Activated(self.session, self.shortcut, 2, {})
        return self.owner

    @dbus.service.method(PICKER, in_signature="ssa{sv}", out_signature="o", sender_keyword="sender")
    def OpenFile(self, parent, title, options, sender=None):
        token = options["handle_token"]
        unique = sender[1:].replace(".", "_")
        path = f"/org/freedesktop/portal/desktop/request/{unique}/{token}"
        request = Response(self.connection, path)
        directory = bool(options.get("directory"))
        multiple = bool(options.get("multiple"))
        cancelled = (ROOT / ".cancel").exists()
        selection = [FOLDER] if directory else [FOLDER / f for f in FILES]
        if not multiple:
            selection = selection[:1]
        with (ROOT / ".requests").open("a") as out:
            print(json.dumps([directory, multiple, cancelled]), file=out)

        def answer():
            uris = dbus.Array([f.as_uri() for f in selection], signature="s")
            request.Response(1 if cancelled else 0, {} if cancelled else {"uris": uris})
            request.remove_from_connection()
            return False

        GLib.timeout_add(100, answer)
        return path


class Desktop:
    def __init__(self):
        require_private_desktop()
        self.bus = dbus.SessionBus()
        FOLDER.mkdir()
        for name in FILES:
            (FOLDER / name).write_text("{}")
        self.panel = subprocess.Popen([sys.executable, str(Path(__file__).resolve())])
        try:
            wait_for(lambda: (ROOT / ".ready").is_file(), "status watcher/portal startup")
        except BaseException:
            self.close()
            raise

    def close(self):
        self.panel.terminate()
        self.panel.wait(timeout=5)

    def stop_test_keyring(self):
        require_private_desktop()
        name = "org.freedesktop.secrets"
        daemon = dbus.Interface(self.bus.get_object("org.freedesktop.DBus", "/org/freedesktop/DBus"),
                                "org.freedesktop.DBus")
        pid = int(daemon.GetConnectionUnixProcessID(name))
        proc = Path("/proc") / str(pid)
        if ((proc / "exe").resolve().name != "gnome-keyring-daemon"
                or f"HOME={ROOT}".encode() not in (proc / "environ").read_bytes().split(b"\0")):
            raise RuntimeError("Not the smoke test keyring")
        os.kill(pid, signal.SIGTERM)
        wait_for(lambda: not self.bus.name_has_owner(name), "disconnected keyring")

    def menu(self):
        def get_menu():
            item = ROOT / ".item"
            if not item.exists():
                return None
            name, obj = json.loads(item.read_text())
            try:
                panel = self.bus.get_object(name, obj, introspect=False)
                path = panel.Get("org.kde.StatusNotifierItem", "Menu", dbus_interface=PROPS,
                                 signature="ss", timeout=1)
                menu = self.bus.get_object(name, path)
                return dbus.Interface(menu, "com.canonical.dbusmenu")
            except dbus.DBusException:
                return None

        return wait_for(get_menu, "StatusNotifierItem / dbusmenu registration")

    def verify_tray(self, invoke, js):
        assert invoke("prover_native_status")["integrations"]["tray"]
        menu = self.menu()

        def items():
            _, tree = menu.GetLayout(0, 1, dbus.Array([], signature="s"), timeout=2)
            return {str(props["label"]).replace("_", ""): (idx, props)
                    for idx, props, _ in tree[2] if "label" in props}

        def pending():
            return next((p for label, (_, p) in items().items()
                         if label.startswith("Needs you") and label.endswith("7")),
                        None)

        invoke("prover_update_tray_pending", count=7, running=2, online=False, zh=False)
        assert not wait_for(pending, "offline count").get("enabled", True)
        invoke("prover_update_tray_pending", count=7, running=2, online=True, zh=False)
        wait_for(lambda: (pending() or {"enabled": False}).get("enabled", True), "online count")
        current = items()
        assert any(k.startswith("Active tasks") and k.endswith("2") for k in current)
        assert all("icon-data" not in props and not props.get("icon-name")
                   for _, props in current.values())
        view = display.Display()
        try:
            window = wait_for(lambda: self.main_window(view), "visible main GTK window")
            js("""localStorage.setItem("prismrover.interface.v1", JSON.stringify({closeWindow:"tray"}));
              window.dispatchEvent(new StorageEvent("storage",{key:"prismrover.interface.v1"}));""")
            self.request_close(view, window)
            wait_for(lambda: window.get_attributes().map_state != X.IsViewable, "hide to tray")
            settings_id, _ = current["Settings…"]
            menu.Event(settings_id, "clicked", dbus.Int32(0), dbus.UInt32(0), timeout=3)
            wait_for(lambda: window.get_attributes().map_state == X.IsViewable, "restore from tray")
            wait_for(lambda: js("return !!document.querySelector('[data-testid=settings-nav-groups]')"),
                     "tray click opened workbench settings")
        finally:
            view.close()
        print("PASS real GTK tray status, native close to background, Settings restores WebView")

    def verify_kwin(self, invoke, js):
        require_private_desktop()
        assert "DISPLAY" not in os.environ and os.environ["WAYLAND_DISPLAY"] == "wayland-smoke"
        wait_for(lambda: invoke("plugin:window|is_maximized",label="main"),
                 "KWin maximized a native Wayland window")
        print("Native Wayland viewport", js("return [innerWidth,innerHeight,screen.width,screen.height]"))
        self.verify_portal(invoke)
        menu = self.menu()
        js("""localStorage.setItem("prismrover.interface.v1", JSON.stringify({closeWindow:"tray"}));
              window.dispatchEvent(new StorageEvent("storage",{key:"prismrover.interface.v1"}));""")
        path = ROOT / "window-test.js"
        report = ROOT / ".kwin-window"
        path.write_text("""
            const window = workspace.activeWindow;
            if (window) {
                callDBus("org.freedesktop.portal.Desktop","/org/freedesktop/portal/desktop",
                         "org.example.PrismRover.ShortcutTest","ReportWindow",
                         JSON.stringify({app: String(window.resourceClass), desktop:String(window.desktopFileName),
                            width:window.frameGeometry.width,height:window.frameGeometry.height,
                            borderless:window.noBorder, minimized:window.minimized}));
                window.closeWindow();
            }
        """)
        loader = dbus.Interface(self.bus.get_object("org.kde.KWin", "/Scripting"),"org.kde.kwin.Scripting")
        script = loader.loadScript(str(path))
        assert script >= 0
        dbus.Interface(self.bus.get_object("org.kde.KWin",f"/Scripting/Script{script}"),
                       "org.kde.kwin.Script").run(timeout=4)
        wait_for(report.exists, "KWin reported focused window")
        fields = json.loads(report.read_text())
        print("KWin window", fields)
        assert fields["width"] >= 1600 and fields["height"] >= 1000
        assert not fields["minimized"] and fields["borderless"] is False
        assert fields["app"] == "prism-rover-native"
        assert fields["desktop"].removesuffix(".desktop") == "prism-rover-native"
        wait_for(lambda: not invoke("plugin:window|is_visible",label="main"), "KWin close to tray")
        invoke("prover_update_tray_pending",count=0,running=0,online=True,zh=False)
        _, tree = menu.GetLayout(0,1,dbus.Array([],signature="s"),timeout=2)
        settings = next(i for i,p,_ in tree[2] if str(p.get("label","")).replace("_","") == "Settings…")
        menu.Event(settings,"clicked",dbus.Int32(0),dbus.UInt32(0),timeout=3)
        wait_for(lambda: invoke("plugin:window|is_visible",label="main"), "Wayland window restored")
        wait_for(lambda: js("return !!document.querySelector('[data-testid=settings-nav-groups]')"),
                 "Wayland settings")
        print("PASS native KWin Wayland window, maximize, XDG file chooser, hide and restore")

    def verify_shortcut_portal(self, invoke, js):
        require_private_desktop()
        assert os.environ["XDG_SESSION_TYPE"] == "wayland"
        view = display.Display()
        try:
            portal = dbus.Interface(self.bus.get_object(PORTAL, "/org/freedesktop/portal/desktop"), FIXTURE)
            window = wait_for(lambda: self.main_window(view), "GTK window for XDG shortcuts")

            def active():
                return invoke("prover_native_status")["integrations"]["shortcut"]

            action = "prover_set_window_shortcut"
            binding = "Mod+Alt+Shift+P"
            assert not active()
            for flag in (".deny", ".remapped"):
                (ROOT / flag).touch()
                try:
                    invoke(action, binding=binding)
                except RuntimeError:
                    pass
                else:
                    raise AssertionError("portal denial or remap cannot fall back to a global grab")
                (ROOT / flag).unlink()
                assert not active()
            invoke(action, binding=binding)
            assert active()
            portal.Fire("activate")
            wait_for(lambda: window.get_attributes().map_state != X.IsViewable, "XDG portal hidden")
            portal.Fire("activate")
            wait_for(lambda: window.get_attributes().map_state == X.IsViewable, "XDG portal restored")
            portal.Fire("activate")
            wait_for(lambda: window.get_attributes().map_state != X.IsViewable, "XDG portal re-hidden")
            owner = portal.Fire("revoke")
            wait_for(lambda: not active(), "portal shortcut revoked")
            wait_for(lambda: not self.bus.name_has_owner(owner), "portal client released on revoke")
            wait_for(lambda: window.get_attributes().map_state == X.IsViewable, "visible after loss")
            invoke(action, binding=binding)
            owner = portal.Fire("status")
            invoke(action, binding="")
            wait_for(lambda: not self.bus.name_has_owner(owner), "session ended on disable")
            (ROOT / ".hold").touch()
            js("""window.__TAURI_INTERNALS__.invoke('prover_set_window_shortcut',
                {binding: 'Mod+Alt+Shift+P'}).then(() => window.testBind='late', () => window.testBind='stopped')""")
            wait_for(lambda: (ROOT / ".asking").exists(), "pending desktop confirmation")
            owner = portal.Fire("status")
            invoke(action, binding="")
            wait_for(lambda: js("return window.testBind") == "stopped", "pending bind cancelled")
            wait_for(lambda: not self.bus.name_has_owner(owner), "pending session closed")
            assert not active()
        finally:
            view.close()
        print("PASS XDG shortcut portal on private D-Bus, denial, assignment, activation, revoke and cancel")

    def verify_settings(self, js):
        # Exercise the packaged WebKit view reached from the real tray. The
        # previous toolbar routed usage to a different, top-level surface.
        wait_for(lambda: js("""
            const nav = document.querySelector('[data-testid=settings-nav-groups]');
            const rows = nav?.querySelectorAll('[data-testid^=settings-group-]');
            return rows?.length === 12 && Array.from(rows).every(row => row.offsetHeight > 0);
        """), "three sections with twelve settings destinations")
        if os.environ.get("PRISM_TEST_ATSPI") == "1":
            activate_usage_via_atspi(js)
        else:
            js("document.querySelector('[data-testid=settings-group-usage]').click()")
        wait_for(lambda: js("""
            const usage = document.querySelector(
                '.settings-center[data-page=usage] [data-testid=usage-workspace]');
            return !!usage?.querySelector('[data-testid=usage-kpi-tokens], .usage-status[role=status]')
                && document.activeElement?.id === 'settings-page'
                && !Array.from(usage.querySelectorAll('select')).some(el => el.offsetHeight);
        """), "loaded usage in settings with page focus and themed controls")
        print("PASS WebKit settings navigation, total usage and keyboard focus")

    def verify_window_shortcut(self, invoke, js):
        # Record through the actual settings view. Only inject input into
        # the private X display, with no access to the host desktop.
        from Xlib import XK
        from Xlib.ext import xtest

        require_private_desktop()
        def registered():
            return invoke("prover_native_status")["integrations"]["shortcut"]

        assert not registered(), "application claimed a global shortcut on startup"
        try:
            invoke("prover_set_window_shortcut", binding="Mod+Shift+P")
        except RuntimeError:
            pass
        else:
            raise AssertionError("native accepted a reserved pin chord")
        assert not registered()
        js("document.querySelector('[data-testid=settings-group-shortcuts]').click()")
        wait_for(lambda: js("return !!document.querySelector('#settings-shortcuts')"), "shortcuts pane")
        row = "#settings-shortcuts [data-binding=window]"
        button = row + " .key-record"
        wait_for(lambda: js(f"return !!document.querySelector('{button}')?.offsetHeight"),
                 "global window key editor")
        view = display.Display()
        try:
            window = wait_for(lambda: self.main_window(view), "main GTK window")

            def press(*symbols):
                keys = [view.keysym_to_keycode(symbol) for symbol in symbols]
                assert all(keys)
                for key in keys:
                    xtest.fake_input(view, X.KeyPress, key)
                for key in reversed(keys):
                    xtest.fake_input(view, X.KeyRelease, key)
                view.sync()

            window.set_input_focus(X.RevertToParent, X.CurrentTime)
            window.configure(stack_mode=X.Above)
            def available():
                # Probe ownership from another X11 client. A registration
                # change can be committed before X processes the request.
                root = view.screen().root
                mask = X.ControlMask | X.Mod1Mask | X.ShiftMask
                key = view.keysym_to_keycode(XK.XK_p)
                failed = error.CatchError(error.BadAccess)
                root.grab_key(key, mask, False, X.GrabModeAsync, X.GrabModeAsync, onerror=failed)
                view.sync()
                if failed.get_error():
                    return False
                root.ungrab_key(key, mask)
                view.sync()
                return True

            window_chord = (XK.XK_Control_L, XK.XK_Alt_L, XK.XK_Shift_L, XK.XK_p)
            assert available()
            def record_shortcut():
                js(f"""const key=document.querySelector('{button}');
                    key.scrollIntoView(); key.focus(); key.click()""")
                wait_for(lambda: js(f"""return document.querySelector('{button}')
                        .getAttribute('aria-pressed')==='true'"""), "window shortcut recording")

            record_shortcut()
            press(XK.XK_Control_L, XK.XK_Shift_L, XK.XK_p)
            wait_for(lambda: js("""return /Toggle pin|切换置顶/.test(
                document.querySelector('.keyboard-settings [role=alert]')?.textContent)"""),
                "identify the conflicting in-app shortcut")
            assert not registered()
            record_shortcut()
            press(*window_chord)
            wait_for(registered, "user-selected global key binding")
            assert not available(), "requested key is not registered with the OS"
            press(*window_chord)
            wait_for(lambda: window.get_attributes().map_state != X.IsViewable, "global hide")
            press(*window_chord)
            wait_for(lambda: window.get_attributes().map_state == X.IsViewable, "global show")
            js(f"document.querySelector('{button} + button').click()")
            wait_for(lambda: not registered(), "global key released")
            wait_for(available, "X server released the global key")
            # After release the system combination AND pin must both reach
            # the focused WebView. An internal status flag is insufficient.
            window.set_input_focus(X.RevertToParent, X.CurrentTime)
            js("""window.testDeliveredKeys = [];
                window.addEventListener('keydown', function observe(ev) {
                    if (ev.key.toLowerCase() === 'p' && ev.ctrlKey && ev.shiftKey) {
                        window.testDeliveredKeys.push(ev.altKey);
                        if (window.testDeliveredKeys.length === 2)
                            window.removeEventListener('keydown', observe, true);
                    }
                }, true)""")
            press(*window_chord)
            press(XK.XK_Control_L, XK.XK_Shift_L, XK.XK_p)
            try:
                wait_for(lambda: js("return window.testDeliveredKeys") == [True, False],
                         "released key and pin key delivery")
            except TimeoutError:
                states = js("return [window.testDeliveredKeys, document.hasFocus()]")
                raise AssertionError(f"expected released key and pin key, got {states}") from None
            assert window.get_attributes().map_state == X.IsViewable
        finally:
            view.close()
        print("PASS opt-in native window binding, hide/show, release and delivery of Ctrl+Shift+P")

    def verify_pending(self, invoke, js):
        # The synthetic tray updates check formatting/enablement. This is the
        # real event path: 8 waiting RPCs -> WebKit -> D-Bus -> exact card.
        def rpc(method, **params):
            return invoke("prover_rpc_call", nodeId="probe", method=method, params=params)

        tid = next(t["id"] for t in rpc("thread.list")["threads"] if t["title"] == "File attachments")
        menu = self.menu()

        def matches(count):
            label = js("return document.querySelector('.side-inbox-toggle strong')?.textContent || '0'")
            if label != str(count):
                return False
            _, tree = menu.GetLayout(0, 1, dbus.Array([], signature="s"), timeout=2)
            for idx, props, _ in tree[2]:
                item = str(props.get("label", "")).replace("_", "")
                if not count and item in ("Nothing pending", "暂无待办"):
                    return True
                if (count and item.startswith(("Needs you", "待处理"))
                        and item.endswith("·   " + str(count)) and props.get("enabled", True)):
                    return idx
            return False

        js("""
          const threadId=__ID__;
          window.roverVerifiedAnswers=0;
          for(let n=1;n<=8;n++) {
            void window.__TAURI_INTERNALS__.invoke("prover_rpc_call",{
              nodeId:"probe",method:"question.ask",params:{threadId,title:"Tray "+n,
                questions:[{id:"q",prompt:"Tray decision "+n+"?",allowCustom:true,
                  options:[{id:"yes",label:"Yes"},{id:"no",label:"No"}]}]}
            }).then(()=>window.roverVerifiedAnswers++).catch(()=>{});
          }
        """.replace("__ID__", json.dumps(tid)))
        index = wait_for(lambda: matches(8), "eight actual requests in sidebar and tray", 15)
        menu.Event(index, "clicked", dbus.Int32(0), dbus.UInt32(0), timeout=3)
        wait_for(lambda: js("return document.querySelector('.decision-card')?.textContent.includes('Tray decision')"),
                 "tray event selected a pending request")
        assert matches(8), "opening the request must not reduce the pending total"
        rows = rpc("question.list")["questions"]
        assert len(rows) == 8
        for i, row in enumerate(rows):
            rpc("question.answer", questionId=row["id"], answers={"q": ["Yes"]})
            if not i:
                wait_for(lambda: matches(7), "seven remaining requests")
        wait_for(lambda: matches(0), "drawer and tray cleared")
        wait_for(lambda: js("return window.roverVerifiedAnswers===8"), "all eight callers received answers")
        print("PASS same live count on GTK tray and WebKit sidebar, open 8, answer 7, finish 0")

    @staticmethod
    def main_window(view):
        for w in view.screen().root.query_tree().children:
            try:
                if (w.get_attributes().map_state == X.IsViewable and w.get_geometry().width > 300
                        and w.get_wm_class() and view.intern_atom("WM_DELETE_WINDOW") in w.get_wm_protocols()):
                    return w
            except error.BadWindow:
                continue
        return None

    @staticmethod
    def request_close(view, window):
        delete = view.intern_atom("WM_DELETE_WINDOW")
        event = protocol.event.ClientMessage(window=window, client_type=view.intern_atom("WM_PROTOCOLS"),
                                             data=(32, [delete, X.CurrentTime, 0, 0, 0]))
        window.send_event(event, event_mask=X.NoEventMask)
        view.flush()

    def verify_power(self, invoke):
        require_private_desktop()
        def rpc(method, **params):
            return invoke("prover_rpc_call", nodeId="probe", method=method, params=params)
        def select(policy):
            rpc("desk.edit", action="power", text=policy)
        def reached(held, failed=False):
            st = rpc("thread.list")["desk"]
            return (st["awake"], st["powerFailed"]) == (held, failed) and (
                len(list(ROOT.glob(".inhibited-*"))) == int(held))
        assert reached(False)
        (ROOT / ".deny-power").touch()
        select("engine")
        wait_for(lambda: reached(False, True), "host reports rejected request")
        (ROOT / ".deny-power").unlink()
        select("app")
        rpc("desk.edit",action="heartbeat")
        wait_for(lambda: reached(True), "app lease")
        for _ in range(3):
            rpc("desk.edit", action="heartbeat")
        assert reached(True)
        select("tasks")
        wait_for(lambda: reached(False), "no work releases app lease")
        select("engine")
        wait_for(lambda: reached(True), "engine lease")
        select("system")
        wait_for(lambda: reached(False), "reset releases inhibitor FD")
        print("PASS desktop sleep policy, app, tasks, rejection, retry, single inhibitor, FD release")

    def verify_portal(self, invoke):
        assert invoke("prover_pick_local_folder") == str(FOLDER)
        cancel = ROOT / ".cancel"
        cancel.touch()
        assert invoke("prover_pick_local_folder") is None
        cancel.unlink()
        assert [json.loads(line) for line in (ROOT / ".requests").read_text().splitlines()] == [
            [True, False, False], [True, False, True]
        ]
        print("PASS XDG FileChooser folder and cancellation")


if __name__ == "__main__":
    require_private_desktop()
    DBusGMainLoop(set_as_default=True)
    bus = dbus.SessionBus()
    tray = dbus.service.BusName(WATCHER, bus=bus, do_not_queue=True)
    portal = dbus.service.BusName(PORTAL, bus=bus, do_not_queue=True)
    login = dbus.service.BusName("org.freedesktop.login1", bus=bus, do_not_queue=True)
    inhibitor = Login(login, "/org/freedesktop/login1")
    panel = Panel(tray, "/StatusNotifierWatcher")
    chooser = Portal(portal, "/org/freedesktop/portal/desktop")
    (ROOT / ".ready").touch()
    GLib.MainLoop().run()


def prepare_project(invoke):
    repo = ROOT / "workspace"
    repo.mkdir()
    subprocess.run(["git", "init", "-q", "-b", "main"], cwd=repo, check=True)
    subprocess.run(["git", "-c", "user.name=Smoke", "-c", "user.email=test@example.invalid",
                    "commit", "-q", "--allow-empty", "-m", "init"], cwd=repo, check=True)

    def rpc(method, **params):
        return invoke("prover_rpc_call", nodeId="probe", method=method, params=params)

    rpc("repo.add", path=str(repo))
    worktree = rpc("worktree.list")["worktrees"][0]["id"]
    # Never start an agent. A regular draft is sufficient to test the file picker.
    rpc("thread.create", title="File attachments", provider="codex",
        policy="request_review", worktreeId=worktree)
    return worktree


def no_tray_close(invoke, js, worktree):
    invoke("prover_rpc_call", nodeId="probe", method="pty.create",
           params={"worktreeId": worktree, "title": "protected", "shell": "/bin/cat"})
    (ROOT / ".unplug").touch()
    view = display.Display()
    try:
        window = wait_for(lambda: Desktop.main_window(view), "visible window without tray")
        Desktop.request_close(view, window)
        wait_for(lambda: js("return !!document.querySelector('.quit-actions .quit-stop')"),
                 "busy host confirmation without tray")
        assert window.get_attributes().map_state == X.IsViewable
        assert invoke("prover_rpc_call", nodeId="probe", method="engine.status",
                      params={})["activePtys"] == 1
        print("PASS tray host unavailable → close prompts, busy terminal stays active")
    finally:
        view.close()
        (ROOT / ".unplug").unlink()


def verify_tls(app, invoke, attempt):
    """Real WSS to a second proverd. The same pin must survive WebView recreation."""
    import hashlib
    import ssl

    private = ROOT / "direct"
    private.mkdir(exist_ok=True)
    runtime = private / "state/daemon.json"
    env = dict(os.environ, HOME=str(private), PRISM_ROVER_DATA_DIR=str(private / "state"),
               PRISM_ROVER_CONFIG_DIR=str(private / "cfg"), PRISM_ROVER_CLI_DISCOVERY="explicit")
    def sidecar(program, *args, data=None, expected=0):
        result = subprocess.run([str(app.parent / program), *args], env=env, cwd=private,
                                input=data, capture_output=True, timeout=12)
        assert result.returncode == expected, f"{program} command failed ({result.returncode})"
        return result.stdout.decode().strip()
    runtime.unlink(missing_ok=True)
    proc = subprocess.Popen(
        [str(app.parent / "proverd"), "--direct-only", "--tls", "--listen", "127.0.0.1:0"],
        cwd=private,
        env=env,
        stdout=subprocess.DEVNULL,
    )
    try:
        wait_for(runtime.exists, "direct TLS host", seconds=12)
        info = json.loads(runtime.read_text())
        assert info["pid"] == proc.pid
        assert info["localWsUrl"].startswith("wss://127.0.0.1:") and info["authToken"]
        der = ssl.PEM_cert_to_DER_cert((private / "state/dtls_cert.pem").read_text())
        fp = "sha-256 " + hashlib.sha256(der).digest().hex(":").upper()
        if attempt:
            assert invoke("prover_list_pinned_hosts")["desktop-check"] == fp
        params = dict(nodeId="pinned", wsUrl=info["localWsUrl"], pinnedFingerprint=fp,
                      authToken=info["authToken"], linkKind="lan_direct")
        assert invoke("prover_connect_node", params=params)["connected"]
        if not attempt:
            assert invoke("prover_pin_host_fingerprint", hostId="desktop-check", fingerprint=fp) == fp
        # An endpoint alias and a durable host ID are the same trust decision.
        node_id = invoke("prover_rpc_call", nodeId="pinned", method="node.info", params={})["id"]
        alias = info["localWsUrl"].replace("wss:", "https:").removesuffix("/ws")
        assert invoke("prover_pin_host_fingerprint", hostId=alias, fingerprint=fp, expectedHost=node_id) == fp
        for fields in [{}, {"previousFingerprint":"22" * 32}]:
            try:
                invoke("prover_pin_host_fingerprint", hostId=info["localWsUrl"],
                       fingerprint="11" * 32, expectedHost=node_id, **fields)
            except RuntimeError as err:
                assert str(err) == "native command failed: prover_pin_host_fingerprint"
            else:
                raise AssertionError("quiet pin replacement succeeded")
        saved = invoke("prover_list_pinned_hosts")
        assert saved[info["localWsUrl"]] == saved["node:" + node_id] == fp
        # Failed replacement must leave the original connection and persisted pin intact.
        for invalid in [None, "00" * 32]:
            try:
                invoke("prover_connect_node", params=dict(params, pinnedFingerprint=invalid))
            except RuntimeError as err:
                assert str(err) == "native command failed: prover_connect_node"
            else:
                raise AssertionError("unexpected WSS success without matching certificate")
            assert invoke("prover_list_pinned_hosts")["desktop-check"] == fp
            node = invoke("prover_rpc_call", nodeId="pinned", method="node.info", params={})
            assert node["dtlsFingerprint"] == fp
        digest = hashlib.sha256(os.urandom(32)).hexdigest().encode()
        def request_peer():
            raw = sidecar("proverd", "--ssh-request", data=digest)
            assert info["authToken"] not in raw and digest.decode() not in raw
            return json.loads(raw)
        reg = request_peer()
        assert reg["access"] == "pending" and reg["nodeId"] == node_id and reg["fingerprint"] == fp
        for role in ("view", "control", "revoke"):
            sidecar("prover", "--data-dir", str(private / "state"), "device", role, reg["deviceId"])
            if role != "revoke":
                assert request_peer()["access"] == role
        again = request_peer()
        assert again["access"] == "pending" and again["deviceId"] != reg["deviceId"]
        sidecar("prover", "--data-dir", str(private / "state"), "device", "revoke", again["deviceId"])
        assert sidecar("proverd", "--ssh-service", "status") == "running"
        def rpc(method, **params):
            return invoke("prover_rpc_call", nodeId="pinned", method=method, params=params)
        terminal = rpc("pty.create", cwd=str(private), shell="/bin/sh")["session"]["id"]
        assert sidecar("proverd", "--ssh-service", "status") == "busy"
        sidecar("proverd", "--ssh-service", "stop", expected=5)
        assert rpc("engine.status")["activePtys"] == 1
        rpc("pty.attach", sessionId=terminal)
        epoch = rpc("pty.takeControl", sessionId=terminal)["controlEpoch"]
        rpc("pty.input", sessionId=terminal, data="exit\r", controlEpoch=epoch)
        wait_for(lambda: not rpc("engine.status")["busy"], "SSH idle host", seconds=5)
        invoke("prover_disconnect_node", nodeId="pinned")
        assert sidecar("proverd", "--ssh-service", "stop") == "stopped"
        assert proc.wait(timeout=5) == 0
        print("PASS SSH pending, view, control, revoke, busy protection and authenticated idle shutdown")
        print("PASS native WSS valid pin, missing and wrong pin rejected, original preserved")
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait(timeout=5)


def verify_upload(app, js):
    # A WebDriver-controlled WebView consumes file input activation before
    # run-file-chooser. Exercise Ctrl+U in a normal window on our private X server.
    from Xlib import XK
    from Xlib.ext import xtest
    wait_for(lambda: js("""
        const e=document.querySelector('[role=textbox][contenteditable=true]');
        return !!e?.getClientRects().length && !document.querySelector('.decision-card');
    """), "ready WebKit composer after the last decision")
    view = display.Display()
    proc = subprocess.Popen([str(app)], start_new_session=True)
    try:
        def find():
            for w in view.screen().root.query_tree().children:
                try:
                    name = w.get_full_property(view.intern_atom("_NET_WM_PID"), X.AnyPropertyType)
                    if (name and int(name.value[0]) == proc.pid
                            and w.get_attributes().map_state == X.IsViewable
                            and w.get_geometry().width > 300):
                        return w
                except error.BadWindow:
                    continue
            return None

        win = wait_for(find, "parallel non-automated window", 12)
        ctrl = view.keysym_to_keycode(XK.XK_Control_L)

        def press(key, modifier=None):
            win.configure(stack_mode=X.Above)
            win.set_input_focus(X.RevertToParent, X.CurrentTime)
            code = view.keysym_to_keycode(key)
            if modifier:
                xtest.fake_input(view, X.KeyPress, modifier)
            xtest.fake_input(view, X.KeyPress, code)
            xtest.fake_input(view, X.KeyRelease, code)
            if modifier:
                xtest.fake_input(view, X.KeyRelease, modifier)
            view.sync()

        def received():
            rows = [json.loads(line) for line in (ROOT / ".requests").read_text().splitlines()]
            return rows.count([False, True, False])

        # Focus the only seeded conversation in this window, then focus its
        # editor via the same shortcut. The other WebView can have a different
        # layout. A new draft is unavailable in this no-agent fixture.
        # Ctrl+U outside the editor opens Usage. Wait for positive evidence
        # of editor focus: selecting a single typed character gives WebKit
        # ownership of PRIMARY on this private Xvfb (no clipboard reads).
        shift = view.keysym_to_keycode(XK.XK_Shift_L)
        primary = view.intern_atom("PRIMARY")
        assert not received() and not view.get_selection_owner(primary)

        def focused():
            assert proc.poll() is None, "upload window exited"
            press(XK.XK_1, ctrl)
            time.sleep(0.25)
            press(XK.XK_x)
            press(XK.XK_Left, shift)
            try:
                return wait_for(lambda: view.get_selection_owner(primary),
                                "focused editor selection", seconds=0.35)
            except TimeoutError:
                return None

        wait_for(focused, "seeded conversation focus in second WebKit", 15)
        press(XK.XK_BackSpace)
        press(XK.XK_u, ctrl)
        assert wait_for(received, "multi-file portal request") == 1, "duplicate portal request"
        print("PASS native WebKit composer Ctrl+1 then Ctrl+U selected multiple files through XDG")
    finally:
        view.close()
        proc.terminate()
        try:
            proc.wait(timeout=6)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait(timeout=5)


def decoded_invitation(js):
    # Exercise the actual pixels; never log or save the capability or put
    # it in argv. The application already ships this offline QR decoder.
    encoded = js("""const c=document.querySelector('.pair-qr canvas');
        if(!c||!c.getContext('2d').getImageData(0,0,1,1).data[3])return null;
        return c.toDataURL('image/png').split(',')[1];""")
    if not encoded:
        return None
    script = """const {PNG} = require("pngjs");
        const {data,width,height}=PNG.sync.read(Buffer.from(require("fs").readFileSync(0,"utf8"),"base64"));
        const result=require("jsqr")(new Uint8ClampedArray(data),width,height);
        if(!result)process.exit(1);
        process.stdout.write(result.data);"""
    decoded = subprocess.run(
        ["node", "-e", script], cwd=Path(__file__).resolve().parents[2],
        input=encoded, text=True, capture_output=True, timeout=8, check=True)
    return json.loads(decoded.stdout)


def verify_sharing(invoke, js, request, session, record):
    def rpc(method, node="probe", **params):
        return invoke("prover_rpc_call", nodeId=node, method=method, params=params)

    def click(selector):
        wait_for(lambda: js(f"return !!document.querySelector({json.dumps(selector + ':not(:disabled)')})"),
                 f"enabled {selector}")
        elem = request(session + "/element", {"using": "css selector", "value": selector})
        key = elem["element-6066-11e4-a52e-4f735466cecf"]
        request(session + f"/element/{key}/click", {})

    def refused(command, **kwargs):
        try:
            invoke(command, **kwargs)
        except RuntimeError as err:
            assert str(err) == "native command failed: " + command
        else:
            raise AssertionError(f"expected {command} to fail closed")

    directory = rpc("device.list")
    assert directory["managed"] and not directory["remote"] and not directory["endpoints"]
    assert [r["ip"] for r in directory["addresses"]] == ["127.0.0.1"]
    refused("prover_rpc_call", nodeId="probe", method="device.invite", params={})
    refused("prover_rpc_call", nodeId="probe", method="engine.setRemote",
            params={"enabled": True, "address": "0.0.0.0"})
    click("[data-testid=settings-group-host]")
    # A stale device list used to briefly enable Pair, then unmount it under
    # the pointer while the active endpoint was being fetched. Count actual
    # rendered buttons rather than retrying a stale WebDriver element.
    js("""window.__issueMounts=0;
        window.__earlyIssue=false;
        const selector='[data-testid=pair-issue]';
        window.__issueObserver=new MutationObserver(records=>{
          if(document.querySelector(selector+':enabled') && !document.querySelector('.pair-endpoint code'))
            window.__earlyIssue=true;
          for(const r of records) for(const n of r.addedNodes)
            if(n.nodeType===1) window.__issueMounts+=
              Number(n.matches(selector))+n.querySelectorAll(selector).length;
        });
        window.__issueObserver.observe(document.body,{subtree:true,childList:true});
        return true;""")
    click(".pair-host .pair-start")
    wait_for(lambda: js("return !!document.querySelector('.pair-endpoint code')"),
             "live host endpoint")
    mounts, early = js("window.__issueObserver.disconnect();return [window.__issueMounts,window.__earlyIssue];")
    assert not early, "pairing was enabled with the previous directory before the endpoint was ready"
    assert mounts == 1, f"pair action replaced during sharing transition ({mounts} mounts)"
    click("[data-testid=pair-issue]")
    code = wait_for(lambda: decoded_invitation(js), "scannable one-time QR")
    endpoint, = code["urls"]
    assert endpoint.startswith("wss://127.0.0.1:") and endpoint.endswith("/ws")
    assert code["host"] == rpc("node.info")["id"]
    assert rpc("device.list")["endpoints"] == [endpoint]
    assert rpc("engine.setRemote", enabled=True, address="127.0.0.1")["remote"]
    assert rpc("device.list")["endpoints"] == [endpoint]
    common = {"nodeId":"peer","wsUrl":endpoint, "linkKind":"lan_direct",
              "pinnedFingerprint":code["fingerprint"]}
    refused("prover_connect_node", params=dict(common, authToken=record["authToken"]))
    pair = dict(common, wsUrl=endpoint.removesuffix("/ws") + "/pair", authToken=code["invite"])
    invoke("prover_connect_node", params=pair)
    device = rpc("device.pair", "peer", name="Smoke device")
    invoke("prover_disconnect_node", nodeId="peer")
    refused("prover_connect_node", params=pair)
    mobile = dict(common, authToken=device["token"])
    refused("prover_connect_node", params=mobile)
    wait_for(lambda: js("return !document.querySelector('.pair-qr')"), "hide consumed QR")
    click(".pair-device .pair-tools button:first-child")
    wait_for(lambda: rpc("device.list")["devices"][0]["access"] == "view", "read only")
    invoke("prover_connect_node", params=mobile)
    assert rpc("device.access", "peer")["access"] == "view"
    refused("prover_rpc_call", nodeId="peer", method="engine.setRemote", params={"enabled":False})
    click(".pair-device .pair-tools button:first-child")
    wait_for(lambda: js("return !!document.querySelector('[data-testid=confirm-device-access]')"), "preview control grant")
    assert rpc("device.access", "peer")["access"] == "view"
    click("[data-testid=confirm-device-access]")
    wait_for(lambda: rpc("device.access","peer")["access"]=="control", "live control grant")
    for action in ("power", "heartbeat", "retention"):
        refused("prover_rpc_call", nodeId="peer", method="desk.edit", params={"action":action,"text":"engine","days":7})
    refused("prover_rpc_call", nodeId="peer", method="device.invite", params={})
    click(".pair-host header .pair-stop")
    wait_for(lambda: not rpc("engine.status")["remote"], "remote switch off")
    wait_for(lambda: not any(row["nodeId"]=="peer" for row in invoke("prover_list_connections")),
             "control link closed")
    refused("prover_connect_node", params=mobile)
    assert rpc("node.info")["id"] == code["host"]
    print("PASS desktop WSS switch, decoded QR, single use, pending/view/control, disconnect")
