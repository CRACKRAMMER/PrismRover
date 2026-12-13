# PrismRover Multi-Platform Build & Deployment Guide

PrismRover targets **four native client platforms** (**Windows**, **macOS**, **Linux**, **Android**) powered by **Tauri v2**, plus **zero-CGO Go host & control-plane binaries** (`prover`, `proverd`, `prover-coord`).

---

## 1. Prerequisites

- **Go 1.23+** (builds all Go binaries with `CGO_ENABLED=0` — zero C compiler needed)
- **Node.js 20+** and **npm 10+** (builds `apps/web` React 19 UI bundle)
- **Rust 1.77+** (`rustup`, `cargo`) for `apps/native` Tauri v2 desktop & mobile packaging
- **Linux desktop build deps**: `webkit2gtk-4.1`, `gtk+-3.0`, `libayatana-appindicator3` (or `libappindicator3`)
- **Android APK build deps** (optional): Android SDK (`ANDROID_HOME`), Android NDK (`NDK_HOME`), and Rust Android targets (`aarch64-linux-android`, `armv7-linux-androideabi`, `x86_64-linux-android`)

---

## 2. Building Go Binaries (`prover`, `proverd`, `prover-coord`)

```bash
# Run full pure-Go unit & integration tests (CGO_ENABLED=0)
make test

# Run race detector across all 14 packages
make test-race

# Build all 3 binaries for the current host into ./bin/
make build

# Cross-compile all 3 binaries for linux/darwin/windows + UI bundle + SHA256SUMS.txt
./scripts/build-all.sh
```

Output artifacts in `bin/dist/`:
- `prover-{linux,darwin,windows}-{amd64,arm64}[.exe]` — Human & Agent CLI
- `proverd-{linux,darwin,windows}-{amd64,arm64}[.exe]` — Host Daemon
- `prover-coord-{linux,darwin,windows}-{amd64,arm64}[.exe]` — Zero-Log Public Coordination Node (~12 MB)

---

## 3. Building the Four-Platform Tauri v2 Native App (`apps/native`)

### Desktop (Windows / macOS / Linux)

```bash
# Run Rust unit tests (TLS SHA-256 pinning, Ed25519/ECDSA vault, RFC 5389 STUN, SSH parser)
cd apps/native/src-tauri && cargo test

# Live desktop development (runs Vite dev server + Tauri window)
cd apps/native && npm install && npm run dev

# Production installer bundle (.deb / .AppImage / .dmg / .msi / .exe)
./scripts/build-all.sh --native
```

### Android APK / AAB

```bash
rustup target add aarch64-linux-android armv7-linux-androideabi x86_64-linux-android
cd apps/native
npm install
npm run android:init   # One-time Gradle project generation
npm run android:build  # Builds signed/unsigned APK & AAB (minSdkVersion 26)
```

---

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
