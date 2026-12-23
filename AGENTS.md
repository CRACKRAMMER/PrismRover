# PrismRover (`prover`) — Engineering & Agent Guardrails

This file is the canonical operational contract for human engineers and Coding Agents working in this repository. Keep changes minimal, verifiable, and aligned with PrismRover's lean **Rust daemon + Tauri v2 four-platform native** architecture.

---

## 1. Repository Topology & Single Source of Truth

- `packages/protocol/schema.ts` — Canonical TypeScript JSON-RPC 2.0 wire schema (`RpcMethodMap`, `PushEventMap`, `RpcMethods`, `PushEvents`).
- `crates/rover-protocol/src/methods.rs` — Canonical Rust `METHOD_*` and `EVENT_*` constants mirroring `packages/protocol/schema.ts`.
- `crates/rover-net/src/access.rs` — Exhaustive 3-way connection authorization matrix (`is_paired_read_method`, `is_paired_control_method`, `is_local_owner_only_method`).
- `apps/proverd/` — Rust host daemon (`proverd`). Registers RPCs in `rpc.rs` and `ecosystem_rpc.rs`.
- `apps/prover/` — Shared human & agent CLI (`prover`).
- `apps/prover-coord/` & `crates/rover-coord-core/` — Zero-business-data public coordinator (Citadel auth, device pubkey directory, built-in STUN, Trickle ICE WSS signaling, blind wakeup push).
- `apps/engine/` — Headless browser/computer automation sidecar (`rover-engine`).
- `apps/web/` — React 19 + TypeScript + Tailwind UI layer embedded inside Tauri v2 (NOT a public Web/PWA).
- `apps/native/` — Tauri v2 four-platform native shell (Windows / macOS / Linux / Android) owning pinned TLS, P2P, and OS keystore secrets.
- `crates/rover-store/` — SQLite (WAL) monotonic event-sourcing store & FTS5 AI Vault.
- `crates/rover-git/` — Git worktree engine, `prover.yaml` shared dirs, hunk diff, hidden checkpoints, fail-closed cleanup, checkout concurrency guard.
- `crates/rover-agent/` — Multi-agent control plane (Codex, Claude Code, ACP, built-in API profiles), 3-tier policy rules, passive 429 guard, sandbox tools.

---

## 2. Five CI-Enforced Architectural Invariants (`npm run invariants:check`)

Every push and PR runs `scripts/check-invariants.mjs` (plus negative self-tests `scripts/check-invariants.test.mjs`) as a **hard CI failure**. Never bypass or silence these rules:

1. **Bidirectional Rust ↔ TS Protocol Parity**:
   - Adding/renaming any RPC method in `apps/proverd/src/` or `crates/rover-net/src/` requires updating **all three** in the same change: `crates/rover-protocol/src/methods.rs`, `packages/protocol/schema.ts` (`RpcMethodMap` + `RpcMethods`), and `crates/rover-net/src/access.rs`.
   - Adding/renaming any server push event requires updating both `crates/rover-protocol/src/methods.rs` (`EVENT_*`) and `packages/protocol/schema.ts` (`PushEventMap` + `PushEvents`).
2. **Zero Raw String Event Names**:
   - Production Rust code calling `publish_durable`, `publish_with_thread`, `publish_ephemeral`, or `conn.notify` MUST pass a `rover_protocol::EVENT_*` constant (never a freeform string literal). Only MCP JSON-RPC `notifications/*` are exempt.
3. **Exhaustive Fail-Closed `access.rs` Matrix**:
   - Every registered daemon RPC MUST belong to **exactly one** of `{is_paired_read_method, is_paired_control_method, is_local_owner_only_method}` and stay mirrored in `paired_allowlisted_methods()` / `local_owner_only_methods()`.
   - Never expose host secrets, profile mutations, pairing/device management, SSH administration, daemon lifecycle, or local MCP callbacks to paired companion devices.
4. **Destructive Checkout Concurrency Lock**:
   - Every destructive worktree/git/checkpoint RPC (`worktree.remove`, `worktree.cleanupExecute`, `git.discard`, `git.discardHunk`, `checkpoint.rollback`, and any future `*.discard*`/`*.rollback*`/`*.reset*`/`worktree.remove*`/`worktree.cleanup*`) MUST call `assert_checkout_idle_for_worktree(...)` fail-closed before mutating disk state.
   - Never use `if let Some(...)` around a lookup that silently skips the guard when empty.
