# PrismRover (`prover`) — System Architecture

PrismRover is an Apache-2.0 four-platform native remote development and multi-Coding Agent orchestration workbench (**Windows / macOS / Linux / Android**) with strict **Control-Plane / Data-Plane Separation** and **Zero-Relay Fail-Closed Networking**.

---

## 1. High-Level Topology

```
┌─────────────────────────────────────────────────────────────────────────┐
│             Tauri v2 Four-Platform Native App (apps/native)             │
│  React 19 Workbench (apps/web) + Rust TLS Pinning / Vault / STUN / SSH │
└───────────────────┬────────────────────────────────────┬────────────────┘
                    │ Control Plane ONLY                 │ 100% Data Plane (0 Relay)
                    │ (Citadel Auth, Pubkeys,            │ Tier 1: Direct LAN / Tailscale /
                    │  UDP STUN, Trickle ICE,            │         ZeroTier TLS-Pinned WSS
                    │  Zero-Content Blind Push)          │ Tier 2: WebRTC DataChannel P2P
                    ▼                                    │         (dc_control, dc_pty_*,
┌──────────────────────────────────────┐                 │          dc_port_*, No-TURN)
│   prover-coord (Zero-Log VPS Node)   │                 ▼
│  - TCP 443 behind Nginx/Caddy (off)  │   ┌──────────────────────────────────────────┐
│  - UDP 3478 direct STUN (No-TURN)    │◄──┤        proverd Host Daemon (Go)          │
│  - SQLite: devices + pairing_tokens  │   │  - SQLite Event Sourcing (modernc)       │
│  - Unix Socket CLI (/run/...)        │   │  - Persistent PTY (Unix + ConPTY, 8 MiB) │
│  - Zero Business Data / Zero Logs    │   │  - Git Worktrees + Hidden Checkpoints    │
└──────────────────────────────────────┘   │  - Agent Control Plane (Claude/Codex/API)│
                                           │  - Lightweight SSH + Auto-Bootstrap      │
                                           └──────────────────────────────────────────┘
```

---

## 2. Monorepo Structure

- `packages/protocol/schema.ts` — Single Source of Truth for the JSON-RPC 2.0 protocol contract shared across Go, TypeScript, and Rust.
- `apps/daemon/` — Zero-CGO Go 1.23+ core:
  - `cmd/prover` — Human & Agent CLI (`login`, `up`, `status`, `pty`, `worktree`, `ssh`, `forward`, `version`).
  - `cmd/proverd` — Host daemon.
  - `cmd/prover-coord` — Minimal zero-log coordination node (`serve`, `status`, `device list|revoke`, `token create`, `reload`).
  - `internal/auth` — Pluggable Citadel Native (OAuth2 PKCE, `/internal/v1/auth/introspect`, ForwardAuth v2 HMAC-SHA256, `/internal/v1/apps/register`) + generic OIDC/JWKS.
  - `internal/coord` — Minimal SQLite (`devices` + `pairing_tokens`), Ed25519 request signing, direct RFC 5389 UDP STUN (No-TURN), in-memory `/ws/signal`, zero-content blind push, dual-authenticated `/api/v1/admin/*`, and local Unix Socket CLI.
  - `internal/netroute` — Non-intrusive LAN / Tailscale (`100.64.0.0/10`, MagicDNS) / ZeroTier (`zt*`) / IPv6 discovery without interfering with host `tailscaled` or `zerotier-one`.
  - `internal/p2p` — Persistent Ed25519 + rotatable ECDSA P-256 certificate pinning, `pion/webrtc/v4` pure-P2P engine (strict No-TURN Fail-Closed), SCTP channel multiplexing (`dc_control`, `dc_pty_*`, `dc_port_*`), and `prover-coord` signaling connector.
  - `internal/pty` — Cross-platform Unix PTY + Windows ConPTY (`go-pty`) with 8 MiB ring buffer replay and custom SSH PTY bridging.
  - `internal/git` — Parallel Git worktrees, `prover.yaml` `sharedDirectories` (Symlink / Windows Junction) excluded from hidden checkpoints (`refs/prover/checkpoints/<thread>/<turn>`), file watcher, diff/stage/unstage/commit/push.
  - `internal/ssh` — `~/.ssh/config`, `known_hosts`, `ProxyJump`, multiplexing, raw SSH PTY, port forwarding, and Auto-Bootstrap.
  - `internal/agent` — Claude Code, Codex CLI, generic ACP (stdio JSON-RPC + MCP), built-in 5-tool sandboxed `api` Go agent loop (`read_file`, `edit_file`, `list_dir`, `grep_search`, `run_shell`), host-local `0600` named API Profiles, 3-tier permission gate, 429 quota detection, and portable handoff.
- `apps/web/` — React 19 + TypeScript + Tailwind + Zustand + `@xterm/xterm` workbench UI rendered inside Tauri v2 (with `MockRoverTransport` for rapid dev preview and `LiveRoverTransport` calling Rust native IPC).
- `apps/native/` — Tauri v2 four-platform shell (Windows / macOS / Linux / Android) with Rust `rustls` custom SHA-256 certificate pinning verifier, persistent Ed25519/ECDSA vault, RFC 5389 UDP STUN diagnostics, desktop tray + global shortcut (`Ctrl+Shift+P`), and native approval notifications.

---

## 3. Security Red Lines

1. **Zero Business Data on Public Servers**: `prover-coord` stores only `devices` and 5-minute single-use `pairing_tokens` hashes. No repository names, paths, commands, prompts, diffs, or access logs ever touch `prover-coord`.
2. **Strict Fail-Closed No-TURN**: Both `prover-coord` (STUN server) and `proverd` (`internal/p2p`) reject TURN relay traffic/configs. When direct or P2P fails, PrismRover surfaces actionable network diagnostics instead of silently relaying private code.
3. **Host-Local Secrets Only**: LLM API keys live exclusively on the host in `0600` `api_profiles.json` and are always masked when returned to clients.
4. **End-to-End Cryptographic Pinning**: Both direct LAN/Tailscale/ZeroTier WSS and cross-Internet WebRTC DTLS enforce pinned ECDSA P-256 SHA-256 certificate fingerprints backed by Ed25519 device identities.
