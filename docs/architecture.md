# PrismRover (`prover`) — System Architecture (Rust v2)

PrismRover is an Apache-2.0 four-platform native remote development and multi-Coding Agent orchestration workbench (**Windows / macOS / Linux / Android**) written in **pure Rust (zero CGO)** + **React 19 / TypeScript** + **Tauri v2**, with strict **Control-Plane / Data-Plane Separation** and **Zero-Relay Fail-Closed Networking**.

---

## 1. High-Level Topology

```
┌─────────────────────────────────────────────────────────────────────────┐
│             Tauri v2 Four-Platform Native App (apps/native)             │
│  React 19 Workbench (apps/web) + Rust TLS Pinning / DeviceVault / SSH  │
└───────────────────┬────────────────────────────────────┬────────────────┘
                    │ Control Plane ONLY                 │ 100% Data Plane (0 Relay)
                    │ (Citadel Auth, Pubkeys,            │ Tier 1: Direct LAN / Tailscale /
                    │  UDP STUN, Trickle ICE,            │         ZeroTier TLS-Pinned WSS
                    │  Zero-Content Blind Push)          │ Tier 2: WebRTC DataChannel P2P
                    ▼                                    │         (16 KiB chunking, No-TURN)
┌──────────────────────────────────────┐                 │
│   prover-coord (Zero-Log Rust VPS)   │                 ▼
│  - TCP 443 behind Nginx/Caddy (off)  │   ┌──────────────────────────────────────────┐
│  - UDP 3478 direct STUN (No-TURN)    │◄──┤       proverd Host Daemon (Rust)         │
│  - SQLite: devices + pairing_tokens  │   │  - Bundled SQLite WAL + FTS5 (v13)       │
│  - Unix Socket CLI + SIGHUP reload   │   │  - Persistent PTY (Unix + ConPTY, 8 MiB) │
│  - Zero Business Data / Zero Logs    │   │  - Git Worktrees, Checkpoints, Tour      │
└──────────────────────────────────────┘   │  - Multi-Agent, MCP Pool/Apps, Workflows │
                                           │  - DeviceVault AES-256-GCM + Watchdog    │
                                           │  - rover-engine (3-OS Browser/Computer)  │
                                           └──────────────────────────────────────────┘
```

---

## 2. Monorepo Structure (15 Rust Workspace Members + Web + Tauri v2)

- `packages/protocol/schema.ts` — Single Source of Truth for the JSON-RPC 2.0 protocol contract (199 RPCs) shared across TypeScript and Rust (`crates/rover-protocol`).
- `crates/` — Reusable pure-Rust libraries:
  - `rover-protocol` — Wire structs, JSON-RPC 2.0 envelopes, and method/event constants.
  - `rover-crypto` — Ed25519 signing, ECDSA P-256 certificate pinning, atomic private file replacement, and `DeviceVault` v2 AES-256-GCM envelope encryption (macOS Keychain / Windows DPAPI / Linux Secret Service / Android Keystore).
  - `rover-store` — Bundled SQLite WAL event sourcing (migrations v1–v13, seamlessly upgrading legacy Go v1–v8 DBs in place), AI Vault FTS5 index, review tour progress, durable workflow step journals, passive cooldowns, and MCP App reverse contexts.
  - `rover-platform` — Product profiles, cross-platform login-shell PATH hydration (`cli_env.rs`), and Platform 1.4 extension host.
  - `rover-pty` — Cross-platform Unix PTY + Windows ConPTY (`portable-pty`) with 8 MiB ring buffer replay and single-owner write control.
  - `rover-git` — Parallel Git worktrees, `prover.yaml` `sharedDirectories` (Symlink / Windows Junction) + SHA-256 setup trust, hidden per-turn checkpoints, hunk diff/stage/commit, Worktree space analysis & Fail-Closed safety holds (including squash-merge detection), `.lfsconfig`-safe peer handoff git bundles, and AI Guided Code Review Tour.
  - `rover-ssh` — `~/.ssh/config`, `known_hosts`, `russh`/`russh-sftp` bridging, authenticated port forwarding proxy (`/preview/<pf_id>` with HMAC-SHA256 `?pt=` ticket), and Auto-Bootstrap.
  - `rover-net` — Non-intrusive LAN / Tailscale / ZeroTier / IPv6 discovery, Axum pinned-TLS WSS & JSON-RPC server, Fail-Closed No-TURN WebRTC P2P engine (`webrtc-rs` with 16 KiB bidirectional chunking & immediate revoke disconnect), paired-device ACL (`access.rs` with anti-drift test), real 3s OS telemetry, resource attribution, and OS-thread Tokio hang watchdog.
  - `rover-agent` — Multi-agent manager (Claude Code, Codex, ACP, built-in `api` sandbox loop), `DeviceVault`-backed `ProfileStore`, Shared MCP Process Pool (`sha256` dedup + env stripping + 10s circuit breaker), Interactive MCP Apps bridge (16 KiB reverse context), Cross-Host Peer Thread Handoff Single-Live Lock, default-OFF passive rate-limit guard, AI Vault FTS5 indexer, and zero-CGO hybrid Whisper speech service.
  - `rover-orchestrator` — Desk/Cron scheduler, Multi-Agent Racing, Session DAG, Needs-You aggregator, external connectors, and Durable Resumable Workflows engine (`DurableDeferred` human signals up to 7 days).
  - `rover-coord-core` — Zero-log coordination store, Citadel Native + generic OIDC/JWKS (`iss`/`exp`/`aud` enforced), direct RFC 5389 UDP STUN (No-TURN), trusted-proxy IP gating, atomic SIGHUP hot-reload, Unix admin socket, and zero-content blind push.
