"""Build a deterministic SDK from the tracked files, or specialize an extracted SDK."""

import argparse, base64, hashlib, json, os, re, shutil, subprocess, sys, zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
VERSION = "1.2.0"
PATHS = [
    "apps/web",
    "apps/daemon",
    "apps/native",
    "apps/engine",
    "packages",
    "extensions",
    "products",
    "examples/sample-extension",
    "vendor",
    "LICENSE",
    "package-lock.json",
    "package.json",
    "scripts/platform.py",
    "scripts/check-design.mjs",
]


def run(*args, cwd=ROOT):
    subprocess.run(args, check=True, cwd=cwd)


def save(path, data):
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n")


def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def pack(path):
    run("node", "scripts/check-design.mjs")
    ui = json.loads((ROOT / "products/prism-rover/product.json").read_text())
    host = json.loads((ROOT / "apps/daemon/internal/platform/product.json").read_text())
    for field in ("productId", "features", "defaultAgent", "defaultWorkspace"):
        if ui.get(field) != host.get(field):
            raise ValueError("Product mismatch: " + field)
    names = (
        subprocess.check_output(["git", "ls-files", "-z", "--", *PATHS], cwd=ROOT)
        .decode()
        .split("\0")
    )
    with zipfile.ZipFile(path, "w") as archive:
        for name in sorted(names):
            if not name or name.endswith(("_test.go", ".test.ts", ".test.tsx")):
                continue
            file = ROOT / name
            if file.is_symlink() or not file.is_file():
                raise ValueError(name)
            info = zipfile.ZipInfo(name)
            info.create_system = 3
            info.external_attr = 0o100644 << 16
            # Stored ZIP makes the checksum independent of the local zlib.
            archive.writestr(info, file.read_bytes())
        metadata = zipfile.ZipInfo("platform.json")
        metadata.create_system = 3
        archive.writestr(
            metadata,
            json.dumps({"version": VERSION, "api": VERSION, "minimumAPI": "1.0.0"}),
        )
    path.with_suffix(".sha256").write_text(sha(path) + "  " + path.name + "\n")
    print(path, sha(path))


def change(path, *pairs):
    text = path.read_text()
    for old, new in pairs:
        if old not in text:
            raise ValueError(f"Stale template {path} {old}")
        text = text.replace(old, new)
    path.write_text(text)


