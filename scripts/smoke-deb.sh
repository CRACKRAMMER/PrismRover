#!/usr/bin/env bash
# Verify and run the contents of the Debian package. Never install it or
# execute maintainer scripts. This is for the trusted, freshly built CI output.
set -euo pipefail
umask 077
release=$(realpath "$1")
shopt -s nullglob
bundles=("$release"/bundle/deb/*.deb)
[[ ${#bundles[@]} == 1 && -f "${bundles[0]}" && ! -L "${bundles[0]}" ]] ||
  { echo "Expected exactly one Debian package" >&2; exit 2; }
root=$(mktemp -d)
trap 'rm -rf -- "$root"' EXIT
package=${bundles[0]}
[[ $(ar p "$package" debian-binary) == "2.0" ]]
ar p "$package" data.tar.gz |
  tar -xzf - -C "$root" --no-same-owner --no-same-permissions --keep-old-files
bin="$root/usr/bin"
for file in prism-rover-native proverd prover rover-engine; do
  [[ -f "$bin/$file" && -x "$bin/$file" && ! -L "$bin/$file" &&
     $(realpath "$bin/$file") == "$bin/$file" ]] ||
    { echo "Missing or invalid packaged executable $file" >&2; exit 2; }
  if [[ $file == prism-rover-native ]]; then
    # Tauri replaces a single compile-time marker before creating the DEB
    # then restores the unbundled executable. No other byte may differ.
    /usr/bin/python3 - "$release/$file" "$bin/$file" <<'CHECK_APP'
from pathlib import Path
import sys
plain, packed = (Path(name).read_bytes() for name in sys.argv[1:])
marker = b"__TAURI_BUNDLE_TYPE_VAR_UNK"
if plain != packed and (
    plain.count(marker) != 1 or
    plain.replace(marker, b"__TAURI_BUNDLE_TYPE_VAR_DEB") != packed
):
    raise SystemExit("Mismatched packaged executable prism-rover-native")
CHECK_APP
  else
    cmp "$release/$file" "$bin/$file" ||
      { echo "Mismatched packaged executable $file" >&2; exit 2; }
  fi
done
desktop="$root/usr/share/applications/PrismRover.desktop"
for field in Exec Icon StartupWMClass; do
  grep -Fxq "$field=prism-rover-native" "$desktop" ||
    { echo "Incorrect desktop entry $field" >&2; exit 2; }
done
for size in 32x32 128x128 512x512; do
  test -s "$root/usr/share/icons/hicolor/$size/apps/prism-rover-native.png"
done

echo "Matched packaged desktop, sidecars, launcher and icons"
node scripts/smoke-engine.mjs "$bin"
/usr/bin/python3 scripts/smoke-desktop.py "$bin/prism-rover-native"

/usr/bin/python3 scripts/smoke-desktop.py "$bin/prism-rover-native" --portal-shortcuts
if [[ ${PRISM_TEST_KWIN:-0} == 1 ]]; then
  /usr/bin/python3 scripts/smoke-desktop.py "$bin/prism-rover-native" --kwin
fi
