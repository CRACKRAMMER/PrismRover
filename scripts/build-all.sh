#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DIST_DIR="${DIST_DIR:-${ROOT_DIR}/bin/dist}"
VERSION="${VERSION:-0.2.0}"
COMMIT="$(git -C "${ROOT_DIR}" rev-parse --short HEAD 2>/dev/null || echo "dev")"
ROVER_BUILD="${ROVER_BUILD:-$(date +%s)000}"

BUILD_NATIVE=0
BUILD_ANDROID=0
SKIP_WEB=0

for arg in "$@"; do
  case "$arg" in
    --native) BUILD_NATIVE=1 ;;
    --android) BUILD_ANDROID=1 ;;
    --skip-web) SKIP_WEB=1 ;;
    -h|--help)
      cat <<EOF
Usage: scripts/build-all.sh [OPTIONS]

Builds PrismRover UI bundle and compiles Rust v2 binaries
(prover, proverd, prover-coord, rover-engine) for the current host target.

Options:
  --native     Also package the Tauri v2 desktop bundle for the current OS
  --android    Also package the Tauri v2 Android APK (requires ANDROID_HOME & NDK_HOME)
  --skip-web   Skip building apps/web UI bundle
EOF
      exit 0
      ;;
    *)
      echo "Unknown option: $arg" >&2
      exit 2
      ;;
  esac
done

if [[ ! "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]]; then
  echo "Invalid release version" >&2
  exit 2
fi
mkdir -p "${DIST_DIR}"

if [[ "${SKIP_WEB}" -eq 0 ]]; then
  echo "==> Building apps/web React 19 UI bundle..."
  (cd "${ROOT_DIR}/apps/web" && npm run build)
fi

HOST_TRIPLE="$(rustc -vV | awk '/^host:/{print $2}')"
EXT=""
if [[ "${HOST_TRIPLE}" == *"windows"* ]]; then EXT=".exe"; fi

echo "==> Building Rust v2 workspace binaries (${HOST_TRIPLE}, version=${VERSION}, commit=${COMMIT})..."
(
  cd "${ROOT_DIR}"
  PROVER_COMMIT="${COMMIT}" ROVER_BUILD="${ROVER_BUILD}" \
    cargo build --release --locked --workspace --bins
)

artifacts=()
for tool in prover proverd prover-coord rover-engine; do
  dst="${tool}-${HOST_TRIPLE}${EXT}"
  cp "${ROOT_DIR}/target/release/${tool}${EXT}" "${DIST_DIR}/${dst}"
  artifacts+=("${dst}")
done

echo "==> Generating SHA256SUMS.txt..."
(
  cd "${DIST_DIR}"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "${artifacts[@]}" > SHA256SUMS.txt
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "${artifacts[@]}" > SHA256SUMS.txt
  else
    echo "Missing SHA-256 utility" >&2
    exit 1
  fi
)

if [[ "${BUILD_NATIVE}" -eq 1 ]]; then
  echo "==> Building Tauri v2 native desktop bundle..."
  (cd "${ROOT_DIR}/apps/native" && npm run build)
fi

if [[ "${BUILD_ANDROID}" -eq 1 ]]; then
  echo "==> Building Tauri v2 Android APK..."
  if [[ -z "${ANDROID_HOME:-}" || -z "${NDK_HOME:-}" ]]; then
    echo "Error: ANDROID_HOME and NDK_HOME must be set to build Android APK." >&2
    exit 1
  fi
  (cd "${ROOT_DIR}/apps/native" && npm run android:build)
fi

echo "==> Build complete. Artifacts in ${DIST_DIR}:"
ls -lh "${DIST_DIR}"
