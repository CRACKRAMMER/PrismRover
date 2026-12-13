# PrismRover (`prover`)

Five-platform (Windows / macOS / Linux / Web PWA / Android) remote development and multi-Coding Agent orchestration workbench.

## Architecture Overview

- **`packages/protocol`**: WebSocket JSON-RPC 2.0 single source of truth (`schema.ts`).
- **`apps/daemon`**: Pure-Go (`CGO_ENABLED=0`) host daemon (`proverd`) and CLI (`prover`) with SQLite event sourcing, 2 MiB ring-buffer PTY persistence, Tailscale `tsnet` auto-TLS, SSH Worktree bootstrap, Git Worktrees, and ACP/CLI Agent control plane.
- **`apps/web`**: React 19 + TypeScript + Tailwind + Zustand + xterm.js five-platform workbench (embedded into `proverd` via `embed.FS`).
- **`apps/native`**: Tauri v2 desktop & Android wrapper reusing `apps/web`.

## Quick Start (Milestone 1)

```bash
# Run Go tests
make test

# Build prover & proverd (CGO_ENABLED=0)
make build

# Start local daemon with terminal QR code
./bin/prover up

# Start with built-in Tailscale tsnet auto-TLS
./bin/prover up --tsnet --hostname my-workstation

# Inspect running node status
./bin/prover status
```

See [docs/architecture.md](docs/architecture.md) for the complete architecture and protocol specification.
