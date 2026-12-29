"""Build the SDK twice, then test the extracted tree without a checkout or network."""

import hashlib
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import zipfile

ROOT = Path(__file__).resolve().parents[1]


def verify():
    with tempfile.TemporaryDirectory(prefix="rover-platform-") as folder:
        temp = Path(folder)
        out = temp / "sdk"
        archives = []
        for name in ("first", "second"):
            archive = temp / (name + ".zip")
            subprocess.run(
                [sys.executable, "scripts/platform.py", "pack", archive],
                cwd=ROOT,
                check=True,
            )
            digest = hashlib.sha256(archive.read_bytes()).hexdigest()
            if archive.with_suffix(".sha256").read_text() != f"{digest}  {archive.name}\n":
                raise ValueError("incorrect SDK checksum")
            archives.append(digest)
        if archives[0] != archives[1]:
            raise ValueError("SDK archive is not reproducible")

        with zipfile.ZipFile(archive) as bundle:
            names = bundle.namelist()
            if len(names) != len(set(names)):
                raise ValueError("duplicate path in SDK archive")
            for name in names:
                parts = Path(name).parts
                if (
                    Path(name).is_absolute()
                    or set(parts) & {"..", ".git", "node_modules", "target", ".env"}
                    or name.endswith((".apk", ".AppImage", ".deb", ".pem"))
                ):
                    raise ValueError("unexpected path in SDK archive")
            bundle.extractall(out)

        metadata = json.loads((out / "platform.json").read_text())
        if metadata["api"] != metadata["version"]:
            raise ValueError("unexpected platform metadata")
        subprocess.run(["node", "scripts/check-design.mjs"], cwd=out, check=True)
        # Includes the product generator statically imported by sidecars.mjs,
        # even when building the ordinary desktop product without BI enabled.
        subprocess.run(
            [
                "node",
                "--test",
                "apps/native/bi-release.test.mjs",
                "packages/extension-api/offline.test.mjs",
                "scripts/check-invariants.test.mjs",
            ],
            cwd=out,
            check=True,
        )
        for manifest in ("Cargo.toml", "apps/native/src-tauri/Cargo.toml"):
            subprocess.run(
                ["cargo", "metadata", "--format-version", "1", "--locked", "--offline",
                 "--no-deps", "--manifest-path", manifest],
                cwd=out, stdout=subprocess.DEVNULL, check=True,
            )
        print("Verified two identical archives and isolated SDK", metadata["version"])


if __name__ == "__main__":
    verify()

