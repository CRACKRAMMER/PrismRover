# PrismRover (`prover`)

PrismRover is a local-first development workbench for Windows, macOS and Linux, with a companion Android client. The desktop package includes a Rust automation engine, a persistent Go session service and the CLI. Local work needs no PrismRover account, coordination service or AI provider.

## Platform 1.1.0

The first-party SDK supports independent desktop products. See the [architecture review](docs/platform-architecture.md), [extension API](docs/extension-api.md), [development guide](docs/extension-development.md), [product configuration](docs/product-profile.md), [service lifecycle](docs/service-manager.md), [permissions](docs/permission-model.md), [SDK versioning](docs/platform-versioning.md) and [BI Harness verification](docs/bi-harness-integration.md).

## Getting started

1. Launch the desktop application and open a local folder or Git repository. Use the editor, Git review and terminals directly. Install Git for repository operations. Configure an assistant only when needed.
2. To continue on another device, enable remote access in Settings and create a short-lived invitation. Import it on the other device, then approve the device on the host.
3. Grant view or development access. A developer explicitly takes control of each terminal before typing. The host can downgrade or revoke access during a session.
4. Keep the engine running when leaving the desktop to preserve live work. The host must stay awake and reachable.

Direct connections use pinned TLS. Optional coordination supports WebRTC signaling and STUN. When direct routes fail, clients retry without relaying workspace content through the coordination server. See the [implementation and verification record (中文)](docs/implementation-acceptance.md) for coverage and limits.

Desktop Rust engine upgrades preserve terminal and agent sessions. Updating the session service itself waits for an idle managed host. [引擎升级与验证](docs/engine-upgrades.md)

Open **Automation** on the desktop to test a local HTTP preview in a fresh Chromium profile. On Linux, **Computer Use** targets a single accessible application window. The built-in API agent needs a separate thread grant and approval for each interaction. [授权范围与验收步骤](docs/engine-upgrades.md#browser-use-和-computer-use)

## Worktrees and folders

**New Worktree** checks out an existing branch or creates one from the base branch. Review any setup commands before opting in. The new worktree opens without a session. The first message starts a chat with the current assistant and model defaults.

Use **Project options → Project folders** to share a directory across a project's worktrees and sessions. Use **Session actions → Session folders** for one conversation. Inherited folders are managed at project level. You can link an existing folder on the host or register a new one from the desktop. Registration also adds it to the host's project list.

The file tree and `@` search include linked folders. Git and Terminal let you choose a working folder. The host passes direct links to supported agents at the start of each turn. Existing approvals and agent restrictions still apply. Unlinking leaves files and running tasks intact. It does not erase earlier chat context or stop terminals.

## Files and browser

Open **Files** to search the worktree and open documents in tabs. Edit source, Markdown, HTML, images, CSV, TSV and XLSX, read PDFs or play supported media. Save a workspace copy or download the file. **Browser** opens local development pages and embeddable HTTPS sites. [格式支持与保存规则](docs/workspace-documents.md)

## Agents

Open **Settings → Agents** to discover Claude Code, Codex, OpenCode, Antigravity and Pi on the active host. Add custom ACP, interactive CLI or Pi RPC commands on the host. Android uses the paired host’s catalog. Choose **Model** below the prompt to search host options or enter a model ID. Switch after a turn finishes to keep the same conversation and worktree. [助手配置、权限与验证说明](docs/agents.md)

## Appearance

Open **Settings → Appearance** to preview the original Rover style or six PrismDesign presets, import a workshop `prism.json`, and opt in to appearance sync with a paired host. [外观、备份与个人设备同步](docs/appearance.md)

## Development

Run from the repository root with the [build prerequisites](docs/build-guide.md).

```bash
npm run design:check
npm ci
npm ci --prefix apps/native
node scripts/check-versions.mjs
npm run protocol:check
npm --prefix apps/web run test
make build-web
make test
make test-race
make build
(cd apps/engine && cargo test --locked)
(cd apps/native/src-tauri && cargo test --locked)
npm --prefix apps/native run build
```

The desktop build packages both Go tools and `rover-engine` from `apps/engine`. For development, make the locally built `bin/proverd` available on PATH before running `npm --prefix apps/native run dev`. The standalone web development server lacks the native transport.

## Documentation

- [System Architecture](docs/architecture.md)
- [Specification (Single Source of Truth)](SPEC.md)
- [Citadel & Generic OIDC Integration Guide](docs/citadel-integration.md)
- [Multi-Platform Build & VPS Deployment Guide](docs/build-guide.md)
- [Zero-Log Deploy Templates](docs/deploy/) (`nginx-prover-coord.conf`, `Caddyfile.coord`, `prover-coord.service`, `prover-coord.yaml.example`)

## License

Apache License 2.0 — see [LICENSE](LICENSE).