5. **Zero Bare `.unwrap()` in Production Rust Code**:
   - Non-test files under `crates/*/src/` and `apps/proverd/src/` must contain **0** bare `.unwrap()` calls.
   - Use `?`, `if let`, `.ok_or_else(...)`, or `.unwrap_or_else(...)` for runtime paths, and `.expect("static regex")` for compile-time `LazyLock<Regex>` constants. Place unit tests inside `#[cfg(test)] mod tests` or `*_tests.rs`.

---

## 3. Security & Network Red Lines

- **Control Plane / Data Plane Split**: Zero repository names, file paths, code, diffs, PTY streams, SSH traffic, or approval payloads may ever traverse `prover-coord`.
- **Fail-Closed No-TURN**: WebRTC data channels enforce pinned ECDSA P-256 DTLS fingerprints and strictly forbid TURN media relays.
- **Host-Local Secrets Only**: API keys and Ed25519 private keys stay in OS secure storage / `0600` local files. Never log, print, or commit tokens or keys.
- **Hidden Checkpoints**: `refs/prover/checkpoints/<thread-id>/<turn>` must NEVER pollute normal `git log` and must ALWAYS exclude `prover.yaml` `sharedDirectories`.
- **Test Isolation**: Tests and E2E specs MUST use disposable temp directories (`mkdtemp`/`tempdir`), ephemeral loopback ports, and deterministic local fakes (`e2e/fixtures/fakeLlmServer.ts`, `fakeAcpAgent.mjs`). NEVER touch real user config/data directories, live running daemons, real API keys, or external networks.

---

## 4. Testing Strategy & Regression Discipline

- **Concentrate Rust tests on the 3 high-entropy cores + daemon RPC boundary**:
  - `crates/rover-store` — monotonic event replay, WAL concurrency, FTS5 updates/deletes, idempotent migrations.
  - `crates/rover-git` — checkout lock, hidden checkpoint isolation, fail-closed cleanup, path traversal/symlink escape, malformed/CRLF/hunk diffs.
  - `crates/rover-agent` — policy matrix, readonly shell bypasses, approval waiter lifecycle & cancel wakeups, passive 429 guard, sandbox confinement.
  - `apps/proverd/src/rpc_tests.rs` — in-process `VirtualSession` tests verifying `access.rs` roles, checkout locks, and store/desk sync.
- **Extract pure frontend logic into `*.logic.ts`**:
  - Keep non-trivial state reducers, timeline scroll/grouping rules, and composer input/IME boundary checks in zero-DOM, zero-React `*.logic.ts` files (`threadEvents.logic.ts`, `eventTimeline.logic.ts`, `promptInput.logic.ts`) with millisecond Vitest suites (`*.logic.test.ts`).
  - Never import React components or `useWorkbenchStore` inside `*.logic.ts` (keeps Node Vitest fast and free of `window` globals).
- **Bug-to-Test Rule**: Every real bug discovered during review, live testing, or E2E MUST receive a permanent regression test in the closest fast layer.

---

## 5. Mandatory Pre-Completion Verification Checklist

Run these commands before claiming a change is complete (all must exit `0`):

```bash
# 1. Protocol, vendored design pins, and 5 architectural invariants
npm run protocol:check
npm run design:check
npm run invariants:check

# 2. Rust workspace + Tauri native crate lint & unit/integration tests
cargo clippy --workspace --all-targets --locked -- -D warnings
cargo test --workspace --locked
cargo clippy --manifest-path apps/native/src-tauri/Cargo.toml --all-targets --locked -- -D warnings
cargo test --manifest-path apps/native/src-tauri/Cargo.toml --locked

# 3. Frontend TypeScript typecheck & Vitest suite
npm --prefix apps/web run typecheck
npm --prefix apps/web run test

# 4. Fullstack Playwright E2E (when changing daemon RPCs, transport, or UI flows)
cargo build --release --locked --bin proverd
npm --prefix apps/web run build
PROVERD="$PWD/target/release/proverd" npm run test:e2e
```
