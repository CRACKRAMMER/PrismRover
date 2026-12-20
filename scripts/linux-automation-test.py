"""Exercise the real AT-SPI backend on a disposable KWin desktop and bus."""
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time


def run_fixture():
    import gi
    gi.require_version("Gtk", "3.0")
    from gi.repository import Gtk
    window = Gtk.Window(title="Rover fixture")
    button = Gtk.Button(label="Confirm fixture")
    button.connect("clicked", lambda b: b.set_label("Confirmed"))
    window.add(button)
    window.show_all()
    Gtk.main()


def run_test(host, engine):
    compositor = subprocess.Popen(["kwin_wayland", "--virtual", "--no-lockscreen",
                                   "--socket", os.environ["WAYLAND_DISPLAY"]])
    try:
        for _ in range(100):
            if (Path(os.environ["XDG_RUNTIME_DIR"]) / os.environ["WAYLAND_DISPLAY"]).is_socket():
                break
            time.sleep(.1)
        else:
            raise RuntimeError("KWin startup timeout")
        subprocess.run(["gdbus", "call", "--session", "--dest", "org.a11y.Bus",
                        "--object-path", "/org/a11y/bus", "--method", "org.a11y.Bus.GetAddress"],
                       check=True, stdout=subprocess.DEVNULL)
        registry = subprocess.Popen(["/usr/lib/at-spi2-registryd"])
        time.sleep(.25)
        fixture = subprocess.Popen([sys.executable, __file__, "fixture"])
        try:
            subprocess.run(["node", str(Path(__file__).with_name("engine-automation.mjs")), host, engine],
                           check=True, timeout=50)
        finally:
            fixture.terminate()
            fixture.wait()
            registry.terminate()
            registry.wait(timeout=5)
    finally:
        compositor.terminate()
        compositor.wait(timeout=8)


if __name__ == "__main__":
    if sys.argv[1] == "fixture":
        run_fixture()
    elif sys.argv[1] == "test":
        run_test(*sys.argv[2:])
    else:
        with tempfile.TemporaryDirectory(prefix="rover-atspi-") as home:
            env = dict(HOME=home, PATH=os.environ["PATH"], TMPDIR=home, LANG="C.UTF-8",
                       XDG_RUNTIME_DIR=home, XDG_CURRENT_DESKTOP="rovertest",
                       WAYLAND_DISPLAY="wayland-rover", GDK_BACKEND="wayland",
                       GTK_MODULES="atk-bridge", ROVER_ATSPI_FIXTURE="1")
            subprocess.run(["dbus-run-session", "--", sys.executable, str(Path(__file__).resolve()),
                            "test", *[str(Path(arg).resolve()) for arg in sys.argv[1:]]],
                           cwd=home, env=env, check=True)
