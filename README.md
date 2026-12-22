# PrismRover (`prover`)

PrismRover is a pure-Rust, local-first remote development and multi-Coding Agent orchestration workbench for **Windows, macOS, Linux, and Android** (powered by **Tauri v2**). The desktop bundle ships the Rust host daemon (`proverd`), CLI (`prover`), zero-log coordination server (`prover-coord`), and 3-OS automation engine (`rover-engine`). Local work requires no account, coordination server, or AI provider.

## Core Capabilities (Rust v2)

- **Strict Control-Plane / Data-Plane Separation (Fail-Closed No-TURN)**: Direct LAN / Tailscale / ZeroTier pinned-TLS WSS takes priority; cross-Internet traffic uses pure WebRTC DataChannel P2P (`webrtc-rs` + mandatory DTLS SHA-256 pinning, 16 KiB chunking, zero TURN relay). Optional `prover-coord` holds only device public keys & 5-minute pairing tokens with zero business logs.
- **OS KeyStore Envelope Encryption (`DeviceVault`)**: Local device secrets and host API Profile keys are AES-256-GCM encrypted at rest via macOS Keychain, Windows DPAPI, Linux Secret Service, or Android Keystore (with transparent legacy plaintext migration).
- **Git Worktrees, Safety-Hold Space Cleanup & Guided Code Review**: Parallel isolated worktrees with `prover.yaml` `sharedDirectories` (Symlink / Windows Junction), SHA-256 setup-command trust prompts, hidden per-turn Git checkpoints (`refs/prover/checkpoints/*`), Fail-Closed Worktree disk cleanup (skipping shared symlinks, recognizing squash-merges), and narrative-ordered **AI Guided Code Review Tours** (`Tour` mode with per-stop read tracking and Agent follow-up).
- **Multi-Agent Control Plane & Ecosystem Features**:
  - Supports Claude Code, Codex CLI, OpenCode, Pi, Gemini CLI, generic ACP, and built-in sandboxed `api` profiles (with dynamic model discovery & `api/<profile>/<model>` picker).
  - **Shared MCP Process Pool**: Deduplicates identical MCP stdio servers across parallel worktrees/racing via `sha256(cmd, args, sanitized_env)` with AppImage/session env stripping and a 10s failed-start circuit breaker.
  - **Interactive MCP Apps**: Sandboxed `<iframe sandbox="allow-scripts">` tool canvases with strict CSP and 16 KiB reverse model context (`mcp_app_<itemId>`).
  - **Cross-Host Peer Thread Handoff**: Single-Live Lock state machine transferring conversation history + uncommitted Git patches across paired hosts (blocking `.lfsconfig` smuggling & path traversal).
  - **AI Vault FTS5 Search**: Incremental SQLite FTS5 full-text search across PrismRover threads, memories, and external Claude Code / Codex JSONL logs (`Cmd/Ctrl+K`).
  - **Durable Resumable Workflows**: Multi-step SQLite-checkpointed pipelines (`worktree_create`, `agent_prompt`, `shell_verify`, `human_signal` up to 7 days, `git_commit`) that resume cleanly across restarts.
  - **Safe Passive Rate-Limit Guard (Default OFF)**: Zero background OAuth polling; passively tracks 429 errors & HTTP response headers, offers one-click manual switching for CLI instances, and optional opt-in failover for compliant API Profiles.
  - **Hybrid Speech Dictation**: Zero-CGO Web Speech live dictation + Whisper `/audio/transcriptions` API fallback with CN/EN filler cleanup and technical glossary normalization.
  - **Resource Attribution & Hang Watchdog**: Per-`(component, operation)` latency/byte attribution, dismissible host pressure alerts, and an OS-thread Tokio runtime stall watchdog with 128-entry ring breadcrumbs.
- **3-OS Browser Use & Computer Use**: CDP v2.5 Browser Use (DNS-level SSRF + redirect guards, multi-tab, live Screencast stream) and native Computer Use (Linux `0600` Xauthority + AT-SPI, macOS `AXUIElement` + `screencapture -l`, Windows `UIA` + `PrintWindow`), with password-manager blocklists and high-risk shortcut guards.
- **Android Companion**: Touch-first approval flow, terminal virtual key bar, UnifiedPush (ntfy-compatible) zero-content offline blind wakeup with Android 13+ `POST_NOTIFICATIONS` runtime prompt, and optional foreground keep-alive service.

## Platform 1.4 SDK

First-party extensions and independent desktop products are documented in [platform architecture](docs/platform-architecture.md), [extension API](docs/extension-api.md), [development guide](docs/extension-development.md), [product configuration](docs/product-profile.md), [service lifecycle](docs/service-manager.md), [permissions](docs/permission-model.md), [SDK versioning](docs/platform-versioning.md), and [BI Harness verification](docs/bi-harness-integration.md).

## Development & Verification

Run from the repository root with the [build prerequisites](docs/build-guide.md):

```bash
npm run design:check
npm ci
npm ci --prefix apps/native
node scripts/check-versions.mjs
node --test scripts/package-digests.test.mjs
npm run protocol:check
npm --prefix apps/web run typecheck
npm --prefix apps/web run test
make build-web
make test
make lint
make build
(cd apps/native/src-tauri && cargo test --locked)
node scripts/smoke-engine.mjs target/release
npm --prefix apps/native run build
```

The desktop build packages pure-Rust binaries (`prover`, `proverd`, `prover-coord`, `rover-engine`) via `apps/native/sidecars.mjs`. For local Tauri development, build `bin/proverd` with `make build` before running `npm --prefix apps/native run dev`.

## Documentation

- [System Architecture](docs/architecture.md)
- [Specification (Single Source of Truth)](SPEC.md)
- [Citadel & Generic OIDC Integration Guide](docs/citadel-integration.md)
- [Multi-Platform Build & VPS Deployment Guide](docs/build-guide.md)
- [Zero-Log Deploy Templates](docs/deploy/) (`nginx-prover-coord.conf`, `Caddyfile.coord`, `prover-coord.service`, `prover-coord.yaml.example`)
- [Desktop Engine Upgrades & Automation](docs/engine-upgrades.md)
- [Agents & Permissions](docs/agents.md)

## License

Apache License 2.0 — see [LICENSE](LICENSE).
