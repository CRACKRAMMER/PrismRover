"""Run the packaged WebView in a private bus, vault, runtime and X server."""

import base64
import json
import os
import secrets
import signal
import socket
import subprocess
import sys
import tempfile
import time
import urllib.request
from pathlib import Path


def free_port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def check(app):
    sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "e2e/desktop"))
    from native_shell import Desktop, require_private_desktop, no_tray_close, verify_tls, prepare_project, verify_upload, verify_sharing
    require_private_desktop()
    root = Path.home()
    # An extracted AppImage needs its AppRun entrypoint for WebKit/GTK
    # relocation. Check PID ownership against the actual packaged sidecars.
    native = app.parent / "usr/bin/prism-rover-native" if app.name == "AppRun" else app
    assert native.is_file() and not native.is_symlink()
    runtime = root / "data/daemon.json"
    assert Path.cwd() == root and not runtime.exists()
    # Model a returning user's empty workspace. The UI should request startup by itself.
    runtime.parent.mkdir()
    (runtime.parent / "proverd.db").touch()
    keyring = subprocess.run(
        ["gnome-keyring-daemon", "--unlock", "--components=secrets"],
        input=secrets.token_bytes(24).hex().encode(),
        capture_output=True,
        check=True,
        timeout=10,
    )
    for line in keyring.stdout.decode().splitlines():
        key, _, val = line.partition("=")
        if key == "GNOME_KEYRING_CONTROL":
            os.environ[key] = val
    port = free_port()
    driver = subprocess.Popen(
        ["tauri-driver", "--port", str(port), "--native-port", str(free_port())],
        start_new_session=True,
    )
    base = f"http://127.0.0.1:{port}"
    session = None
    marker = secrets.token_hex(18)

    def request(path, data=None, method=None):
        req = urllib.request.Request(
            base + path,
            method=method,
            data=None if data is None else json.dumps(data).encode(),
            headers={"Content-Type": "application/json"},
        )
        with urllib.request.urlopen(req, timeout=30) as response:
            return json.load(response)["value"]

    def capture(page):
        if os.environ.get("PRISM_TEST_SETTINGS_CAPTURE") == "1":
            # Only the app WebView on two known settings pages. Never export
            # the screen, pairing flow or account configuration.
            assert js("return document.querySelector('.settings-center')?.dataset.page") == page
            png = base64.b64decode(request(session + "/screenshot"), validate=True)
            assert png.startswith(b"\x89PNG\r\n\x1a\n")
            (root / f"desktop-{page}.png").write_bytes(png)

    def invoke(command, **params):
        reply = request(
            session + "/execute/async",
            {
                "script": """const [name,args,cb]=arguments;
            window.__TAURI_INTERNALS__.invoke(name,args).then(v=>cb({ok:true,v}),()=>cb({ok:false}));""",
                "args": [command, params],
            },
        )
        if not reply["ok"]:
            raise RuntimeError("native command failed: " + command)
        return reply.get("v")

    def js(script):
        return request(session + "/execute/sync", {"script": script, "args": []})

    desktop = None
    try:
        desktop = Desktop()
        for _ in range(100):
            try:
                request("/status")
                break
            except OSError:
                time.sleep(0.1)
        original = None
        for attempt in range(2):
            value = request(
                "/session",
                {
                    "capabilities": {
                        "alwaysMatch": {"tauri:options": {"application": str(app)}}
                    }
                },
            )
            session = "/session/" + value["sessionId"]
            for _ in range(120):
                if request(
                    session + "/execute/sync",
                    {
                        "script": "return !!window.__TAURI_INTERNALS__ && !!document.querySelector('#root > *')",
                        "args": [],
                    },
                ):
                    break
                time.sleep(0.2)
            else:
                raise RuntimeError("WebView failed to mount")
            for _ in range(120):
                if (
                    runtime.is_file()
                    and invoke("prover_local_engine_status")["running"]
                ):
                    break
                time.sleep(0.2)
            else:
                raise RuntimeError("workspace did not start its packaged sidecar")
            # A concurrent/repeated start must reuse the daemon from boot.
            boot_pid = json.loads(runtime.read_text())["pid"]
            invoke("prover_local_engine_start", remoteEnabled=False)
            record = json.loads(runtime.read_text())
            pid = record["pid"]
            assert pid == boot_pid
            assert (
                Path(f"/proc/{pid}/exe").resolve() == (native.parent / "proverd").resolve()
            )
            if attempt:
                assert pid == original, "reopen replaced a live sidecar"
            original = pid
            assert record["localWsUrl"].startswith("ws://127.0.0.1:")
            invoke(
                "prover_connect_node",
                params={
                    "nodeId": "probe",
                    "wsUrl": record["localWsUrl"],
                    "authToken": record["authToken"],
                    "linkKind": "local",
                },
            )
            assert invoke(
                "prover_rpc_call", nodeId="probe", method="node.info", params={}
            )["id"]
            if os.environ.get("APPIMAGE"):
                metadata = root / "xdg/applications/prism-rover-native.desktop"
                fields = metadata.read_text().splitlines()
                for key in ("Icon", "StartupWMClass"):
                    assert f"{key}=prism-rover-native" in fields
                assert "NoDisplay=true" in fields
                icon = root / "xdg/icons/hicolor/512x512/apps/prism-rover-native.png"
                assert icon.read_bytes() == (Path(__file__).resolve().parents[1] /
                    "apps/native/src-tauri/icons/icon.png").read_bytes()
                cli = root / "data/bin/prover"
                assert cli.read_bytes() == (native.parent / "prover").read_bytes()
                assert cli.stat().st_mode & 0o777 == 0o700
                print("PASS AppImage desktop ID, icon and persistent private CLI")
            if os.environ.get("GDK_BACKEND") == "wayland":
                desktop.verify_kwin(invoke, js)
                return
            if os.environ.get("XDG_SESSION_TYPE") == "wayland":
                desktop.verify_shortcut_portal(invoke, js)
                return
            assert invoke("prover_local_engine_status")["managedInstance"] == record["instanceId"]
            for params in ({}, {"instance": ""}, {"instance": "previous-instance"}):
                try:
                    invoke("prover_local_engine_force_stop", **params)
                except RuntimeError:
                    pass
                else:
                    raise AssertionError("unscoped force stop accepted")
                assert json.loads(runtime.read_text())["pid"] == pid
                assert invoke("prover_rpc_call", nodeId="probe", method="engine.status",
                              params={})["instance"] == record["instanceId"]
            print("PASS stale and missing shutdown targets rejected, original instance still responsive")
            verify_tls(native, invoke, attempt)
            if not attempt:
                invoke("prover_secure_set", key="smoke", value=marker)
                desktop.verify_power(invoke)
                desktop.verify_portal(invoke)
                desktop.verify_tray(invoke, js)
                capture("general")
                desktop.verify_settings(js)
                capture("usage")
                desktop.verify_window_shortcut(invoke, js)
                verify_sharing(invoke, js, request, session, record)
                worktree = prepare_project(invoke)
            assert invoke("prover_secure_get", key="smoke") == marker
            assert invoke("prover_native_status")["storage"] == "secret-service"
            if attempt:
                invoke("prover_secure_delete", key="smoke")
                assert invoke("prover_secure_get", key="smoke") is None
                desktop.verify_pending(invoke, js)
                verify_upload(app, js)
                assert json.loads(runtime.read_text())["pid"] == original
                no_tray_close(invoke, js, worktree)
                desktop.stop_test_keyring()
                for action in ("prover_secure_get", "prover_secure_set"):
                    args = {"key": "smoke"}
                    if action.endswith("set"):
                        args["value"] = marker
                    try:
                        invoke(action, **args)
                    except RuntimeError as error:
                        assert str(error) == "native command failed: " + action
                    else:
                        raise AssertionError("missing Secret Service must fail closed")
                assert not list(root.rglob("vault.kek"))
                print("PASS no downgrade after Secret Service loss")
                # Second WebView instance attached to the original managed host.
                # Exercise the verified OS fallback only inside this private tree.
                invoke("prover_local_engine_force_stop", instance=record["instanceId"])
                assert not runtime.exists()
                print("PASS verified termination of the exact reattached host and runtime cleanup")
            request(session, method="DELETE")
            session = None
        assert all(
            marker.encode() not in file.read_bytes()
            for file in root.rglob("secrets*.json")
        )
        print(
            "PASS WebView, packaged proverd, node.info, restart, Secret Service round-trip"
        )
    finally:
        if session:
            try:
                request(session, method="DELETE")
            except OSError:
                pass
        if runtime.is_file():
            pid = json.loads(runtime.read_text())["pid"]
            if Path(f"/proc/{pid}/exe").resolve() == (native.parent / "proverd").resolve():
                os.kill(pid, signal.SIGTERM)
        for sig in (signal.SIGTERM, signal.SIGKILL):
            try:
                os.killpg(driver.pid, sig)
            except ProcessLookupError:
                break
            time.sleep(0.4)
        driver.wait(timeout=5)
        if desktop:
            desktop.close()


