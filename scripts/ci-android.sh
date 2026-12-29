#!/usr/bin/env bash
set -euo pipefail
# This resets application state. Never select or clean a developer's emulator.
if [[ "${PRISM_DISPOSABLE_ANDROID:-}" != 1 ]]; then
    echo "A disposable emulator is required" >&2
    exit 2
fi
# Fail before changing app or device state when more than one target is visible.
devices=$(adb devices | awk 'NR>1 && NF {print $1, $2}')
serial=$(adb get-serialno)
if [[ ! "$serial" =~ ^emulator-[0-9]+$ || "$devices" != "$serial device" ]]; then
    echo "Expected exactly one dedicated emulator" >&2
    exit 2
fi
export ANDROID_SERIAL="$serial"
[[ "$(adb -s "$ANDROID_SERIAL" shell getprop ro.kernel.qemu | tr -d '\r')" == 1 ]] || exit 2
# Wait for a responsive launcher before starting an app. sys.boot_completed
# alone can arrive while package scans and the first launcher draw are pending.
adb shell wm size 864x1920
adb shell wm density 336
adb shell settings put system screen_off_timeout 1800000
adb shell input keyevent KEYCODE_WAKEUP
adb shell wm dismiss-keyguard
adb shell am start -W -a android.intent.action.MAIN -c android.intent.category.HOME
adb install --no-incremental "$RUNNER_TEMP/rover.apk"
adb shell settings put secure show_ime_with_hard_keyboard 1
bash scripts/smoke-android-vault.sh
bash scripts/install-smoke-distributor.sh
adb shell wm dismiss-keyguard
adb shell input keyevent KEYCODE_HOME
python3 -u scripts/android-back-test.py
python="$RUNNER_TEMP/smoke-env/bin/python"
"$python" -u scripts/smoke-android.py --adb-reverse
adb shell pm clear com.crackrammer.prismrover
adb shell pm clear test.rover.push
adb shell input keyevent KEYCODE_WAKEUP
adb shell wm dismiss-keyguard
"$python" -u scripts/smoke-android.py --adb-reverse --no-notifications
