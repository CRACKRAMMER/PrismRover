// Tauri generates gen/android locally on every clean CI build.
import { mkdirSync, existsSync, readFileSync, writeFileSync } from "node:fs";

import { configureSdk, configureLibraries, configureBackup, backupRules } from "./sdk.mjs";
const root = new URL("../src-tauri/gen/android/build.gradle.kts", import.meta.url);
if (existsSync(root)) {
  const template = readFileSync(root, "utf8");
  const prepared = configureLibraries(template);
  if (prepared !== template) writeFileSync(root, prepared);
}
const gradle = new URL("../src-tauri/gen/android/app/build.gradle.kts", import.meta.url);
if (existsSync(gradle)) {
  const template = readFileSync(gradle, "utf8");
  const app = configureSdk(template);
  if (template !== app) writeFileSync(gradle, app);
}

const activity = new URL(
  "../src-tauri/gen/android/app/src/main/java/com/crackrammer/prismrover/MainActivity.kt",
  import.meta.url,
);
const source = readFileSync(new URL("./MainActivity.kt", import.meta.url), "utf8");
if (existsSync(activity)) {
  const existing = readFileSync(activity, "utf8");
  if (existing !== source) {
    writeFileSync(activity, source);
  }
}

const manifestUrl = new URL(
  "../src-tauri/gen/android/app/src/main/AndroidManifest.xml",
  import.meta.url,
);
if (existsSync(manifestUrl)) {
  let manifest = configureBackup(readFileSync(manifestUrl, "utf8"));
  const xml=new URL("res/xml/", manifestUrl);
  mkdirSync(xml,{recursive:true});
  writeFileSync(new URL("rover_data_extraction.xml",xml),backupRules);
  const requiredPerms = [
    '<uses-permission android:name="android.permission.POST_NOTIFICATIONS" />',
    '<uses-permission android:name="android.permission.FOREGROUND_SERVICE" />',
    '<uses-permission android:name="android.permission.FOREGROUND_SERVICE_DATA_SYNC" />',
  ];
  for (const perm of requiredPerms) {
    if (!manifest.includes(perm)) {
      manifest = manifest.replace(
        '<uses-permission android:name="android.permission.INTERNET" />',
        `<uses-permission android:name="android.permission.INTERNET" />\n    ${perm}`,
      );
    }
  }

  const receiverBlock = `
        <receiver
            android:name=".UnifiedPushReceiver"
            android:exported="true">
            <intent-filter>
                <action android:name="org.unifiedpush.android.connector.MESSAGE" />
                <action android:name="org.unifiedpush.android.connector.NEW_ENDPOINT" />
                <action android:name="org.unifiedpush.android.connector.REGISTRATION_FAILED" />
                <action android:name="org.unifiedpush.android.connector.UNREGISTERED" />
            </intent-filter>
        </receiver>

        <service
            android:name=".KeepAliveService"
            android:exported="false"
            android:foregroundServiceType="dataSync" />`;

  if (!manifest.includes('android:name=".UnifiedPushReceiver"')) {
    manifest = manifest.replace(
      "    </application>",
      `${receiverBlock}\n    </application>`,
    );
  }
  writeFileSync(manifestUrl, manifest);
}
