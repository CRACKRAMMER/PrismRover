# PrismRover End-to-End (E2E) Test Suite

PrismRover tests use disposable projects and local transports. Install the build dependencies and browser ahead of time. Run the tests with external networking disabled and loopback enabled. Never point the fixtures at a running user daemon, personal device, real profile or paid model.

The [workbench acceptance report](../docs/ui-redesign/acceptance.md) maps A01–A20 to the current tests and screenshots. The [earlier acceptance matrix](../docs/prismrover-implementation/review/acceptance.md) covers the underlying platform and RPCs. For the exact list in this checkout run `npm run test:e2e -- --list`. The BI contract and the resource tests are separate commands.

## Structure

- `e2e/playwright.config.ts` — Playwright configuration (`ui` and `fullstack` projects, HTML report in `e2e/playwright-report/`, failure screenshots and `proverd` logs in `e2e/test-results/`).
- `e2e/fixtures/` — Isolated test infrastructure:
  - `proverd.ts` — Spawns an isolated `proverd` on a free loopback port with `mkdtemp` `HOME`/`config`/`data` directories and attaches `proverd.log` on failure.
  - `gitRepo.ts` — Creates isolated temporary Git repositories without inheriting host Git config.
  - `fakeLlmServer.ts` — Local `127.0.0.1` OpenAI-compatible HTTP/SSE mock server (text streaming, sandbox `tool_calls`, deterministic HTTP `429` with `Retry-After`).
  - `fakeAcpAgent.mjs` — Cross-platform Node ACP JSON-RPC stdio agent injected strictly via `agent.setCliOverride` (no daemon backdoors).
  - `webServer.ts` — Ephemeral Vite preview server and browser console/pageerror guards.
- `e2e/ui/` — Thin Playwright wrapper around the active standalone UI checks (`scripts/{startup,timeline,editor-host}-browser.mjs`). The 5 pre-v2 scripts (`workbench`, `agents`, `documents`, `extensions`, `codex-chat`) remain in `scripts/` for manual compatibility and have graduated into `e2e/fullstack/05..07`.
- `e2e/fullstack/` runs the built UI against the host. The file numbers stay stable when new cases are added.
  - 00–14 cover isolation, authentication, editing, review, approvals, streaming, providers and regressions from the initial workbench.
  - 15–29 cover session interaction, references, groups, MCP, workflow recovery, previews, drafts, extensions and result delivery.
  - 30–49 cover visual automation, host-only settings, scheduling, remote access, task lifetimes, delegated prompts, keyboard navigation and usage.
  - 50–69 cover adapters, permissions, terminal and process cleanup, event order, activity history, triggers, worktrees and Git.
  - 70–88 cover shared charts, mobile navigation, references, source changes, multi-window editing, host transfers, approvals, races and workbooks.
  - 89–108 cover storage recovery, Skills, MCP, delegation, workflow start and results, decision replay, focus and approval scope.
  - 109–121 cover tools, context navigation, memory disclosure, host-only history import, search, draft ownership, reader position and command identity.
  - 122–134 cover the twelve settings pages, usage commands, automation and team drafts, form conflicts, responsive layout, accessibility and design imports.
- `e2e/bi/` uses a private host with a known local service fixture. Tests include inline references, native CLI protocol simulation, denied calls, filters, changed input, approval, export and recovery across a host replacement. See [BI release evidence](../docs/prismrover-implementation/review/bi-release.md) for the separate release requirements.
- `e2e/perf/` measures mounted rows, interaction latency, tab changes, PTY pressure, process counts, memory and file descriptors. The Linux power test runs a private login service on its own D-Bus.
- `e2e/desktop/` and `e2e/android/` contain native helpers. A small Chromium viewport exercises responsive behavior only.

## Prerequisites

```bash
npm ci
npm run test:e2e:install
npm run e2e:check
cargo build --release --locked --bin proverd --bin prover --bin rover-engine
npm --prefix apps/web run build
```

## Running Tests

