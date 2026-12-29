# PrismRover (`prover`) — System Architecture (Rust v2)

PrismRover is a local-first workbench for Windows, macOS, Linux and Android. A desktop can run the host daemon or connect as a companion. Android connects to an existing host. The host owns its repositories, session history, processes, authorizations and model configuration. Editors, Git and terminals work without a model or account.

The workbench can run local coding assistants and can call a user-configured endpoint, including a private model gateway. An optional coordinator helps devices find each other. Model requests travel from the host to the configured provider and never use the coordinator as a proxy.

---

## 1. High-Level Topology

```
┌─────────────────────────────────────────────────────────────────────────┐
│             Tauri v2 Four-Platform Native App (apps/native)             │
│  React 19 Workbench (apps/web) + Rust TLS Pinning / DeviceVault / SSH  │
└───────────────────┬────────────────────────────────────┬────────────────┘
                    │ Control Plane ONLY                 │ Direct data connection
                    │ (Citadel Auth, Pubkeys,            │ Tier 1: Direct LAN / Tailscale /
                    │  UDP STUN, Trickle ICE,            │         ZeroTier TLS-Pinned WSS
                    │  Zero-Content Blind Push)          │ Tier 2: WebRTC DataChannel P2P
                    ▼                                    │         (16,000-byte chunks, no TURN)
┌──────────────────────────────────────┐                 │
│   prover-coord (Zero-Log Rust VPS)   │                 ▼
│  - TCP 443 behind Nginx/Caddy (off)  │   ┌──────────────────────────────────────────┐
│  - UDP 3478 direct STUN (No-TURN)    │◄──┤       proverd Host Daemon (Rust)         │
│  - SQLite: devices + pairing_tokens  │   │  - Bundled SQLite WAL + FTS5 (v31)       │
│  - Unix Socket CLI + SIGHUP reload   │   │  - Persistent PTY (Unix + ConPTY, 8 MiB) │
│  - Zero Business Data / Zero Logs    │   │  - Git Worktrees, Checkpoints, Tour      │
└──────────────────────────────────────┘   │  - Multi-Agent, MCP Pool/Apps, Workflows │
                                           │  - DeviceVault AES-256-GCM + Watchdog    │
                                           │  - rover-engine (3-OS Browser/Computer)  │
                                           └──────────────────────────────────────────┘
```

---

## 2. Monorepo Structure (15 Rust Workspace Members + Web + Tauri v2)

- `packages/protocol/schema.ts` — Single Source of Truth for the JSON-RPC 2.0 protocol contract (273 RPCs and 42 push event types at this revision) shared across TypeScript and Rust (`crates/rover-protocol`).
- `crates/` — Reusable pure-Rust libraries:
  - `rover-protocol` — Wire structs, JSON-RPC 2.0 envelopes, and method/event constants.
  - `rover-crypto` — Ed25519 signing, ECDSA P-256 certificate pinning, atomic private file replacement, and `DeviceVault` v2 AES-256-GCM envelope encryption (macOS Keychain / Windows DPAPI / Linux Secret Service / Android Keystore).
  - `rover-store` — Bundled SQLite WAL event sourcing (migrations through v31, version checks and recovery on incompatible stores), AI Vault FTS5 index, review tour progress, durable workflow step journals, passive cooldowns, and MCP App reverse contexts.
  - `rover-platform` — Product profiles, cross-platform login-shell PATH hydration (`cli_env.rs`), and Platform 1.5 extension host.
  - `rover-pty` — Cross-platform Unix PTY + Windows ConPTY (`portable-pty`) with 8 MiB ring buffer replay and single-owner write control.
  - `rover-git` — Parallel Git worktrees, `prover.yaml` `sharedDirectories` (Symlink / Windows Junction) + SHA-256 setup trust, hidden per-turn checkpoints, hunk diff/stage/commit, Worktree space analysis & Fail-Closed safety holds (including squash-merge detection), `.lfsconfig`-safe peer handoff git bundles, and AI Guided Code Review Tour.
  - `rover-ssh` — `~/.ssh/config`, `known_hosts`, `russh`/`russh-sftp` bridging, authenticated port forwarding proxy (`/preview/<pf_id>` with HMAC-SHA256 `?pt=` ticket), and Auto-Bootstrap.
  - `rover-net` — Non-intrusive LAN / Tailscale / ZeroTier / IPv6 discovery, Axum pinned-TLS WSS & JSON-RPC server, Fail-Closed No-TURN WebRTC P2P engine (`webrtc-rs` with 16,000-byte control chunks & immediate revoke disconnect), paired-device ACL (`access.rs` with anti-drift test), real 3s OS telemetry, resource attribution, and OS-thread Tokio hang watchdog.
  - `rover-agent` — Multi-agent manager (Claude Code, Codex, ACP, built-in `api` sandbox loop), `DeviceVault`-backed `ProfileStore`, Shared MCP Process Pool (`sha256` dedup + env stripping + 10s circuit breaker), Interactive MCP Apps bridge (16 KiB reverse context), cross-host conversation transfer, default-OFF passive rate-limit guard, AI Vault FTS5 indexer, and zero-CGO hybrid Whisper speech service.
  - `rover-orchestrator` — Desk/Cron scheduler, Multi-Agent Racing, Session DAG, Needs-You aggregator, external connectors, and Durable Resumable Workflows engine (`DurableDeferred` human signals up to 7 days).
  - `rover-coord-core` — Zero-log coordination store, Citadel Native + generic OIDC/JWKS (`iss`/`exp`/`aud` enforced), direct RFC 5389 UDP STUN (No-TURN), trusted-proxy IP gating, atomic SIGHUP hot-reload, Unix admin socket, and zero-content blind push.
