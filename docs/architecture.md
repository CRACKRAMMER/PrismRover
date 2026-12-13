# PrismRover Architecture & Protocol Guide

## 1. Repository Layout

```text
prover/
├── packages/
│   └── protocol/              # WebSocket JSON-RPC 2.0 contract & TypeScript schema
├── apps/
│   ├── daemon/                # Go 1.23+ core engine (CGO_ENABLED=0)
│   │   ├── cmd/prover/        # Human & Agent shared CLI
│   │   ├── cmd/proverd/       # Host daemon with embed.FS Web/PWA bundle
│   │   └── internal/
│   │       ├── protocol/      # Go JSON-RPC 2.0 mirror of packages/protocol/schema.ts
│   │       ├── config/        # ~/.config/prism-rover & project prover.yaml loader
│   │       ├── store/         # Pure-Go SQLite (modernc.org/sqlite) event store
│   │       ├── pty/           # Cross-platform PTY (Unix PTY + Windows ConPTY) + 2 MiB RingBuffer
│   │       ├── transport/     # WebSocket JSON-RPC 2.0 server, EventBus, Tailscale tsnet TLS
│   │       ├── webui/         # embed.FS SPA static asset server
│   │       ├── daemon/        # Shared daemon lifecycle orchestrator
│   │       ├── qr/            # Compact UTF-8 terminal QR code renderer
│   │       ├── ssh/           # [Milestone 2] ~/.ssh/config, known_hosts, multiplex, bootstrap, port forward
│   │       ├── git/           # [Milestone 2] Worktree, sharedDirectories, diff, commit, hidden checkpoints
│   │       └── agent/         # [Milestone 2] ACP (JSON-RPC/stdio) & CLI providers, permission gate
│   ├── web/                   # [Milestone 3] React 19 + Vite + Tailwind + Zustand + xterm.js
│   └── native/                # [Milestone 4] Tauri v2 (Win/macOS/Linux/Android)
└── docs/
```

## 2. Transport & Event Sourcing Flow

```mermaid
flowchart LR
    Client["Web PWA / Desktop / Android / CLI"] -->|WSS JSON-RPC 2.0 + lastEventId| WS["transport.Server (/ws)"]
    TS["Tailscale tsnet (:443 TLS)"] --> WS
    Local["Local TCP (127.0.0.1:7420)"] --> WS
    WS --> Router["JSON-RPC 2.0 Router"]
    WS --> Bus["EventBus (Durable + Live Stream)"]
    Router --> Store["SQLite Store (modernc.org/sqlite)"]
    Router --> PTY["Cross-Platform PTY Manager (2 MiB RingBuffer)"]
    Bus --> Store
    PTY -->|pty.output / pty.exit| Bus
    WS --> WebUI["embed.FS Static PWA"]
```

## 3. Protocol Replay (`lastEventId`)

1. Every durable state mutation or domain event (`thread.event`, `permission.requested`, `permission.resolved`, `node.alert`, `pty.exit`) is persisted into the SQLite `events` table with an auto-incrementing `event_id`.
2. On initial connection or reconnect, clients invoke `sync.hello` with `{ lastEventId }` (or connect to `/ws?lastEventId=<n>`).
3. The server returns all missed events ordered by `event_id` plus `latestEventId`, allowing lossless resume on mobile networks and laptop lid-close cycles.
4. High-bandwidth PTY output streams use a 2 MiB in-memory ring buffer per session (`pty.attach` replays the snapshot with byte offset `seq`) so terminals stay attached and responsive without bloating SQLite.
