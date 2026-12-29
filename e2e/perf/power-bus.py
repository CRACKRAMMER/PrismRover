"""Run only the test Login service, never the user session or system bus."""
from pathlib import Path
import sys

root = Path.cwd()
if not root.name.startswith("rover-power-") or not (root / ".test-scope").is_file():
    raise RuntimeError("power service requires an isolated test root")
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "desktop"))
from native_shell import dbus, Login, GLib, DBusGMainLoop

DBusGMainLoop(set_as_default=True)
bus = dbus.bus.BusConnection(f"unix:path={root}/bus")
login = dbus.service.BusName("org.freedesktop.login1", bus=bus, do_not_queue=True)
service = Login(login, "/org/freedesktop/login1")
(root / ".ready").touch()
GLib.MainLoop().run()

