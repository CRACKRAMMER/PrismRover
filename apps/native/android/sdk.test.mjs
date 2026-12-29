import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  configureSdk,
  configureBackup,
  backupRules,
  compileSdk,
  buildTools,
  configureLibraries,
} from "./sdk.mjs";

test("clean and existing Android projects use the same SDK, leaving minSdk and signing alone", () => {
  for (const release of [36, 37])
    for (const newline of ["\n", "\r\n"]) {
      const original = [
        "android {",
        "    compileSdk = " + release,
        "    defaultConfig {",
        "        minSdk = 26",
        "        targetSdk = " + release,
        "    }",
        '    signingConfigs { create("release") }',
        "}",
        "",
      ].join(newline);
      const ready = configureSdk(original);
      assert.equal(configureSdk(ready), ready);
      assert.ok(
        ready.includes(
          "    compileSdk = " +
            compileSdk +
            newline +
            '    buildToolsVersion = "' +
            buildTools +
            '"' +
            newline,
        ),
      );
      assert.ok(ready.includes("        targetSdk = " + compileSdk + newline));
      assert.ok(ready.includes("        minSdk = 26" + newline));
      assert.ok(
        ready.includes('    signingConfigs { create("release") }' + newline),
      );
    }
  assert.throws(() => configureSdk("android {}"));
  assert.throws(() => configureSdk("compileSdk = provider()\ntargetSdk = 36"));
});
test("both Android jobs install the exact tools prepared by the native client", () => {
  for (const file of ["ci", "release"]) {
    const workflow = readFileSync(
      new URL("../../../.github/workflows/" + file + ".yml", import.meta.url),
      "utf8",
    );
    assert.ok(workflow.includes("platforms;android-" + compileSdk));
    assert.ok(
      workflow.includes("build-tools;" + buildTools) ||
        workflow.includes("ANDROID_BUILD_TOOLS: " + buildTools),
    );
  }
});

test("Tauri library modules inherit pinned build tools on each clean initialization", () => {
  for (const eol of ["\n", "\r\n"]) {
    const source = "buildscript {}" + eol + "allprojects {}" + eol;
    const prepared = configureLibraries(source);
    assert.ok(prepared.startsWith(source));
    assert.ok(prepared.includes('withPlugin("com.android.library")'));
    assert.ok(prepared.includes('it.buildToolsVersion = "' + buildTools + '"'));
    assert.equal(configureLibraries(prepared), prepared);
    assert.equal(
      configureLibraries(prepared.replace(buildTools, "35.0.0")),
      prepared,
    );
    assert.throws(() => configureLibraries(prepared + prepared));
    assert.throws(() =>
      configureLibraries(prepared.replace("// End ", "// Invalid ")),
    );
  }
});

test("clean Android installs exclude every private store from backup and device transfers",()=>{
 for(const tag of ['<application android:label="@string/app_name">','<application\nandroid:allowBackup="true" android:fullBackupContent="true" android:dataExtractionRules="@xml/unused">']){
    const prepared=configureBackup(tag);
    assert.equal(configureBackup(prepared),prepared);
    assert.ok(prepared.includes('android:allowBackup="false"') && prepared.includes('android:fullBackupContent="false"'));
    assert.ok(!prepared.includes('true') && prepared.includes('android:dataExtractionRules="@xml/rover_data_extraction"'));
 }
 assert.throws(()=>configureBackup("<manifest/>"));
 for(const mode of ["cloud-backup","device-transfer"]){
   const rules=backupRules.split("<"+mode+">")[1].split("</"+mode+">")[0];
   for(const d of ["root","file","database","sharedpref","device_root","device_file","device_database","device_sharedpref","external"])
     assert.ok(rules.includes('<exclude domain="'+d+'" path="." />'));
 }
});
