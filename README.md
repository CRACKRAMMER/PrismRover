# PrismRover (`prover`)

PrismRover is a local-first development workbench for **Windows, macOS, Linux and Android**. A React interface in Tauri v2 connects to a Rust host daemon (`proverd`). Open a project, edit files, review Git changes or use the terminal without an account, AI provider or coordination service. Configure an existing coding agent or a model endpoint to add AI assistance.

Open **Overview** in a conversation for files, changes, the browser and terminals. **Settings → Total usage** shows recorded usage and estimated costs. **Orchestration** brings together workflow steps, multi-agent Swarm teams, triggers, roles and run history. See the [workbench walkthrough](docs/ui-redesign/acceptance.md) for screenshots and verified scenarios.

## Core Capabilities (Rust v2)

- **Remote access** uses direct connections with certificate pinning or a pinned WebRTC data channel. The optional coordinator (`prover-coord`) handles device discovery, pairing, signaling and blind wakeups. Project data stays on the direct link. There is no TURN fallback.
- **Independent sessions** keep separate histories. Groups organize sessions across projects and hosts. Sharing context requires an explicit reference. The activity view keeps tools, delegated work, approvals and review links in the conversation.
- **Host permissions** distinguish read-only and control devices. A control device can monitor and pause recurring automation or stop a running workflow. Only the host can set up or change long-lived automation and trust project initialization scripts.
- **OS KeyStore Envelope Encryption (`DeviceVault`)**: Local device secrets and host API Profile keys are AES-256-GCM encrypted at rest via macOS Keychain, Windows DPAPI, Linux Secret Service, or Android Keystore (with transparent legacy plaintext migration).
- **Git Worktrees, Safety-Hold Space Cleanup & Guided Code Review**: Parallel isolated worktrees with `prover.yaml` `sharedDirectories` (Symlink / Windows Junction), SHA-256 setup-command trust prompts, hidden per-turn Git checkpoints (`refs/prover/checkpoints/*`), Fail-Closed Worktree disk cleanup (skipping shared symlinks, recognizing squash-merges), and narrative-ordered **AI Guided Code Review Tours** (`Tour` mode with per-stop read tracking and Agent follow-up).
- **Multi-Agent Control Plane & Ecosystem Features**:
  - Supports Claude Code, Codex CLI, OpenCode, Pi, generic ACP, and built-in sandboxed `api` profiles (with dynamic model discovery & `api/<profile>/<model>` picker).
  - **Shared MCP Process Pool**: Reuses compatible MCP stdio servers only when the registered server, scope, command, arguments, working directory and environment match with AppImage/session env stripping and a 10s failed-start circuit breaker.
  - **Interactive MCP Apps**: Sandboxed `<iframe sandbox="allow-scripts">` tool canvases with strict CSP and 16 KiB reverse model context (`mcp_app_<itemId>`).
  - **Cross-host handoff** can transfer a conversation. Git changes require a separate worktree for review. An imported conversation does not carry credentials, approval grants or live processes.
  - **AI Vault FTS5 Search**: Incremental SQLite FTS5 full-text search across PrismRover threads, memories, and external Claude Code / Codex JSONL logs from the workbench.
  - **Durable Resumable Workflows**: Multi-step SQLite-checkpointed pipelines (`worktree_create`, `agent_prompt`, `shell_verify`, `human_signal` up to 7 days, `git_commit`) that resume cleanly across restarts.
  - **Safe Passive Rate-Limit Guard (Default OFF)**: Zero background OAuth polling; passively tracks 429 errors & HTTP response headers, offers one-click manual switching for CLI instances, and optional opt-in failover for compliant API Profiles.
  - **Hybrid Speech Dictation**: Zero-CGO Web Speech live dictation + Whisper `/audio/transcriptions` API fallback with CN/EN filler cleanup and technical glossary normalization.
  - **Resource Attribution & Hang Watchdog**: Per-`(component, operation)` latency/byte attribution, dismissible host pressure alerts, and an OS-thread Tokio runtime stall watchdog with 128-entry ring breadcrumbs.
- **3-OS Browser Use & Computer Use**: CDP v2.5 Browser Use (DNS-level SSRF + redirect guards, multi-tab, live Screencast stream) and native Computer Use (Linux `0600` Xauthority + AT-SPI, macOS `AXUIElement` + `screencapture -l`, Windows `UIA` + `PrintWindow`), with password-manager blocklists and high-risk shortcut guards.
- **Android Companion**: Touch-first approval flow, terminal virtual key bar, UnifiedPush (ntfy-compatible) zero-content offline blind wakeup with Android 13+ `POST_NOTIFICATIONS` runtime prompt, and optional foreground keep-alive service.

## Platform 1.5 SDK

- Start with the [offline plugin SDK](packages/extension-api/README.md) to build a signed declarative plugin. A publisher signature identifies the package. Installation and activation are separate decisions.
- Trusted modules built into a product use the [extension API](docs/extension-api.md), [development guide](docs/extension-development.md), [service lifecycle](docs/service-manager.md) and [permission model](docs/permission-model.md). The [BI Harness release checklist](docs/prismrover-implementation/review/bi-release.md) lists the required official binaries and trust records.
- For a separate desktop product, see [product configuration](docs/product-profile.md) and [SDK versioning](docs/platform-versioning.md).

## Development & Verification

Run from the repository root with the [build prerequisites](docs/build-guide.md):

```bash
npm run design:check
npm ci
npm ci --prefix apps/native
node scripts/check-versions.mjs
node --test scripts/package-digests.test.mjs
npm run protocol:check
npm run invariants:check
python3 scripts/smoke-platform.py
npm --prefix apps/web run typecheck
npm --prefix apps/web run test
make build-web
make test
make lint
make build
PROVERD="$PWD/target/release/proverd" npm run test:e2e
(cd apps/native/src-tauri && cargo test --locked)
node scripts/smoke-engine.mjs target/release
npm --prefix apps/native run build
```

The default desktop bundle includes `prover`, `proverd` and `rover-engine`. Deploy `prover-coord` separately if needed. For local Tauri development, build `bin/proverd` with `make build` before running `npm --prefix apps/native run dev`.

## Documentation

- [System Architecture](docs/architecture.md)
- [Specification (Single Source of Truth)](SPEC.md)
- [Citadel & Generic OIDC Integration Guide](docs/citadel-integration.md)
- [Multi-Platform Build & VPS Deployment Guide](docs/build-guide.md)
- [Zero-Log Deploy Templates](docs/deploy/) (`nginx-prover-coord.conf`, `Caddyfile.coord`, `prover-coord.service`, `prover-coord.yaml.example`)
- [Desktop Engine Upgrades & Automation](docs/engine-upgrades.md)
- [Models, agents and composer shortcuts](docs/agents.md)
- [Tool catalog and read-only matrix](docs/agent-tools.md) · [Permission boundaries](docs/permission-model.md)
- [Implementation review and acceptance evidence](docs/prismrover-implementation/review/README.md)

## License

Apache License 2.0 — see [LICENSE](LICENSE).
