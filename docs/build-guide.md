# PrismRover Multi-Platform Build & Deployment Guide (Rust v2)

PrismRover targets **four native client platforms** (**Windows**, **macOS**, **Linux**, **Android**) powered by **Tauri v2**, backed by **pure-Rust zero-CGO host, engine & control-plane binaries** (`prover`, `proverd`, `prover-coord`, `rover-engine`).

---

## 1. Prerequisites

- **Rust stable 1.92+** (`rustup`, `cargo`) — builds the entire 15-crate Rust workspace (`prover`, `proverd`, `prover-coord`, `rover-engine`) and Tauri v2 native shells.
- **Node.js 22** and **npm 10+** — builds `apps/web` React 19 UI bundle and runs protocol/version/smoke scripts.
- **Linux desktop build deps**: `webkit2gtk-4.1`, `gtk+-3.0`, `libayatana-appindicator3` (or `libappindicator3`).
- **Android APK build deps** (optional): JDK 17 or 21, Android SDK 36 (`ANDROID_HOME`), Build Tools 36.1.0, and NDK 29.0.14206865 (`NDK_HOME`).

---

## 2. Building & Testing Rust Binaries (`prover`, `proverd`, `prover-coord`, `rover-engine`)

```bash
npm run design:check
npm ci
npm ci --prefix apps/native
node scripts/check-versions.mjs
node --test scripts/package-digests.test.mjs
npm run protocol:check

# Run full Rust workspace unit & integration tests (zero CGO)
make test

# Run strict clippy across all targets (-D warnings)
make lint

# Build all 4 release binaries into ./bin/
make build

# Run frontend typecheck, Vitest suite, and production bundle
npm --prefix apps/web run typecheck
npm --prefix apps/web run test
make build-web

# Run end-to-end smoke check with empty PATH against compiled binaries
node scripts/smoke-engine.mjs target/release
```

---

## 3. Native Packages (Desktop & Android)

Keep local installers and a single `SHA256SUMS.txt` directly in `releases/`. After verifying a Linux x64 build (AppImage and `.deb`) or a signed APK, run `npm run release:collect -- linux android` from the repository root (omitting any platform you did not build). For just AppImage and the signed universal APK, use `npm run release:collect -- appimage android`. This retains the existing `.deb` and includes it in the checksum file.

The web, desktop, and Android builds write to separate output directories under `apps/web` (`dist`, `dist-desktop`, and `dist-android`). Run one target build at a time.

```bash
# Run native Tauri Rust unit tests
(cd apps/native/src-tauri && cargo test --locked)

# Build Linux .deb and AppImage (invokes apps/native/sidecars.mjs automatically)
NO_STRIP=true APPIMAGE_EXTRACT_AND_RUN=1 npm --prefix apps/native run build -- --bundles deb,appimage

# Verify both packages with matching tools, private WebKit and D-Bus sessions
bash scripts/smoke-deb.sh apps/native/src-tauri/target/release
bash scripts/smoke-appimage.sh apps/native/src-tauri/target/release
node scripts/package-digests.mjs apps/native/src-tauri/target/release/bundle deb,appimage
```

To exercise native accessibility on Linux, install the AT-SPI 2 launcher, registry daemon and Python GI bindings for `Atspi`. The test starts them inside the disposable Xvfb desktop. It finds all twelve settings actions through the accessibility tree, activates **Total usage** and verifies keyboard focus in WebKit. The optional KWin check runs in a second private desktop.

```bash
PRISM_TEST_ATSPI=1 PRISM_TEST_KWIN=1 bash scripts/smoke-appimage.sh apps/native/src-tauri/target/release
```

### Windows and macOS on GitHub Actions (Manual Dispatch Only)

The [CI workflow](../.github/workflows/ci.yml) runs on main pushes, pull requests, a schedule and manual dispatch. The [release build](../.github/workflows/release.yml) requires manual dispatch. It packages the selected commit. Changes present only in a local working tree cannot be verified by that run.

Use a trusted ref containing the reviewed changes and a version matching the native manifest. This example requests Windows x64 NSIS and macOS Intel and Apple silicon disk images.

```bash
gh workflow run release.yml --ref main -f version=0.2.0 -f windows_macos_only=true -f build_android=false
```

The Windows job installs into a unique runner directory, checks executable architecture, reports the presence of embedded signature metadata and verifies the sidecars. The macOS jobs verify and mount the DMG read-only, then check the application version, executable name and CPU architecture.

The [macOS configuration](../apps/native/src-tauri/tauri.macos.conf.json) enables [Tauri ad-hoc signing](https://v2.tauri.app/distribute/sign/macos/#ad-hoc-signing) for verification builds. Tauri signs the nested executables and then seals the application before creating the DMG. A linker signature on the arm64 executable alone leaves the bundle without `Contents/_CodeSignature/CodeResources`. The [macOS smoke test](../scripts/smoke-macos-app.sh) requires that manifest and checks the [whole app bundle](https://developer.apple.com/library/archive/technotes/tn2206/_index.html) and each helper separately on both architectures. Missing or invalid signatures stop the test before launch.

For a Developer ID build, set `APPLE_SIGNING_IDENTITY` to the certificate identity in the signing environment, including when importing a certificate. [The pinned Tauri CLI](https://github.com/tauri-apps/tauri/blob/tauri-cli-v2.13.1/crates/tauri-cli/src/interface/rust.rs#L1467-L1474) gives the environment variable precedence. The verification workflow uses no Apple account and does not establish a trusted publisher or notarize the application.

All three jobs run the bundled CLI and host in a private environment. Treat desktop interaction as a separate acceptance item. See the [native test guide](../e2e/README.md#native-checks).

### Android APK

Keep signing keystores and `keystore.properties` outside Git. For a universal APK covering all four ABIs, run the following from the repository root.

```bash
rustup target add aarch64-linux-android armv7-linux-androideabi i686-linux-android x86_64-linux-android
# On a fresh checkout, initialize once before configuring local signing.
npm --prefix apps/native run android:init -- --ci
npm --prefix apps/native run android:build -- --apk
```

Verify the signed release with `apksigner verify --verbose --print-certs <apk>`. Compare the certificate digest with the previous release before collecting. For a single emulator build, append `--target x86_64` to the build command and use the [native test guide](../e2e/README.md#native-checks).

---

## 4. Deploying `prover-coord` on a VPS (Systemd + Zero-Log Nginx/Caddy)

```bash
# 1. Install binary and hardened systemd unit
sudo install -m 0755 bin/prover-coord /usr/local/bin/prover-coord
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

# 3. Enable & start service (supports atomic config hot-reload via SIGHUP or `prover-coord reload`)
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
```

### Project-Level `prover.yaml` (Repository Root)

```yaml
worktree:
  # Linked via Symlink on Linux/macOS and Directory Junction on Windows.
  # Automatically excluded from hidden Git Checkpoints and Worktree Space Cleanup.
  sharedDirectories:
    - node_modules
    - .venv
    - .cache
  # Requires explicit per-SHA-256 user trust confirmation before execution.
  setupCommands:
    - cargo fetch
```

### Host-Local Encrypted API Profiles

Configure named `openai_compat`, `anthropic`, or `gemini` profiles in **Settings → API Profiles**. Raw API keys are encrypted at rest inside the host's `DeviceVault` (AES-256-GCM + OS KeyStore), never written in plaintext to `api_profiles.json`, support `${ENV_VAR}` references, and are always masked in client responses.
