#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DIST_DIR="${DIST_DIR:-${ROOT_DIR}/bin/dist}"
VERSION="${VERSION:-0.2.0}"
COMMIT="$(git -C "${ROOT_DIR}" rev-parse --short HEAD 2>/dev/null || echo "dev")"
LDFLAGS="-s -w -X github.com/prism-rover/prover/apps/daemon/internal/daemon.Version=${VERSION} -X github.com/prism-rover/prover/apps/daemon/internal/daemon.Commit=${COMMIT}"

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

Builds PrismRover UI bundle and cross-compiles zero-CGO Go binaries
(prover, proverd, prover-coord) for Linux, macOS, and Windows.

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

echo "==> Cross-compiling Go binaries (CGO_ENABLED=0, version=${VERSION}, commit=${COMMIT})..."
TARGETS=(
  "linux amd64"
  "linux arm64"
  "darwin amd64"
  "darwin arm64"
  "windows amd64"
)

artifacts=()
for pair in "${TARGETS[@]}"; do
  read -r os arch <<< "${pair}"
  ext=""
  if [[ "${os}" == "windows" ]]; then ext=".exe"; fi
  for tool in prover proverd prover-coord; do
    artifacts+=("${tool}-${os}-${arch}${ext}")
  done
  echo "  -> ${os}/${arch}"
  (
    cd "${ROOT_DIR}/apps/daemon"
    CGO_ENABLED=0 GOOS="${os}" GOARCH="${arch}" go build -ldflags "${LDFLAGS}" -o "${DIST_DIR}/prover-${os}-${arch}${ext}" ./cmd/prover
    CGO_ENABLED=0 GOOS="${os}" GOARCH="${arch}" go build -ldflags "${LDFLAGS}" -o "${DIST_DIR}/proverd-${os}-${arch}${ext}" ./cmd/proverd
    CGO_ENABLED=0 GOOS="${os}" GOARCH="${arch}" go build -ldflags "${LDFLAGS}" -o "${DIST_DIR}/prover-coord-${os}-${arch}${ext}" ./cmd/prover-coord
  )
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
