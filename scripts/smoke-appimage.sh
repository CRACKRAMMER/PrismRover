#!/usr/bin/env bash
# Run only on the trusted output of this build. AppRun prepares WebKit,
# the GTK theme and all paths for both FUSE and extracted AppImages.
set -euo pipefail
umask 077
release=$(realpath "$1")
shopt -s nullglob
images=("$release"/bundle/appimage/*.AppImage)
[[ ${#images[@]} == 1 && -f "${images[0]}" && -x "${images[0]}" && ! -L "${images[0]}" ]] ||
  { echo "Expected exactly one AppImage" >&2; exit 2; }
root=$(mktemp -d)
trap 'rm -rf -- "$root"' EXIT
(cd "$root" && env -u APPIMAGE_EXTRACT_AND_RUN "${images[0]}" --appimage-extract >/dev/null)
app="$root/squashfs-root"
bin="$app/usr/bin"
test -x "$app/AppRun"
for file in prism-rover-native proverd prover rover-engine; do
  [[ -f "$bin/$file" && -x "$bin/$file" && ! -L "$bin/$file" &&
     $(realpath "$bin/$file") == "$bin/$file" ]] ||
    { echo "Missing or invalid packaged executable $file" >&2; exit 2; }
  # linuxdeploy relocates the ELF headers and RUNPATH. Check code and
  # read-only data independently, leaving both executables untouched.
  objcopy --dump-section .text="$root/code" --dump-section .rodata="$root/data" \
    "$release/$file" "$root/copy"
  objcopy --dump-section .text="$root/packed-code" --dump-section .rodata="$root/packed-data" \
    "$bin/$file" "$root/copy"
  test -s "$root/code" && test -s "$root/data" || exit 2
  cmp "$root/code" "$root/packed-code"
  if [[ $file == prism-rover-native ]]; then
    /usr/bin/python3 - "$root/data" "$root/packed-data" <<'CHECK_APP'
from pathlib import Path
import sys
plain, packed = (Path(name).read_bytes() for name in sys.argv[1:])
marker = b"__TAURI_BUNDLE_TYPE_VAR_UNK"
if plain.count(marker) != 1 or plain.replace(marker, b"__TAURI_BUNDLE_TYPE_VAR_APP") != packed:
    raise SystemExit("Mismatched AppImage application data")
CHECK_APP
  else
    cmp "$root/data" "$root/packed-data"
  fi
  rm "$root/code" "$root/data" "$root/packed-code" "$root/packed-data" "$root/copy"
done
for field in Exec Icon StartupWMClass; do
  grep -Fxq "$field=prism-rover-native" "$app/PrismRover.desktop"
done
test -s "$app/prism-rover-native.png"
echo "Matched AppImage code, read-only data, launcher and icon"
node scripts/smoke-engine.mjs "$bin"
export PRISM_TEST_APPIMAGE="${images[0]}"
/usr/bin/python3 scripts/smoke-desktop.py "$app/AppRun"
if [[ ${PRISM_TEST_KWIN:-0} == 1 ]]; then
  /usr/bin/python3 scripts/smoke-desktop.py "$app/AppRun" --kwin
fi