- `apps/`:
  - `apps/proverd` — Host daemon binary (`proverd`) registering the application RPCs on the shared transport. Run `npm run invariants:check` to verify method and event coverage.
  - `apps/prover` — Human & Agent CLI (`login`, `up`, `status`, `pty`, `worktree`, `ssh`, `forward`, `mcp`, `version`).
  - `apps/prover-coord` — Minimal zero-log VPS coordination binary.
  - `apps/engine` — Independent dual-generation `rover-engine` (CDP v2.5 Browser Use with DNS/redirect SSRF guards + Screencast + tabs; 3-OS Computer Use via Linux Xauthority/AT-SPI, macOS `AXUIElement`, Windows `UIA`).
  - `apps/web` — React 19 + TypeScript + Tailwind + Zustand + `@xterm/xterm` workbench UI.
  - `apps/native` — Tauri v2 four-platform native shell (Windows / macOS / Linux / Android with AndroidKeyStore JNI KEK, UnifiedPush blind wakeup, `POST_NOTIFICATIONS` runtime prompt, and optional foreground keep-alive).

---

## 3. State and authority

| Responsibility | Ownership and recovery |
| --- | --- |
| Workbench | A group is a navigation aid across projects and hosts. Independent conversations have their own context. A delegated worker reports to its originating conversation, with a read-only detail tab. Selecting a tab or moving a group grants no access. |
| Commands | Operations that support durable receipts bind the command ID to its normalized input and caller. Reconnect checks the receipt or resulting state. When an outcome is unknown, inspect before retrying. |
| Events | The host persists durable events ordered by cursor. Per-connection visibility applies to both live delivery and replay. Ephemeral updates such as terminal output use dedicated recovery paths. A disconnected client cannot assume that an unanswered prompt is still valid. |
| Files | Explicit snapshots and worktrees isolate edits. The original checkout is the default review target. Apply reviewed changes only after checking the base and current file versions. Imported conversations have no live tools, grants or credentials. |
| Automation | The host owns scripts, schedules, triggers, workflows and publication. Controllers may view, pause or stop allowed work. Human decisions and external side effects have separate recovery rules. |
| Extensions | Declarative signed packages contribute data through the [SDK](../packages/extension-api/README.md). Product services are separately reviewed and pinned at build time. The [BI integration](bi-harness-integration.md) requires trusted service artifacts for real use. |

## 4. Connection and execution boundaries

- The coordinator exchanges device and pairing information, authentication, STUN, connection signaling and blind wakeups. Keep paths, code, prompts, history, diff contents, terminal streams, approvals and SSH traffic on direct connections. No TURN fallback.
- The native client owns pinned TLS and P2P. [Connection authorization](../crates/rover-net/src/access.rs) classifies 76 read methods, 100 control methods and 97 host-only methods. Resource checks can narrow access further. A device role change takes effect on existing sessions.
- A control device can act on ordinary one-time approvals. The host must grant persistent permissions or trust an initialization script. A question answer does not grant permission. The [permission guide](permission-model.md) describes decision visibility and [tool catalog](agent-tools.md) distinguishes read-only tools from host approvals.
- Keep credentials in the host vault or restricted local files. Never forward a CLI login token to a separate gateway. Use reported quota windows and ordinary responses for passive rate-limit accounting. Check provider support before interpreting a missing report.
- MCP Apps run in sandboxed iframes. Check a setup command against its trusted digest before execution and re-check the target workspace before a destructive checkout operation.
