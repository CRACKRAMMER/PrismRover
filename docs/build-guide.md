# PrismRover Multi-Platform Build & Deployment Guide

PrismRover targets **four native client platforms** (**Windows**, **macOS**, **Linux**, **Android**) powered by **Tauri v2**, plus **zero-CGO Go host & control-plane binaries** (`prover`, `proverd`, `prover-coord`).

---

## 1. Prerequisites

- **Go 1.27.4 (see apps/daemon/go.mod)** (builds all Go binaries with `CGO_ENABLED=0` — zero C compiler needed)
- **Node.js 22** and **npm 10+** (builds `apps/web` React 19 UI bundle)
- **Rust stable 1.92+** (`rustup`, `cargo`) for the Rust engine in `apps/engine` and Tauri v2 desktop and mobile packaging in `apps/native`
- **Linux desktop build deps**: `webkit2gtk-4.1`, `gtk+-3.0`, `libayatana-appindicator3` (or `libappindicator3`)
- **Android APK build deps** (optional) include JDK 17 or 21, Android SDK 36 (`ANDROID_HOME`), Build Tools 36.0.0 and NDK 29.0.14206865 (`NDK_HOME`).

---

## 2. Building Go Binaries (`prover`, `proverd`, `prover-coord`)

```bash
npm run design:check
npm ci
npm ci --prefix apps/native
node scripts/check-versions.mjs

# Run full pure-Go unit & integration tests (CGO_ENABLED=0)
make test

# Run race detector across all Go packages
make test-race

# Build all 3 binaries for the current host into ./bin/
make build

# Cross-compile all 3 binaries for linux/darwin/windows + UI bundle + SHA256SUMS.txt
./scripts/build-all.sh

# Same binary matrix and checksums, without rebuilding the web UI
make build-all
```

The build produces `prover`, `proverd` and `prover-coord` for Linux amd64/arm64, Darwin amd64/arm64 and Windows amd64 under `bin/dist/`. Verify with `(cd bin/dist && sha256sum -c SHA256SUMS.txt)` on Linux.

## 3. Native packages

Keep local installers and a single `SHA256SUMS.txt` directly in `releases/`. After verifying a Linux x64 build (AppImage and deb) or a signed universal APK, run `npm run release:collect -- linux android` from the repository root. Omit any platform you did not build. This replaces matching filenames and retains the other platforms. For verified Windows and macOS downloads, copy the `PrismRover-*.exe` and `PrismRover-*.dmg` files directly into `releases/` and run `npm run release:collect` without arguments to refresh checksums. Keep logs and screenshots outside this directory.

The web, desktop and Android builds write to separate directories under `apps/web` (`dist`, `dist-desktop` and `dist-android`). The native builds also use separate Vite caches. Run one build per target at a time. Keep the desktop configuration flag when calling Tauri directly so it embeds the matching assets and sidecars.

Run in the repository root after both npm installs. Use a native runner for each desktop OS. The desktop build invokes `apps/native/sidecars.mjs` for the current architecture. Use `nsis` on Windows or `dmg` on macOS in place of the Linux bundle list.

```bash
(cd apps/native/src-tauri && cargo test --locked)
(cd apps/daemon && PRISM_TEST_NATIVE=1 go test -count=1 -run TestNativeInterop ./internal/p2p)
NO_STRIP=true APPIMAGE_EXTRACT_AND_RUN=1 npm --prefix apps/native run build -- --bundles deb,appimage
node scripts/smoke-engine.mjs apps/native/src-tauri/target/release/bundle/appimage/*/usr/bin
node scripts/package-digests.mjs apps/native/src-tauri/target/release/bundle
```

For Linux window lifecycle tests, install KWin Wayland, qdbus6, Python D-Bus bindings and PyGObject. Run the following from the repository root. It starts a private desktop and session bus, checks direct exit without a panel, checks background operation with a tray and then simulates the panel disappearing before close.

```bash
python3 scripts/linux-window-test.py apps/native/src-tauri/target/release/bundle/appimage/*.AppImage
```

### Windows and macOS on GitHub Actions

Run **PrismRover Release Build (Manual Only)** from the revision you want to verify. Select `windows_macos_only` to limit the build to Windows x64, macOS Apple Silicon and macOS Intel. This option skips the standalone Go cross-build, Linux and Android, even if `build_android` is checked. Leave it unchecked for the full matrix.

