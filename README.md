# PrismRover (`prover`)

Four-platform (**Windows / macOS / Linux / Android**) native remote development and multi-Coding Agent orchestration workbench with **strict control-plane/data-plane separation** and **zero-relay direct / pure-P2P networking**.

## Highlights

- **Zero Business Data Over Servers (Fail-Closed No-TURN)**: Code, Git diffs, PTY streams, SSH traffic, agent conversations, and approval cards travel exclusively over direct **LAN / Tailscale / ZeroTier** TLS-pinned links or **WebRTC DataChannel pure P2P** (`pion/webrtc/v4`).
- **Optional Zero-Log Coordination Node (`prover-coord`)**: Handles only Citadel (or generic OIDC) authentication, minimal device public-key directory, direct UDP STUN (`:3478`), in-memory Trickle ICE signaling, and zero-content mobile wakeup pushes (`approval_waiting`). No standalone public Admin HTML UI; managed via PrismRover's embedded Settings drawer or local VPS Unix socket CLI.
- **Parallel Git Worktrees & Hidden Checkpoints**: Instant isolated worktrees with `prover.yaml` `sharedDirectories` (Symlink on Unix, Junction on Windows), per-turn hidden Git checkpoints (`refs/prover/checkpoints/*`) that exclude shared dependency directories, unified/split Diff with **batch inline review comments back to the agent**, and full stage/unstage/AI-draft-commit/push workflow.
- **Multi-Agent Control Plane (BYO Everything)**: First-class support for **Claude Code**, **Codex CLI**, generic **ACP / MCP**, and a built-in **5-tool sandboxed Go `api` engine** backed by host-local (`0600`) named API Profiles (`openai_compat`, `anthropic`, `gemini`) with CLI env passthrough, **Chat UI / Raw CLI** lossless switching, 3-tier permission gates (`Supervised` / `Auto-Edit` / `Full Access`), and **HTTP 429 quota detection with one-click Handoff**.
- **Four-Platform Tauri v2 Native App (`apps/native`)**: Shared React 19 UI (`apps/web`) + Rust `rustls` SHA-256 certificate pinning, OS-scoped Ed25519/ECDSA identity vault, desktop tray & global shortcut, and mobile-first Android approval banner + virtual terminal key bar.

## Quick Start

```bash
# 1. Run Go unit & race tests (CGO_ENABLED=0)
make test
make test-race

# 2. Build prover, proverd, and prover-coord for current OS/arch
make build

# 3. Start host daemon directly on LAN / Tailscale / ZeroTier (zero coord needed)
./bin/prover up --bind auto --tls --direct-only

# 4. Or bind host to your prover-coord node (Citadel OAuth2 PKCE / PAT / 5-min pairing token)
./bin/prover login --coord https://coord.example.com --pairing-token ptk_...
./bin/prover up --bind auto --tls --coord https://coord.example.com

# 5. Preview UI locally with built-in 4-node Mock Demo
cd apps/web && npm install && npm run dev

# 6. Run Rust native tests & cross-compile all release binaries
cd apps/native/src-tauri && cargo test
./scripts/build-all.sh
```

## Documentation

- [System Architecture](docs/architecture.md)
- [Specification (Single Source of Truth)](SPEC.md)
- [Citadel & Generic OIDC Integration Guide](docs/citadel-integration.md)
- [Multi-Platform Build & VPS Deployment Guide](docs/build-guide.md)
- [Zero-Log Deploy Templates](docs/deploy/) (`nginx-prover-coord.conf`, `Caddyfile.coord`, `prover-coord.service`, `prover-coord.yaml.example`)

## License

Apache License 2.0 — see [LICENSE](LICENSE).
