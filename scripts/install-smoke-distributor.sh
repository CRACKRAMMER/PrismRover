#!/usr/bin/env bash
set -euo pipefail
[[ "${ANDROID_SERIAL:-}" =~ ^emulator-[0-9]+$ ]] && [[ $(adb shell getprop ro.kernel.qemu | tr -d '\r') == 1 ]] || exit 2
tools="$ANDROID_HOME/build-tools/${ANDROID_BUILD_TOOLS:-36.1.0}"
sdk="$ANDROID_HOME/platforms/android-${ANDROID_COMPILE_SDK:-36}/android.jar"
dir=$(mktemp -d)
trap 'python3 -c "import shutil,sys;shutil.rmtree(sys.argv[1])" "$dir"' EXIT
javac --release 11 -cp "$sdk" -d "$dir" e2e/android/Distributor.java
"$tools/d8" --min-api 26 --lib "$sdk" --output "$dir" "$dir/test/rover/push/Distributor.class"
"$tools/aapt2" link -I "$sdk" --manifest e2e/android/AndroidManifest.xml -o "$dir/push.apk"
(cd "$dir"; zip -q push.apk classes.dex)
keytool -genkeypair -keyalg RSA -keystore "$dir/test.p12" -storepass android -alias smoke -dname CN=OfflineSmoke -validity 1 >/dev/null
"$tools/apksigner" sign --ks "$dir/test.p12" --ks-pass pass:android "$dir/push.apk"
adb install --no-incremental "$dir/push.apk"