```bash
gh workflow run release.yml --ref "$(git branch --show-current)" -f version=0.2.0 -f windows_macos_only=true -f build_android=false
```

The Windows runner installs the NSIS package into a temporary directory. Each macOS runner mounts the DMG read-only and checks the architecture of all four executables. The runners start the packaged tools with an isolated home and empty PATH, check the RPC protocol and compare the running host and engine build numbers. Download each artifact into its own directory and verify `SHA256SUMS.txt` against the enclosed package. These jobs do not publish a release, test GUI upgrades or perform distribution signing or notarization.

### Android

Initialize the generated project once per clean checkout. Keep signing configuration outside the repository. The following creates a debug APK for testing on arm64 and x86_64.

```bash
rustup target add aarch64-linux-android x86_64-linux-android
cd apps/native
npm run android:init -- --ci
npm run android:build -- --apk --target aarch64 --target x86_64 --debug
```

The manual release workflow builds an explicitly unsigned Android arm64 artifact. It excludes debug APKs. Run `node --test scripts/package-digests.test.mjs` to check artifact selection. For a locally signed build, call `node scripts/package-digests.mjs apps/native/src-tauri/gen/android/app/build/outputs/apk` without the CI-only `apk` argument, then use `apksigner verify --verbose` on the APK. Keep one release output per format in the input directory. Treat the resulting artifacts as candidates until signing, upgrade and device tests have been recorded. See [acceptance notes](implementation-acceptance.md).

## 4. Deploying `prover-coord` on a VPS (Systemd + Zero-Log Nginx/Caddy)

```bash
# 1. Install binary and hardened systemd unit
sudo install -m 0755 bin/dist/prover-coord-linux-amd64 /usr/local/bin/prover-coord
sudo useradd --system --no-create-home --shell /usr/sbin/nologin prover-coord
sudo mkdir -p /etc/prism-rover
sudo cp docs/deploy/prover-coord.yaml.example /etc/prism-rover/prover-coord.yaml
sudo cp docs/deploy/prover-coord.service /etc/systemd/system/prover-coord.service

# 2. Store runtime secrets (0600) — never commit to git
sudo tee /etc/prism-rover/prover-coord.env >/dev/null <<'EOF'
CITADEL_PUBLIC_URL=https://auth.example.com
CITADEL_INTERNAL_URL=http://127.0.0.1:8082
CITADEL_INTERNAL_SECRET=replace-me
CITADEL_HEADER_HMAC_SECRET=replace-me
EOF
sudo chmod 0600 /etc/prism-rover/prover-coord.env

# 3. Enable & start service
sudo systemctl daemon-reload
sudo systemctl enable --now prover-coord

# 4. Install zero-log reverse proxy (Nginx OR Caddy) on TCP 443 ONLY
sudo cp docs/deploy/nginx-prover-coord.conf /etc/nginx/sites-available/prover-coord
sudo nginx -t && sudo systemctl reload nginx

# 5. Open direct UDP 3478 on VPS firewall (NEVER proxy UDP STUN)
sudo ufw allow 3478/udp
```

---

## 5. Host Quick Start (`prover`) & Project `prover.yaml`

```bash
# Option A: Direct-only mode across LAN / Tailscale / ZeroTier (zero coord server required)
prover up --bind auto --tls --direct-only

# Option B: Bind host to prover-coord (Citadel OAuth2 PKCE, PAT, or 5-min pairing token)
prover login --coord https://coord.example.com --pairing-token ptk_...
prover up --bind auto --tls --coord https://coord.example.com

# Optional embedded Tailscale tsnet mode (disabled by default; never preempts host tailscaled)
prover up --tsnet --hostname my-workstation
```

### Project-Level `prover.yaml` (Repository Root)

```yaml
worktree:
  # Linked via Symlink on Linux/macOS and Directory Junction on Windows.
  # Automatically excluded from hidden Git Checkpoints (refs/prover/checkpoints/*).
  sharedDirectories:
    - node_modules
    - .venv
    - .cache
  setupCommands:
    - go mod download
```

### Host-Local API Profiles (`~/.local/share/prism-rover/api_profiles.json`, `0600`)

Configure named `openai_compat`, `anthropic`, or `gemini` profiles in PrismRover's **Settings → API Profiles** tab. Raw keys are stored strictly on the host (`0600`), support `${ENV_VAR}` references, are masked in all client responses, and optionally pass through as environment variables to `claude_code` and `codex` CLI subprocesses.