def product(profile):
    if not (ROOT / "platform.json").is_file() or (ROOT / ".git").exists():
        raise ValueError("Extract a clean platform archive first")
    source = profile.parent
    p = json.loads(profile.read_text())
    slug, name, version = p["productId"], p["name"], p["version"]
    if (
        not re.fullmatch("[a-z][a-z0-9-]+", slug)
        or slug == "prism-rover"
        or not re.fullmatch(r"\d+\.\d+\.\d+", version)
    ):
        raise ValueError("Invalid product identity")
    if not re.fullmatch(r"[\w .-]+", name) or p.get("platform") != VERSION:
        raise ValueError("Invalid name or platform version")
    native = ROOT / "apps/native"
    tauri = native / "src-tauri"
    daemon = ROOT / "apps/daemon"
    web = ROOT / "apps/web"
    target = (
        subprocess.check_output(["rustc", "-vV"], text=True)
        .split("host: ")[1]
        .splitlines()[0]
    )
    suffix = ".exe" if sys.platform == "win32" else ""
    bin_dir = tauri / "binaries"
    bin_dir.mkdir(exist_ok=True)
    inject = []
    view_scripts = set()
    for module, src in p.pop("modules").items():
        if not re.fullmatch("[a-z][a-z0-9-]*", module):
            raise ValueError(module)
        files = source / src
        for file in files.rglob("*"):
            if file.is_file() and file.suffix in (".ts", ".tsx", ".js", ".jsx"):
                for dep in re.findall(
                    r"""(?<![\w.])(?:from\s+|import\s+|import\s*\(\s*)["']([^"']+)""",
                    file.read_text(),
                ):
                    if dep.startswith(("./", "../")) and (
                        file.parent / dep
                    ).resolve().is_relative_to(files.resolve()):
                        continue
                    if dep not in [
                        "react",
                        "react/jsx-runtime",
                        "lucide-react",
                        "@prism-rover/extension-api",
                    ] and not dep.startswith("@crackrammer/prism-design-"):
                        raise ValueError("Private or undeclared dependency " + dep)
        shutil.copytree(files, ROOT / "extensions" / module)
        for asset_name, asset in p.get("viewAssets", {}).get(module, {}).items():
            if not re.fullmatch(r"[a-z][-a-z0-9]*[.]html", asset_name):
                raise ValueError("Invalid isolated view name")
            # srcdoc inherits the native parent's policy. Pin each trusted
            # inline script so a Tauri nonce cannot silently break the editor.
            html = (source / asset).read_text(encoding="utf8")
            for code in re.findall(r"<script\b[^>]*>(.*?)</script\s*>", html, re.S | re.I):
                digest = hashlib.sha256(code.encode("utf8")).digest()
                view_scripts.add("'sha256-" + base64.b64encode(digest).decode() + "'")
            shutil.copyfile(source / asset, ROOT / "extensions" / module / asset_name)
        inject.append(module)
    p.pop("viewAssets", None)
    modules = ["browser", *inject]
    (web / "src/platform/extensions.ts").write_text(
        "".join(
            f'import m{i} from "../../../../extensions/{mod}"\n'
            for i, mod in enumerate(modules)
        )
        + "export default ["
        + ",".join(f"m{i}" for i in range(len(modules)))
        + "]\n"
    )
    icons = source / p.pop("icons")
    shutil.copy(icons / "icon.png", web / "src/platform/brand.png")
    logo = web / "src/components/ui/PrismLogo.tsx"
    text = logo.read_text()
    logo.write_text(
        text[: text.index("  return (")]
        + '  return <img src={new URL("../../platform/brand.png",import.meta.url).href} alt="" width={size} height={size}/>;\n'
        + text[text.index("\n}") :]
    )
    for path in [
        web / "index.html",
        *list((web / "src").rglob("*.tsx")),
        *list((web / "src").rglob("*.ts")),
    ]:
        if "PrismRover" in path.read_text():
            change(path, ("PrismRover", name))
    meta = {
        k: p[k]
        for k in (
            "productId",
            "name",
            "version",
            "features",
            "defaultWorkspace",
            "extensions",
            "channel",
            "defaultAgent",
        )
    }
    save(ROOT / "products/prism-rover/product.json", meta)
    for a in p.get("agents", []):
        a["skills"] = [(source / f).read_text() for f in a.get("skills", [])]
    bundle = json.loads((tauri / "desktop.conf.json").read_text())
    external = [slug + "-host", slug + "-engine"]
    for service in p.get("services", []):
        base = service["binary"]
        if not re.fullmatch(r"[\w-]+", base):
            raise ValueError(base)
        binary = source / service.pop("path") / (base + suffix)
        packaged = bin_dir / (base + "-" + target + suffix)
        shutil.copy2(binary, packaged)
        # linuxdeploy rewrites ELF RUNPATH. Normalize before pinning the exact
        # bytes so the same host can verify both deb and AppImage sidecars.
        if (
            sys.platform == "linux"
            and subprocess.run(
                ["patchelf", "--print-interpreter", packaged], stdout=subprocess.DEVNULL
            ).returncode
            == 0
        ):
            run("patchelf", "--set-rpath", "$ORIGIN/../lib", packaged)
        service.update(binary=base + suffix, sha256=sha(packaged))
        external.append(base)
    bundle["bundle"]["externalBin"] = ["binaries/" + b for b in external]
    save(tauri / "desktop.conf.json", bundle)
    save(daemon / "internal/platform/product.json", p)
    conf = json.loads((tauri / "tauri.conf.json").read_text())
    if view_scripts:
        security = conf["app"]["security"]
        security["csp"] = security["csp"].replace(
            "script-src ", "script-src " + " ".join(sorted(view_scripts)) + " ", 1
        )
    conf.update(productName=name, identifier=p["identifier"], version=version)
    conf["app"]["windows"][0]["title"] = name
    conf["bundle"].update(
        shortDescription=p["description"],
        longDescription=p["description"],
        category=p["category"],
    )
    save(tauri / "tauri.conf.json", conf)
    for file in ["Cargo.toml", "Cargo.lock"]:
        change(
            tauri / file,
            (
                'name = "prism-rover-native"\nversion = "0.2.0"',
                f'name = "{slug}-native"\nversion = "{version}"',
            ),
        )
    key = slug.upper().replace("-", "_")
    change(
        daemon / "internal/config/config.go",
        ('"prism-rover"', json.dumps(slug)),
        ("PRISM_ROVER_CONFIG_DIR", key + "_CONFIG_DIR"),
        ("PRISM_ROVER_DATA_DIR", key + "_DATA_DIR"),
    )
    for path in (tauri / "src").glob("*.rs"):
        text = (
            path.read_text()
            .replace("PrismRover", name)
            .replace("prism-rover", slug)
            .replace("PRISM_ROVER_DATA_DIR", key + "_DATA_DIR")
        )
        if path.name == "local_env.rs":
            if not p["features"]["codingAgents"] and not p["features"]["git"]:
                start = text.index(
                    "            let home = home_dir();",
                    text.index("// Probe independently") - 100,
                )
                end = text.index("            if !daemon.", start)
                text = (
                    text[:start]
                    + """
            let home = home_dir();
            let empty = || ToolProbe {
                installed: false, configured: false, path: None,
                version: None, auth_hint: None, install_cmd: None,
            };
            let (git, codex, claude) = (empty(), empty(), empty());
            let additional_agents = Vec::new();
            let detected_repos = Vec::new();
            let daemon = self.status();
            let mut recs = Vec::new();
"""
                    + text[end:]
                )
            start = text.index(
                "    if let Some(home)", text.index("fn find_proverd_binary()")
            )
            end = text.index("\n}", start)
            text = text[:start] + "    None" + text[end:]
            text = (
                text.replace('"proverd"', f'"{slug}-host"')
                .replace('"proverd.exe"', f'"{slug}-host.exe"')
                .replace('"rover-engine', f'"{slug}-engine')
            )
        if path.name == "appimage.rs":
            text = text.replace("X-" + name, "X-" + slug)
        path.write_text(text)
    change(
        native / "sidecars.mjs",
        ('["proverd", "prover"]', '["proverd"]'),
        ('name + "-" + target', f'"{slug}-host-" + target'),
        ('output, "rover-engine-"', f'output, "{slug}-engine-"'),
    )
    run("node", "scripts/check-design.mjs")
    for wd in [ROOT, native]:
        run(
            "npm.cmd" if os.name == "nt" else "npm",
            "ci",
            "--prefer-offline",
            "--no-audit",
            "--no-fund",
            cwd=wd,
        )
    run(
        "npm.cmd" if os.name == "nt" else "npm",
        "run",
        "tauri",
        "--",
        "icon",
        str(icons / "icon.png"),
        cwd=native,
    )
    print("Prepared", name, version, target)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("action", choices=["pack", "product"])
    parser.add_argument("path", type=Path)
    args = parser.parse_args()
    (pack if args.action == "pack" else product)(args.path.resolve())
