// Tauri generates gen/android locally on every clean CI build.
import { readFileSync, writeFileSync } from "node:fs";

const activity = new URL("../src-tauri/gen/android/app/src/main/java/com/crackrammer/prismrover/MainActivity.kt", import.meta.url);
const source = readFileSync(new URL("./MainActivity.kt", import.meta.url), "utf8");
const existing = readFileSync(activity, "utf8");
if (existing !== source) {
  const template = `package com.crackrammer.prismrover

import android.os.Bundle
import androidx.activity.enableEdgeToEdge

class MainActivity : TauriActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
  }
}`;
  if (existing.replaceAll("\r\n", "\n").trim() !== template) {
    throw new Error("The generated activity has custom changes. Merge them into android/MainActivity.kt before rebuilding.");
  }
  writeFileSync(activity, source);
}
