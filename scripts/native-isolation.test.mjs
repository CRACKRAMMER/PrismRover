import { test } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

test("Android owner WSS uses one I/O loop and reports a lost request before querying UI", {
  skip: process.platform === "win32",
}, () => {
  const result = spawnSync("python3", ["-I", "-B", "e2e/android/owner_rpc_test.py"], {
    encoding: "utf8",
    timeout: 10_000,
  });
  assert.equal(result.status, 0, result.stderr);
});

test(
  "Android smoke entry points require an explicit disposable emulator before using adb",
  { skip: process.platform === "win32" },
  () => {
    const dir = mkdtempSync(join(tmpdir(), "prism-adb-preflight-"));
    try {
      const marker = join(dir, "tried-adb");
      writeFileSync(
        join(dir, "adb"),
        '#!/bin/sh\n: > "$HOME/tried-adb"\nexit 37\n',
        { mode: 0o700 },
      );
      for (const [command, path] of [
        ["bash", "scripts/ci-android.sh"],
        ["bash", "scripts/install-smoke-distributor.sh"],
        ["bash", "scripts/smoke-android-vault.sh"],
        ["python3", "scripts/android-back-test.py"],
      ]) {
        for (const options of [
          { ANDROID_SERIAL: "emulator-5554" },
          ...(path.endsWith("ci-android.sh")
            ? []
            : [
                { ANDROID_SERIAL: "usb-device", PRISM_DISPOSABLE_ANDROID: "1" },
              ]),
        ]) {
          const result = spawnSync(command, [path], {
            env: { HOME: dir, PATH: dir + ":/usr/bin:/bin", ...options },
            timeout: 3000,
            encoding: "utf8",
          });
          assert.ifError(result.error);
          assert.notEqual(result.status, 0, path);
          assert.equal(existsSync(marker), false, path);
          assert.match(result.stderr, /disposable|dedicated|emulator/i, path);
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test("Android waits for a completed launcher transition before probing the app", {
  skip: process.platform === "win32",
}, () => {
  const dir = mkdtempSync(join(tmpdir(), "prism-home-transition-"));
  try {
    // Keep all commands in the disposable fixture. Model an accepted HOME
    // key whose delayed effect would steal focus after am start -W.
    mkdirSync(join(dir, "scripts"));
    writeFileSync(join(dir, "scripts/smoke-android-vault.sh"), ":\n");
    writeFileSync(join(dir, "scripts/install-smoke-distributor.sh"), ': > "$HOME/installed"\n');
    writeFileSync(join(dir, "adb"), `#!/bin/sh
case "$*" in
  devices) echo 'List of devices attached'; echo 'emulator-5554 device';;
  get-serialno) echo emulator-5554;;
  '-s emulator-5554 shell getprop ro.kernel.qemu') echo 1;;
  'shell am start -W -a android.intent.action.MAIN -c android.intent.category.HOME')
    if [ -e "$HOME/installed" ]; then
      echo HOME >> "$HOME/attempts"
      if [ "$STALL" = 1 ]; then echo 'Status: timeout'; exit 0; fi
      if [ "$STALL" = once ] && [ ! -f "$HOME/retried" ]; then
        : > "$HOME/retried"
        echo 'Status: timeout'
        exit 0
      fi
      : > "$HOME/ready"
    fi
    echo 'Status: ok';;
  'shell input keyevent KEYCODE_HOME') : > "$HOME/racing";;
esac
`, { mode: 0o700 });
    // Exit at the real back-test boundary. Never start another interpreter.
    writeFileSync(join(dir, "python3"), `#!/bin/sh
: > "$HOME/probed"
test -f "$HOME/ready" && test ! -f "$HOME/racing" || exit 31
exit 42
`, { mode: 0o700 });
    const probe = (stall) => spawnSync("bash", [join(process.cwd(), "scripts/ci-android.sh")], {
      cwd: dir,
      env: {
        HOME: dir, PATH: dir + ":/usr/bin:/bin", RUNNER_TEMP: dir,
        PRISM_DISPOSABLE_ANDROID: "1", STALL: stall,
      },
      timeout: 5000, encoding: "utf8",
    });
    const result = probe("0");
    assert.ifError(result.error);
    assert.equal(result.status, 42, result.stderr);
    const reset = () => {
      for (const file of ["probed", "ready", "attempts", "installed"]) rmSync(join(dir, file));
    };
    reset();
    const cold = probe("once");
    assert.ifError(cold.error);
    assert.equal(cold.status, 42, cold.stderr);
    assert.equal(readFileSync(join(dir, "attempts"), "utf8"), "HOME\nHOME\n");
    reset();
    const stalled = probe("1");
    assert.ifError(stalled.error);
    assert.notEqual(stalled.status, 0);
    assert.equal(existsSync(join(dir, "probed")), false);
    assert.match(stalled.stderr, /launcher/i);
    assert.equal(readFileSync(join(dir, "attempts"), "utf8"), "HOME\nHOME\nHOME\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("packaged CLI probes run outside the checkout without inherited user environment", {skip:process.platform==="win32"},()=>{
  const root=mkdtempSync(join(tmpdir(),"rover-cli-env-"));
  try{
    const marker=join(root,"probe");
    writeFileSync(join(root,"prover"),[
      "#!/bin/sh",
      'test -z "$PRISM_ROVER_SMOKE_CANARY" && test "$PWD" = "$HOME" && test "$HOME" = "$TMPDIR" && test -z "$PATH" && test "$PRISM_ROVER_VAULT_BACKEND" = file-fallback && : > "' + marker + '"',
      'echo "{}"',
    ].join("\n"),{mode:0o700});
    const result=spawnSync(process.execPath,["scripts/smoke-engine.mjs",root],{
      env:{PATH:"/usr/bin:/bin",PRISM_ROVER_SMOKE_CANARY:"isolation",TMPDIR:root,HOME:root},timeout:6000});
    assert.ifError(result.error);
    assert.notEqual(result.status,0); // the deliberately empty version is invalid
    assert.equal(existsSync(marker),true);
  }finally{rmSync(root,{force:true,recursive:true});}
});

// Each case gets a fresh package. Bound each tool independently so a cold
// compiler or archive tool cannot consume the budget for the next check.
function invalidSidecars(format, verify) {
  for (const state of ["missing", "inactive", "linked", "wrong"]) {
    const root = mkdtempSync(join(tmpdir(), `rover-${format}-`));
    try {
      const run = (command, args, status = 0) => {
        const result = spawnSync(command, args, {
          cwd: root,
          env: { HOME: root, PATH: "/usr/bin:/bin", TMPDIR: root, LC_ALL: "C" },
          encoding: "utf8",
          timeout: 15_000,
        });
        const stage = `${format} ${state} / ${command}`;
        if (result.error) throw new Error(stage, { cause: result.error });
        const diagnostic = result.stdout + result.stderr;
        assert.equal(result.status, status, `${stage}: ${diagnostic}`);
        return diagnostic;
      };

      const bin = join(root, format === "deb" ? "" : "fixture", "usr", "bin");
      const bundle = join(root, "bundle", format);
      mkdirSync(bin, { recursive: true });
      mkdirSync(bundle, { recursive: true });
      // A link to a real, identical executable must still be rejected.
      const stub = readFileSync("/usr/bin/true");
      for (const name of ["prover", "proverd", "rover-engine"]) {
        writeFileSync(join(root, name), stub, { mode: 0o700 });
        if (name !== "rover-engine") writeFileSync(join(bin, name), stub, { mode: 0o700 });
      }
      const engine = join(bin, "rover-engine");
      if (state === "inactive") writeFileSync(engine, stub, { mode: 0o600 });
      if (state === "linked") symlinkSync("prover", engine);
      if (state === "wrong") writeFileSync(engine, readFileSync("/usr/bin/false"), { mode: 0o700 });
      verify({ root, bin, bundle, state, run });
      assert.equal(existsSync(join(root, "launched")), false, state);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
}

test("Debian smoke rejects missing, inactive, linked and substituted sidecars before launch", {
  skip: process.platform !== "linux",
}, () => {
  const script = join(process.cwd(), "scripts/smoke-deb.sh");
  invalidSidecars("deb", ({ root, bin, state, run }) => {
    writeFileSync(join(root, "debian-binary"), "2.0\n");
    const stub = '#!/bin/sh\n: > "$HOME/launched"\n';
    for (const path of [bin, root]) {
      writeFileSync(join(path, "prism-rover-native"), stub, { mode: 0o700 });
    }
    run("tar", ["czf", "data.tar.gz", "usr"]);
    run("ar", ["rc", "bundle/deb/app.deb", "debian-binary", "data.tar.gz"]);
    const diagnostic = run("bash", [script, root], 2);
    assert.match(diagnostic, state === "wrong"
      ? /Mismatched packaged executable rover-engine/
      : /Missing or invalid packaged executable rover-engine/, state);
  });
});

test("AppImage checks the packaged code and data before running the launcher", {
  skip: process.platform !== "linux",
}, () => {
  const script = join(process.cwd(), "scripts/smoke-appimage.sh");
  invalidSidecars("appimage", ({ root, bin, bundle, state, run }) => {
    writeFileSync(join(bundle, "test.AppImage"), `#!/bin/bash
test "$1" = "--appimage-extract" || exit 1
cp -r "$HOME/fixture" squashfs-root
`, { mode: 0o700 });
    writeFileSync(join(root, "fixture/AppRun"), '#!/bin/bash\ntouch "$HOME/launched"\n', { mode: 0o700 });
    const launcher = 'const char tag[] = "__TAURI_BUNDLE_TYPE_VAR_UNK"; int main(){return 0;}\n';
    writeFileSync(join(root, "launcher.c"), launcher);
    run("cc", ["launcher.c", "-o", "prism-rover-native"]);
    writeFileSync(join(root, "launcher.c"), launcher.replace("VAR_UNK", "VAR_APP"));
    run("cc", ["launcher.c", "-o", join(bin, "prism-rover-native")]);
    const diagnostic = run("bash", [script, root], state === "wrong" ? 1 : 2);
    assert.match(diagnostic, state === "wrong"
      ? /packed-(data|code) differ/
      : /Missing or invalid packaged executable rover-engine/, state);
  });
});

test("macOS verifies the app resource seal and each sidecar before launch", {
  skip: process.platform === "win32",
}, () => {
  const root = mkdtempSync(join(tmpdir(), "PrismRover mounted image "));
  try {
    const app = join(root, "PrismRover.app");
    const bin = join(app, "Contents", "MacOS");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(app, "Contents", "Info.plist"), "fixture");
    const mac = JSON.parse(readFileSync("apps/native/src-tauri/tauri.macos.conf.json", "utf8"));
    assert.equal(mac.bundle.macOS.signingIdentity, "-");
    const signatures = join(app, "Contents", "_CodeSignature");
    const seal = join(signatures, "CodeResources");
    const members = ["prism-rover-native", "prover", "proverd", "rover-engine"];
    for (const file of members) writeFileSync(join(bin, file), "", { mode: 0o700 });

    // Never use a real signing identity or disk image in the offline gate.
    const stub = (name, script) => writeFileSync(join(root, name),
      "#!/bin/sh\nset -eu\n" + script + "\n", { mode: 0o700 });
    stub("plutil", `case "$2" in
  CFBundleExecutable) echo prism-rover-native;;
  CFBundleShortVersionString) echo 0.2.0;;
  *) exit 30;;
esac`);
    stub("lipo", 'test "$2" = -verify_arch && test "$3" = "$ARCH"');
    stub("codesign", `case "$1" in
  -dv)
    if test "$FAULT" = unsigned; then echo "code object is not signed at all" >&2; exit 1; fi
    echo "Signature=adhoc" >&2;;
  --verify)
    test "$2" = --strict
    if test "$3" = --deep; then
      test "$4" = "$APP"
      name=app
    else
      name="\${3##*/}"
      test "$3" = "$APP/Contents/MacOS/$name"
      # Reproduce codesign treating the detached main executable as having no resources.
      test "$name" != prism-rover-native
    fi
    test "$FAULT" != "$name"
    echo "verified $name";;
  *) exit 31;;
esac`);
    stub("node", `test "$1" = scripts/smoke-engine.mjs
test "$2" = "$APP/Contents/MacOS"
echo launched`);
    const probe = (fault, arch = "arm64") => {
      const result = spawnSync("bash", ["scripts/smoke-macos-app.sh", app, arch, "0.2.0"], {
        env: { PATH: root + ":/usr/bin:/bin", HOME: root, APP: app, ARCH: arch, FAULT: fault },
        encoding: "utf8",
        timeout: 5000,
      });
      assert.ifError(result.error);
      return result;
    };
    // A linker can sign the main binary without a seal for the enclosing .app.
    const expectNoSeal = arch => {
      const result = probe("", arch);
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /CodeResources/);
      assert.doesNotMatch(result.stdout, /launched/);
    };
    expectNoSeal("arm64");
    mkdirSync(signatures);
    writeFileSync(seal, "");
    expectNoSeal("x86_64");
    rmSync(seal);
    symlinkSync("../Info.plist", seal);
    expectNoSeal("arm64");
    rmSync(seal);
    writeFileSync(seal, "resource seal");
    const ok = probe("");
    assert.equal(ok.status, 0, ok.stderr);
    assert.deepEqual(ok.stdout.split("\n").filter(line => /^(verified |launched)/.test(line)),
      ["verified app", "verified prover", "verified proverd", "verified rover-engine", "launched"]);
    for (const fault of ["app", "prover", "proverd", "rover-engine", "unsigned"]) {
      const refused = probe(fault);
      assert.notEqual(refused.status, 0, fault);
      assert.doesNotMatch(refused.stdout, /launched/);
    }
    const intel = probe("", "x86_64");
    assert.equal(intel.status, 0, intel.stderr);
    assert.match(intel.stdout, /architecture=x86_64 signature=ad-hoc/);
    const unsigned = probe("unsigned", "x86_64");
    assert.notEqual(unsigned.status, 0);
    assert.doesNotMatch(unsigned.stdout, /launched/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