```bash
# Run the UI and full-stack projects
export PROVERD="$PWD/target/release/proverd"
npm run test:e2e

# Separate, local BI contract and resource gates
npm run test:bi
npm run test:timeline
npm run test:stability

# Extended runs on an otherwise idle Linux machine
npm run test:timeline -- --soak
PRISM_SOAK=1 PRISM_TEST_PYTHON=/usr/bin/python3 npm run test:stability

# Chromium CDP and virtual desktop integration, using only local pages
if test -x /opt/google/chrome/chrome; then
  export PRISM_ROVER_BROWSER=/opt/google/chrome/chrome
else
  export PRISM_ROVER_BROWSER="$(node -p "require('playwright').chromium.executablePath()")"
fi
node scripts/engine-automation.mjs "$PROVERD" target/release/rover-engine
node scripts/verify-automation-v2.mjs "$PROVERD" target/release/rover-engine

# Run only legacy UI browser wrappers (startup, timeline, editor-host)
npm run test:e2e:ui

# Run the full-stack project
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

Use a clean build of the desktop app with matching sidecars. On Linux the WebDriver test needs WebKitWebDriver, tauri-driver, Xvfb, xauth, dbus-run-session, gnome-keyring-daemon and secret-tool. The wrapper creates its own home, runtime, D-Bus and X display. The DEB and AppImage checks extract trusted, freshly built packages into private directories. They run the actual executables and WebKit view. The optional `PRISM_TEST_KWIN=1` pass requires a working `kwin_wayland --virtual`. Its native Wayland window test and the separate mock global-shortcut portal test cover different behavior. The virtual display integration also requires Xvfb or KWin with rootful Xwayland, Python GI and GTK 3.

For the Linux Secret Service round trip, use a disposable session in which the [system helper](../crates/rover-crypto/src/vault.rs) is executable, owned by UID 0 and writable only by its owner. A rootless user namespace that maps just the test user can report the helper's owner as UID 65534. In that environment the app correctly rejects the helper. Check `stat -Lc '%u %a' /usr/bin/secret-tool` inside the test environment. Keep the private D-Bus, temporary home and test keyring. Do not change system ownership or select the file backend to make the test pass.

```bash
NO_STRIP=true APPIMAGE_EXTRACT_AND_RUN=1 npm --prefix apps/native run build -- --bundles deb,appimage
cargo test --locked --manifest-path apps/native/src-tauri/Cargo.toml --lib
python3 scripts/smoke-rtc.py
bash scripts/smoke-deb.sh apps/native/src-tauri/target/release
bash scripts/smoke-appimage.sh apps/native/src-tauri/target/release
```

Set `PRISM_TEST_ATSPI=1` on the AppImage command to start a second private bus for AT-SPI and use an accessibility action to open Total usage. This requires the AT-SPI 2 launcher, registry and Python GI bindings. With `PRISM_TEST_KWIN=1` as well, the first run tests Xvfb accessibility and the second tests Wayland.

Use a disposable x86_64 emulator with a fresh APK, an unlocked screen, and the soft keyboard enabled. Set ANDROID_HOME, JAVA_HOME, ANDROID_SERIAL and PATH for the emulator. The CI workflow shows the test signing steps. The Python interpreter for the journey needs websockets 15–17.

```bash
cargo build --release --locked --bin proverd
export PRISM_DISPOSABLE_ANDROID=1 # Only for a freshly provisioned, single-use emulator
bash scripts/install-smoke-distributor.sh
python3 scripts/android-back-test.py
python3 scripts/smoke-android.py --adb-reverse
```

Before starting the app, `scripts/ci-android.sh` waits for Android to finish showing the launcher. On a cold emulator it retries only this launcher operation, up to three attempts. Installation, pairing, approvals and task execution all fail on their first error. The owner fixture keeps the WSS handshake, requests and replies on one event loop per connection. A failed approval request surfaces the transport error immediately. See the [owner RPC tests](android/owner_rpc_test.py) and [launcher checks](../scripts/native-isolation.test.mjs).

The paired chat journey activates `/usage` in the touch menu, returns to the existing conversation and checks the model request count before starting Grill-Me. Both notification cases visit the settings directory, open Total usage and use Android back to find Host & devices. The separate vault instrumentation in `scripts/ci-android.sh` requires the temporary CI test signature. Leave the distribution APK unchanged.

The distributor APK also supplies an offline input method for the first journey. It writes one fixed Chinese phrase to PrismRover through Android composing spans. The script enables it only in the chat step, restores the emulator keyboard, and verifies the committed text on the local model and on re-edit. Do not run these checks concurrently against the same emulator.

On a separate fresh disposable emulator with both test packages installed, run `python3 scripts/smoke-android.py --adb-reverse --no-notifications`. This tests refusal of a wrong host pin, pairing with the same invitation and correct pin, separate drafts in two projects containing same-titled chats, a host decision while the keyboard is up, return to the draft, draft rotation, notification denial, manual reopen, approval denial and a cold wake after device revocation. The separate `scripts/smoke-android-vault.sh` needs the disposable signing key and SDK tools prepared by CI.

The distributor is a test-only APK without network permission. With `--adb-reverse` the emulator reaches a private WSS host on an ephemeral loopback mapping. The script removes only that mapping. The fallback for a local emulator with a working virtual network is `10.0.2.2`. A signed coordinator test captures the webhook body independently. No production push provider, FCM delivery, OEM background policy or internet traversal is exercised. Pull requests, main, manual and scheduled runs exercise both notification modes. The CI entry point clears the two disposable apps between runs. Local invocations must not point to developer devices.

### Upgrade an installed release

Use a separate, empty disposable emulator with the same isolation flags and loopback-only host setup. Install the previous signed PrismRover release and keep `aapt2` from the SDK build tools in `PATH`. Both APKs must use the same signing identity.

```bash
adb -s "$ANDROID_SERIAL" install --no-incremental "$PREVIOUS_APK"
adb -s "$ANDROID_SERIAL" shell settings put secure show_ime_with_hard_keyboard 1
python3 scripts/smoke-android.py --adb-reverse --upgrade-to "$NEW_APK"
```

The journey pairs with a temporary host, confirms the pending device suffix, creates an unsent draft, then uses `adb install -r`. It verifies the device identity, role, unchanged session list, draft isolation across two same-titled chats and return from Total usage. A failed replacement ends the run. The test never falls back to uninstalling or clearing data. Both normal pairing journeys also check the Android suffix before granting access. The second journey verifies that a rejected pin leaves the original invitation usable with Enter.

## Adding a New Golden Journey

1. Create `e2e/fullstack/NN-your-journey.spec.ts`.
2. Reuse `startIsolatedProverd()`, `createTempGitRepo()`, `startWebPreview()`, `startFakeLlmServer()`, and `attachBrowserErrorCollector()` from `e2e/fixtures/`.
3. Never access `~/.config/prism-rover`, `~/.local/share/prism-rover`, real API keys, or external networks.
4. Always use `try { ... } finally { await daemon.cleanup(testInfo); }` so processes and temp directories are cleaned up and logs are captured on failure.
5. Wait on UI locators or `expect.poll(...)` — never add blind `sleep` calls.
