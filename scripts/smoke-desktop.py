"""Run the packaged WebView in a private bus, vault, runtime and X server."""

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
    root = Path.home()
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

    try:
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
                Path(f"/proc/{pid}/exe").resolve() == (app.parent / "proverd").resolve()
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
            if not attempt:
                invoke("prover_secure_set", key="smoke", value=marker)
            assert invoke("prover_secure_get", key="smoke") == marker
            assert invoke("prover_native_status")["storage"] == "secret-service"
            if attempt:
                invoke("prover_secure_delete", key="smoke")
                assert invoke("prover_secure_get", key="smoke") is None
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
            if Path(f"/proc/{pid}/exe").resolve() == (app.parent / "proverd").resolve():
                os.kill(pid, signal.SIGTERM)
        for sig in (signal.SIGTERM, signal.SIGKILL):
            try:
                os.killpg(driver.pid, sig)
            except ProcessLookupError:
                break
            time.sleep(0.4)
        driver.wait(timeout=5)


if __name__ == "__main__":
    app = Path(sys.argv[1]).resolve(strict=True)
    if len(sys.argv) == 3 and sys.argv[2] == "--inside":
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
                HOME=home,
                TMPDIR=home,
                LANG="C.UTF-8",
                GDK_BACKEND="x11",
                WEBKIT_DISABLE_DMABUF_RENDERER="1",
                LIBGL_ALWAYS_SOFTWARE="1",
                XDG_RUNTIME_DIR=home + "/run",
                XDG_DATA_HOME=home + "/xdg",
                XDG_CONFIG_HOME=home + "/config",
                XDG_CACHE_HOME=home + "/cache",
                PRISM_ROVER_CONFIG_DIR=home + "/cfg",
                PRISM_ROVER_DATA_DIR=home + "/data",
            )
            (root / "run").mkdir(mode=0o700)
            # No activation directory. Host portal services can otherwise mount
            # a FUSE document store in our temporary XDG_RUNTIME_DIR during exit.
            bus = root / "smoke.conf"
            bus.write_text("""<busconfig>
                <type>session</type>
                <listen>unix:tmpdir=/tmp</listen>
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
                    sys.executable,
                    str(Path(__file__).resolve()),
                    str(app),
                    "--inside",
                ],
                env=env,
                cwd=home,
                check=True,
            )