if __name__ == "__main__":
    app = Path(sys.argv[1]).resolve(strict=True)
    if len(sys.argv) == 3 and sys.argv[2] == "--inside":
        if os.environ.get("GDK_BACKEND") == "wayland":
            sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "e2e/desktop"))
            from native_shell import private_kwin
            with private_kwin():
                check(app)
        elif os.environ.get("PRISM_TEST_ATSPI") == "1":
            sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "e2e/desktop"))
            from native_shell import private_accessibility
            with private_accessibility():
                check(app)
        else:
            check(app)
    else:
        with tempfile.TemporaryDirectory(prefix="rover-native-") as home:
            root = Path(home)
            env = {
                key: os.environ[key]
                for key in ["PATH", "LD_LIBRARY_PATH"]
                if key in os.environ
            }
            env.update(
                PRISM_TEST_DESKTOP=secrets.token_hex(16),
                PYTHONDONTWRITEBYTECODE="1",
                PYTHONSAFEPATH="1",
                HOME=home,
                TMPDIR=home,
                LANG="C.UTF-8",
                # Keep the WebView isolated in Xvfb. The optional case tests
                # the Wayland D-Bus protocol, not a real compositor.
                XDG_SESSION_TYPE="wayland" if sys.argv[2:] in (["--portal-shortcuts"], ["--kwin"]) else "x11",
                GDK_BACKEND="wayland" if sys.argv[2:] == ["--kwin"] else "x11",
                WEBKIT_DISABLE_DMABUF_RENDERER="1",
                LIBGL_ALWAYS_SOFTWARE="1",
                XDG_RUNTIME_DIR=home + "/run",
                XDG_DATA_HOME=home + "/xdg",
                XDG_CONFIG_HOME=home + "/config",
                XDG_CACHE_HOME=home + "/cache",
                PRISM_ROVER_CLI_DISCOVERY="explicit",
                # logind is a stub on the same private bus. No host inhibition.
                DBUS_SYSTEM_BUS_ADDRESS="unix:path=" + home + "/bus",
                GIT_CONFIG_GLOBAL="/dev/null",
                GIT_CONFIG_NOSYSTEM="1",
                NO_AT_BRIDGE="1",
                PRISM_ROVER_CONFIG_DIR=home + "/cfg",
                PRISM_ROVER_DATA_DIR=home + "/data",
            )
            if os.environ.get("PRISM_TEST_ATSPI") == "1" and not sys.argv[2:]:
                del env["NO_AT_BRIDGE"]
                env.update(PRISM_TEST_ATSPI="1", GTK_A11Y="atspi", ACCESSIBILITY_ENABLED="1")
            if app.name == "AppRun":
                image = Path(os.environ["PRISM_TEST_APPIMAGE"]).resolve(strict=True)
                assert image.is_file() and image.suffix == ".AppImage"
                env["APPIMAGE"] = str(image)
            output = os.environ.get("DESKTOP_TEST_OUTPUT") if not sys.argv[2:] else None
            if output:
                env["PRISM_TEST_SETTINGS_CAPTURE"] = "1"
            (root / "run").mkdir(mode=0o700)
            # No activation directory. Host portal services can otherwise mount
            # a FUSE document store in our temporary XDG_RUNTIME_DIR during exit.
            (root / ".smoke").write_text(env["PRISM_TEST_DESKTOP"])
            bus = root / "smoke.conf"
            bus.write_text(f"""<busconfig>
                <type>session</type>
                <listen>unix:path={root}/bus</listen>
                <auth>EXTERNAL</auth>
                <policy context="default">
                    <allow send_destination="*"/>
                    <allow receive_sender="*"/>
                    <allow own="*"/>
                </policy>
            </busconfig>""")
            subprocess.run(
                [
                    "dbus-run-session",
                    "--config-file=" + str(bus),
                    "--",
                    "xvfb-run",
                    "-a",
                    "-s",
                    "-screen 0 1680x1050x24 -nolisten tcp",
                    sys.executable,
                    str(Path(__file__).resolve()),
                    str(app),
                    "--inside",
                ],
                env=env,
                cwd=home,
                check=True,
            )
            if output:
                for name in ("desktop-general.png", "desktop-usage.png"):
                    src = root / name
                    assert not src.is_symlink() and src.is_file()
                    with (Path(output) / name).open("xb") as file:
                        file.write(src.read_bytes())
