#!/usr/bin/env bash
# Run on the read-only mount of a trusted build. Check the bundle seal
# before running any tools, without changing signatures or trust settings.
set -euo pipefail
app=$1
arch=$2
version=$3
bin="$app/Contents/MacOS"
info="$app/Contents/Info.plist"

[[ $arch == arm64 || $arch == x86_64 ]]
for dir in "$app" "$app/Contents" "$bin"; do
  [[ -d $dir && ! -L $dir ]]
done
[[ -f $info && ! -L $info ]]
# A linker signature on an arm64 executable is not a bundle resource seal.
seal="$app/Contents/_CodeSignature"
if [[ ! -d $seal || -L $seal || ! -f $seal/CodeResources || ! -s $seal/CodeResources || -L $seal/CodeResources ]]; then
  echo "Missing or invalid macOS bundle resource seal (CodeResources)" >&2
  exit 1
fi
[[ $(plutil -extract CFBundleShortVersionString raw -o - "$info") == "$version" ]]
[[ $(plutil -extract CFBundleExecutable raw -o - "$info") == prism-rover-native ]]

for file in prism-rover-native prover proverd rover-engine; do
  exe="$bin/$file"
  [[ -f $exe && -x $exe && ! -L $exe ]]
  lipo "$exe" -verify_arch "$arch"

  # The main executable's signature seals the resources of PrismRover.app.
  # Verifying just Contents/MacOS/prism-rover-native loses that context.
  target=$exe
  verify=(--verify --strict)
  if [[ $file == prism-rover-native ]]; then
    target=$app
    verify+=(--deep)
  fi
  if ! meta=$(LC_ALL=C codesign -dv --verbose=2 "$target" 2>&1); then
    echo "Cannot verify signature status for $file" >&2
    exit 1
  fi
  codesign "${verify[@]}" "$target"
  signature=embedded
  if grep -q 'Signature=adhoc' <<<"$meta"; then signature=ad-hoc; fi
  echo "$file architecture=$arch signature=$signature"
done

node scripts/smoke-engine.mjs "$bin"
