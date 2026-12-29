#!/usr/bin/env bash
set -euo pipefail
if [[ "${PRISM_DISPOSABLE_ANDROID:-}" != 1 || ! "${ANDROID_SERIAL:-}" =~ ^emulator-[0-9]+$ ]]; then
    echo "Set ANDROID_SERIAL to the disposable emulator and PRISM_DISPOSABLE_ANDROID=1" >&2
    exit 2
fi
[[ "$(adb devices | awk 'NR>1 && NF {print $1, $2}')" == "$ANDROID_SERIAL device" ]] || exit 2
[[ $(adb -s "$ANDROID_SERIAL" shell getprop ro.kernel.qemu | tr -d '\r') == 1 ]] || exit 2
tools="$ANDROID_HOME/build-tools/${ANDROID_BUILD_TOOLS:-36.1.0}"
sdk="$ANDROID_HOME/platforms/android-${ANDROID_COMPILE_SDK:-36}/android.jar"
dir=$(mktemp -d)
trap 'python3 -c "import shutil,sys;shutil.rmtree(sys.argv[1])" "$dir"' EXIT
javac --release 11 -cp "$sdk" -d "$dir" e2e/android/{Distributor,FixtureIme}.java
"$tools/d8" --min-api 26 --lib "$sdk" --output "$dir" "$dir/test/rover/push/"*.class
"$tools/aapt2" compile --dir e2e/android/res -o "$dir/res.zip"
"$tools/aapt2" link -I "$sdk" "$dir/res.zip" --manifest e2e/android/AndroidManifest.xml -o "$dir/push.apk"
(cd "$dir"; zip -q push.apk classes.dex)
keytool -genkeypair -keyalg RSA -keystore "$dir/test.p12" -storepass android -alias smoke -dname CN=OfflineSmoke -validity 1 >/dev/null
"$tools/apksigner" sign --ks "$dir/test.p12" --ks-pass pass:android "$dir/push.apk"
adb -s "$ANDROID_SERIAL" install --no-incremental "$dir/push.apk"
