import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, existsSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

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

test("Debian smoke fails before launch for missing, inactive or substituted sidecars", {skip:process.platform!=="linux"},()=>{
  const root=mkdtempSync(join(tmpdir(),"rover-deb-"));
  try {
    const env={HOME:root,PATH:"/usr/bin:/bin",TMPDIR:root};
    const result=spawnSync("bash",["-eu","-c",[
      'cd "$1"', "mkdir -p bundle/deb usr/bin",
      'printf "2.0\\n" > debian-binary',
      'for name in prism-rover-native prover proverd rover-engine; do echo stub > "$name"; chmod 700 "$name"; done',
      'for state in missing inactive wrong; do',
      '  cp -p prism-rover-native prover proverd usr/bin/',
      '  if test "$state" = inactive; then cp -p rover-engine usr/bin/; chmod 600 usr/bin/rover-engine; fi',
      '  if test "$state" = wrong; then echo changed > usr/bin/rover-engine; chmod 700 usr/bin/rover-engine; fi',
      '  tar czf data.tar.gz usr; ar rc bundle/deb/app.deb debian-binary data.tar.gz',
      '  if bash "$2" "$1" 2>diagnostic; then exit 5; fi',
      '  grep -q "packaged executable rover-engine" diagnostic',
      'done'
    ].join("\n"),"bash",root,join(process.cwd(),"scripts/smoke-deb.sh")],{env,timeout:6000});
    assert.ifError(result.error);
    assert.equal(result.status,0, result.stderr.toString());
  }finally{rmSync(root,{force:true,recursive:true});}
});

test("AppImage checks the packaged code and data before running the launcher", {
  skip:process.platform!=="linux"
},()=>{
  const root=mkdtempSync(join(tmpdir(),"rover-appimage-"));
  try {
    const env={HOME:root,PATH:"/usr/bin:/bin",TMPDIR:root};
    const result=spawnSync("bash",["-eu","-c",[
      'cd "$1"', 'mkdir -p bundle/appimage fixture/usr/bin',
      'printf "%s\\n" "#!/bin/bash" \'test "$1" = "--appimage-extract" || exit 1\' \'cp -r "$HOME/fixture" squashfs-root\' >bundle/appimage/test.AppImage',
      'printf "%s\\n" "#!/bin/bash" \'touch "$HOME/launched"\' >fixture/AppRun',
      'chmod 700 bundle/appimage/test.AppImage fixture/AppRun',
      'echo \'const char tag[] = "__TAURI_BUNDLE_TYPE_VAR_UNK"; int main(){return 0;}\' >launcher.c',
      'cc launcher.c -o prism-rover-native',
      'sed s/VAR_UNK/VAR_APP/ launcher.c | cc -x c - -o fixture/usr/bin/prism-rover-native',
      'for name in prover proverd rover-engine; do cp /usr/bin/true "$name"; cp "$name" fixture/usr/bin/; done',
      'for state in inactive symlink changed; do',
      '  engine=fixture/usr/bin/rover-engine; rm "$engine"',
      '  if test "$state" = inactive; then cp rover-engine "$engine"; chmod 600 "$engine"; fi',
      '  if test "$state" = symlink; then ln -s "$HOME/rover-engine" "$engine"; fi',
      '  if test "$state" = changed; then cp /usr/bin/false "$engine"; fi',
      '  if bash "$2" "$1" >diagnostic 2>&1; then exit 5; fi',
      '  test ! -e launched',
      '  grep -Eq "packaged executable rover-engine|packed-(data|code) differ" diagnostic || { cat diagnostic >&2; exit 1; }',
      'done'
    ].join("\n"),"bash",root,join(process.cwd(),"scripts/smoke-appimage.sh")],{env,timeout:10000});
    assert.ifError(result.error);
    assert.equal(result.status,0,result.stderr.toString());
  }finally{rmSync(root,{force:true,recursive:true});}
});
