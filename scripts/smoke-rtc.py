"""Run the native WebRTC client against a temporary local Rust host."""

import json
import subprocess

artifacts = subprocess.check_output(
    [
        "cargo",
        "test",
        "--manifest-path",
        "apps/native/src-tauri/Cargo.toml",
        "--locked",
        "--lib",
        "--no-run",
        "--message-format=json-render-diagnostics",
    ],
    text=True,
)
(binary,) = (
    msg["executable"]
    for msg in map(json.loads, artifacts.splitlines())
    if msg.get("reason") == "compiler-artifact"
    and msg["target"]["name"] == "prism_rover_native_lib"
    and msg.get("executable")
)
subprocess.run(
    [
        "cargo",
        "run",
        "--locked",
        "-p",
        "rover-net",
        "--example",
        "smoke_native_rtc",
        "--",
        binary,
    ],
    check=True,
)
