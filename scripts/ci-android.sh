#!/usr/bin/env bash
set -euo pipefail
export ANDROID_SERIAL="$(adb get-serialno)"
[[ "$ANDROID_SERIAL" =~ ^emulator-[0-9]+$ ]] || exit 2
adb shell input keyevent KEYCODE_WAKEUP
adb shell wm dismiss-keyguard
# Keep Pixel 6 logical dimensions and reduce software rendering work.
adb shell wm size 720x1600
adb shell wm density 280
adb install "$RUNNER_TEMP/rover.apk"
adb shell settings put secure show_ime_with_hard_keyboard 1
adb shell settings put system screen_off_timeout 1800000
bash scripts/install-smoke-distributor.sh
python3 scripts/android-back-test.py
if [[ "$GITHUB_EVENT_NAME" != pull_request ]]; then
  "$RUNNER_TEMP/smoke-env/bin/python" -u scripts/smoke-android.py
fi
