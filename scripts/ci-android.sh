#!/usr/bin/env bash
set -euo pipefail
export ANDROID_SERIAL="$(adb get-serialno)"
[[ "$ANDROID_SERIAL" =~ ^emulator-[0-9]+$ ]] || exit 2
# Wait for a responsive launcher before starting an app. sys.boot_completed
# alone can arrive while package scans and the first launcher draw are pending.
adb shell settings put system screen_off_timeout 1800000
adb shell input keyevent KEYCODE_WAKEUP
adb shell wm dismiss-keyguard
adb shell am start -W -a android.intent.action.MAIN -c android.intent.category.HOME
adb install --no-incremental "$RUNNER_TEMP/rover.apk"
adb shell settings put secure show_ime_with_hard_keyboard 1
bash scripts/install-smoke-distributor.sh
adb shell wm dismiss-keyguard
adb shell input keyevent KEYCODE_HOME
python3 -u scripts/android-back-test.py
if [[ "$GITHUB_EVENT_NAME" != pull_request ]]; then
  "$RUNNER_TEMP/smoke-env/bin/python" -u scripts/smoke-android.py
fi
