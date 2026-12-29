#!/usr/bin/env bash
set -euo pipefail
# The probe is an instrumentation APK signed by the same disposable CI key.
# Do not run on a developer's device, or on an APK using a release key.
if [[ "${PRISM_DISPOSABLE_ANDROID:-}" != 1 || ! "${ANDROID_SERIAL:-}" =~ ^emulator-[0-9]+$ ]]; then
    echo "Only a single disposable Android emulator is supported" >&2
    exit 2
fi
[[ "$(adb devices | awk 'NR>1 && NF {print $1, $2}')" == "$ANDROID_SERIAL device" ]] || exit 2
device() { adb -s "$ANDROID_SERIAL" "$@"; }
shell() { device shell "$@" | tr -d '\r'; }
[[ "$(shell getprop ro.kernel.qemu)" == 1 && "$(shell getprop ro.build.version.sdk)" -ge 35 ]] || exit 2
[[ -s "$RUNNER_TEMP/smoke.p12" ]]
dir=$(mktemp -d)
app=com.crackrammer.prismrover
timeout=data_sync_fgs_timeout_duration
old=$(shell device_config get activity_manager "$timeout")
restore() {
    if [[ "$old" == null ]]; then
        shell device_config delete activity_manager "$timeout" >/dev/null
    elif [[ "$old" =~ ^[0-9]+$ ]]; then
        shell device_config put activity_manager "$timeout" "$old" >/dev/null
    fi
    device uninstall test.rover.vault >/dev/null || true
    python3 -c "import shutil,sys;shutil.rmtree(sys.argv[1])" "$dir"
}
trap restore EXIT
tools="$ANDROID_HOME/build-tools/$ANDROID_BUILD_TOOLS"
sdk="$ANDROID_HOME/platforms/android-36/android.jar"
javac --release 11 -cp "$sdk" -d "$dir" e2e/android/vault/Probe.java
"$tools/d8" --min-api 26 --lib "$sdk" --output "$dir" "$dir/test/rover/vault/Probe.class"
"$tools/aapt2" link -I "$sdk" --manifest e2e/android/vault/AndroidManifest.xml -o "$dir/vault.apk"
(cd "$dir"; zip -q vault.apk classes.dex)
"$tools/apksigner" sign --ks "$RUNNER_TEMP/smoke.p12" --ks-pass pass:android "$dir/vault.apk"
device install --no-incremental "$dir/vault.apk"
probe() {
    shell am instrument -w -e scenario "$1" test.rover.vault/.Probe | grep -q 'probe=pass' || {
        echo "Android vault probe failed at $1" >&2; return 1;
    }
}
launch() {
    shell am start -W -n "$app/.MainActivity" | grep -q 'Status: ok'
    shell dumpsys activity activities | grep -E "(topResumedActivity|mResumedActivity).*$app" >/dev/null
}
# Signature/empty-sandbox check happens before any state reset.
for scenario in truncate missing blocked; do
    probe "$scenario"
    launch
    shell am force-stop "$app"
    probe "check-$scenario"
    shell pm clear "$app" | grep -q Success
    echo "PASS Android vault preserves existing storage ($scenario)"
done

[[ "$old" == null || "$old" =~ ^[0-9]+$ ]]
shell device_config put activity_manager "$timeout" 5000
probe keep-alive
shell pm grant "$app" android.permission.POST_NOTIFICATIONS
launch
is_active() {
    shell dumpsys activity services "$app" | grep 'isForeground=true' >/dev/null
}
for i in {1..40}; do
    if is_active; then break; fi
    sleep 0.25
done
is_active || { echo 'Keep alive did not start' >&2; exit 1; }
shell input keyevent KEYCODE_HOME
for i in {1..80}; do
    if ! shell dumpsys activity services "$app" | grep "ServiceRecord{.*KeepAliveService" >/dev/null; then break; fi
    sleep 0.25
done
if is_active; then echo 'Keep alive exceeded the test timeout' >&2; exit 1; fi
probe check-fresh
shell pm clear "$app" | grep -q Success
echo "PASS Android fresh key, background service expiry and settings reset"
