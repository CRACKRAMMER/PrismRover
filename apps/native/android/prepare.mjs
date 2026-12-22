// Tauri generates gen/android locally on every clean CI build.
import { existsSync, readFileSync, writeFileSync } from "node:fs";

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
  let manifest = readFileSync(manifestUrl, "utf8");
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
