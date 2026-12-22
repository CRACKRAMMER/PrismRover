# PrismRover End-to-End (E2E) Test Suite

Offline-reproducible, zero-pollution Playwright E2E suite covering both legacy UI browser checks (`e2e/ui`) and full-stack real-`proverd` Golden Journeys (`e2e/fullstack`).

## Structure

- `e2e/playwright.config.ts` — Playwright configuration (`ui` and `fullstack` projects, HTML report in `e2e/playwright-report/`, failure screenshots and `proverd` logs in `e2e/test-results/`).
- `e2e/fixtures/` — Isolated test infrastructure:
  - `proverd.ts` — Spawns an isolated `proverd` on a free loopback port with `mkdtemp` `HOME`/`config`/`data` directories and attaches `proverd.log` on failure.
  - `gitRepo.ts` — Creates isolated temporary Git repositories without inheriting host Git config.
  - `fakeLlmServer.ts` — Local `127.0.0.1` OpenAI-compatible HTTP/SSE mock server (text streaming, sandbox `tool_calls`, deterministic HTTP `429` with `Retry-After`).
  - `fakeAcpAgent.mjs` — Cross-platform Node ACP JSON-RPC stdio agent injected strictly via `agent.setCliOverride` (no daemon backdoors).
  - `webServer.ts` — Ephemeral Vite preview server and browser console/pageerror guards.
- `e2e/ui/` — Thin Playwright wrapper around the active standalone UI checks (`scripts/{startup,timeline,editor-host}-browser.mjs`). The 5 pre-v2 scripts (`workbench`, `agents`, `documents`, `extensions`, `codex-chat`) remain in `scripts/` for manual compatibility and have graduated into `e2e/fullstack/05..07`.
- `e2e/fullstack/` — 7 full-stack Golden Journeys against real `proverd` + real Chromium:
  - `01-auth-and-reconnect.spec.ts` — Invalid token rejection, first-launch pairing, and auto-reconnect after daemon restart.
  - `02-worktree-diff-cleanup.spec.ts` — Repository registration, isolated Git worktree, Diff inline comment to Agent, and Fail-Closed dirty worktree cleanup.
  - `03-agent-stream-approval-checkpoint.spec.ts` — Built-in API SSE streaming + Fake ACP via `cli_overrides`, supervised approval (`deny` / `allow_once`), and hidden checkpoint rollback.
  - `04-pty-vault-ratelimit.spec.ts` — Built-in PTY terminal command output, `Cmd/Ctrl+K` AI Vault FTS5 search jump, and passive HTTP `429` rate-limit handling with zero infinite retry loop.
  - `05-documents-revision-and-browser.spec.ts` — UTF-8 BOM CSV spreadsheet & source toggle, code/markdown editing, `expectedRevision` conflict & Save Copy collision protection, built-in Browser preview & `javascript:` guard, and project archive/restore.
  - `06-workbench-composer-and-browser-use.spec.ts` — Rich formatting toolbar & link sanitization, `@file` mention & Plan mode badge, Browser Use v2 / Computer Use v2 dock, local port preview, and mobile viewport overflow check.
  - `07-agents-catalog-and-grill-me.spec.ts` — Custom ACP agent CRUD, `api/<name>/<model>` profile switching, multi-file upload & token context meter, structured `/grill-me` `prover-question` card, and Unified/Split turn diff layout toggle.

## Prerequisites

```bash
npm install
npm run test:e2e:install
cargo build --release --locked --bin proverd
npm --prefix apps/web run build
```

## Running Tests

```bash
# Run all E2E suites (ui + fullstack)
npm run test:e2e

# Run only legacy UI browser wrappers (startup, timeline, editor-host)
npm run test:e2e:ui

# Run only full-stack real-proverd Golden Journeys
npm run test:e2e:fullstack

# Run a single spec file
npx playwright test -c e2e/playwright.config.ts e2e/fullstack/01-auth-and-reconnect.spec.ts

# Run with visible browser and Inspector for debugging
npx playwright test -c e2e/playwright.config.ts e2e/fullstack/03-agent-stream-approval-checkpoint.spec.ts --headed --debug
```

## Inspecting Reports

```bash
# Open the HTML report
npx playwright show-report e2e/playwright-report

```

On failure, `proverd.log` is automatically saved inside `e2e/test-results/<test-dir>/` and attached to the HTML report.

No automatic retries or network traces are enabled. Treat screenshots and local reports as private. The CI summary publishes aggregate counts only.

## Native checks

Use a clean build of the desktop app with matching sidecars. On Linux the WebDriver test needs WebKitWebDriver, tauri-driver, Xvfb, xauth, dbus-run-session, gnome-keyring-daemon and secret-tool. The wrapper creates its own home, runtime, D-Bus and X display. The separate KWin test exercises the tray on a disposable compositor.

```bash
npm --prefix apps/native run build -- --bundles deb,appimage
cargo test --locked --manifest-path apps/native/src-tauri/Cargo.toml --lib
node scripts/smoke-engine.mjs apps/native/src-tauri/target/release
python3 scripts/smoke-rtc.py
python3 scripts/smoke-desktop.py apps/native/src-tauri/target/release/prism-rover-native
python3 scripts/linux-window-test.py apps/native/src-tauri/target/release/bundle/appimage/*.AppImage
```

Use a disposable x86_64 emulator with a fresh APK, an unlocked screen, and the soft keyboard enabled. Set ANDROID_HOME, JAVA_HOME, ANDROID_SERIAL and PATH for the emulator. The CI workflow shows the test signing steps. The Python interpreter for the journey needs websockets 15–17.

```bash
cargo build --release --locked --bin proverd
bash scripts/install-smoke-distributor.sh
python3 scripts/android-back-test.py
python3 scripts/smoke-android.py
```

On a separate fresh disposable emulator, run `python3 scripts/smoke-android.py --no-notifications` to exercise draft rotation, notification permission denial, manual reopen and rejection of an approval request.

The distributor is a test-only APK without network permission. The emulator reaches a temporary local WSS host via 10.0.2.2. A signed coordinator test captures the webhook body independently. No production push provider, FCM delivery, OEM background policy or internet traversal is exercised. Pull requests run the Android build and back-stack checks. Main, manual and scheduled runs also execute the paired journey.

## Adding a New Golden Journey

1. Create `e2e/fullstack/05-your-journey.spec.ts`.
2. Reuse `startIsolatedProverd()`, `createTempGitRepo()`, `startWebPreview()`, `startFakeLlmServer()`, and `attachBrowserErrorCollector()` from `e2e/fixtures/`.
3. Never access `~/.config/prism-rover`, `~/.local/share/prism-rover`, real API keys, or external networks.
4. Always use `try { ... } finally { await daemon.cleanup(testInfo); }` so processes and temp directories are cleaned up and logs are captured on failure.
5. Wait on UI locators or `expect.poll(...)` — never add blind `sleep` calls.