- `apps/`:
  - `apps/proverd` — Host daemon binary (`proverd`) registering all 199 JSON-RPC methods.
  - `apps/prover` — Human & Agent CLI (`login`, `up`, `status`, `pty`, `worktree`, `ssh`, `forward`, `mcp`, `version`).
  - `apps/prover-coord` — Minimal zero-log VPS coordination binary.
  - `apps/engine` — Independent dual-generation `rover-engine` (CDP v2.5 Browser Use with DNS/redirect SSRF guards + Screencast + tabs; 3-OS Computer Use via Linux Xauthority/AT-SPI, macOS `AXUIElement`, Windows `UIA`).
  - `apps/web` — React 19 + TypeScript + Tailwind + Zustand + `@xterm/xterm` workbench UI.
  - `apps/native` — Tauri v2 four-platform native shell (Windows / macOS / Linux / Android with AndroidKeyStore JNI KEK, UnifiedPush blind wakeup, `POST_NOTIFICATIONS` runtime prompt, and optional foreground keep-alive).

---

## 3. Security Red Lines

1. **Zero Business Data on Public Servers**: `prover-coord` stores only `devices` and 5-minute single-use `pairing_tokens` hashes. No repository names, paths, commands, prompts, diffs, or access logs ever touch `prover-coord`.
2. **Strict Fail-Closed No-TURN**: Both `prover-coord` (STUN server) and `proverd` (`crates/rover-net/src/p2p.rs`) reject TURN relay traffic/configs and enforce paired-device authorization + full DTLS SHA-256 fingerprint pinning.
3. **Encrypted Host-Local Secrets**: Host API Profile keys and device credentials are encrypted at rest inside `DeviceVault` (AES-256-GCM + OS KeyStore) and masked in all RPC responses.
4. **Zero Private OAuth Polling**: Rate-limit monitoring is default-OFF and 100% passive (normal 429 stream errors & HTTP headers only), never probing undocumented vendor OAuth usage endpoints.
5. **End-to-End Cryptographic Pinning & Sandboxing**: Direct WSS and WebRTC DTLS enforce pinned ECDSA P-256 SHA-256 fingerprints; MCP Apps execute inside `<iframe sandbox="allow-scripts">` with strict `connect-src 'none'` CSP; `prover.yaml` setup hooks require per-SHA-256 user trust; Peer Handoff rejects `.lfsconfig` and path traversal.
