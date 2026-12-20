# PrismRover 0.2.0 Windows 与 macOS 打包验收

2026-12-20，手动触发的 [GitHub Actions 运行 50625695652](https://github.com/CRACKRAMMER/PrismRover/actions/runs/50625695652) 成功。三项原生打包与包内工具测试全部通过。此结论适用于候选安装包。

本次运行使用验证分支 `codex/verify-0.2.0-win-macos-20261220` 的 [0f9ac2e](https://github.com/CRACKRAMMER/PrismRover/commit/0f9ac2e5c8216179b8eecdf6d51df376868cc888)。分支包含构建所需源码和工作流。主分支未变，没有打版本标签或发布 GitHub Release。

## 各平台实测

| 平台与原始日志 | 安装包验证 | 前端测试 | Rust 引擎 / 客户端通过数 | 主机与引擎构建号 |
| --- | --- | --- | --- | --- |
| [Windows x64](https://github.com/CRACKRAMMER/PrismRover/actions/runs/50625695652/job/156213029720) | NSIS 静默安装至含空格的临时目录，检查桌面程序并运行安装后的工具 | 35 | 4 / 16 | 1797770361603 |
| [macOS Apple Silicon](https://github.com/CRACKRAMMER/PrismRover/actions/runs/50625695652/job/156213029885) | 校验并只读挂载 DMG，核对 4 个 arm64 程序并从镜像运行工具 | 35 | 4 / 17 | 1797770167862 |
| [macOS Intel](https://github.com/CRACKRAMMER/PrismRover/actions/runs/50625695652/job/156213029924) | 校验并只读挂载 DMG，核对 4 个 x86_64 程序并从镜像运行工具 | 35 | 4 / 17 | 1797770532938 |

三个运行器均通过设计归档、版本、协议、前端构建、Go 终端及存储测试。Windows 覆盖了此前用 Wine 复现的 cmd.exe 启动问题。每个平台的 Rust 客户端都另有一项须由 Go 驱动的互通测试，正常标记为忽略。该用例已在前一轮 Linux 单独运行，不计入上表。

`scripts/smoke-engine.mjs` 使用带中文的临时用户目录和空 PATH，检查 CLI 及主机版本，启动独立主机，核对本地端点、鉴权启用状态及进程 ID。通过 WebSocket 查询 Rust 引擎注册结果，确认各包内部的构建号一致，应用版本为 0.2.0，RPC 为 1.0.0。三台运行器各自生成构建号。

## 验收边界

- 按本次确认跳过 agy 登录与真实调用、Android 实体机测试。此前的离线审计和模拟器结果仍按原范围记录。
- 此次使用 `windows_macos_only`。Linux、Android 和独立 Go 交叉编译沿用[本地复验记录](pre-release-verification-2026-12-20.md)。真实 Codex 聊天、指令、复制与重新编辑、跳过追问和 Git 文件审查见[定时任务与移动端复验](release-scheduler-review-2026-12-20.md)。
- Windows 与 macOS 未走桌面图形界面升级、系统休眠与跨网漫游测试。未配置正式代码签名或 Apple 公证。运行器保留 Node 依赖与 Rust TLS 提供程序的弃用提示。

## 本地制品复核

安装包位于 `releases/local-20261220-actions/`。下载后逐一比对 GitHub 制品 ID、提交、归档大小和 SHA-256，解包后再核对运行器生成的 SHA-256。Intel 镜像首次下载中断，重试后完整归档和镜像摘要均吻合。三个包的文件名按平台统一，内容未更改。解出 12 个程序检查 PE 或 Mach-O 架构，并检查两份 DMG 的完整性、应用标识和版本。

`verification.json` 记录运行、提交、原始归档、安装包及其摘要。进入制品目录执行 `sha256sum -c SHA256SUMS.txt` 可复核交付文件。

```text
9b8a74f06d2a71f5852218d9a9dcbeb2b334abae75fcc2dcf0553ee0d8da1072  PrismRover-0.2.0-windows-x86_64-setup.exe
685a26ef8eac1db72a7591f4bf034db5439d83d6c2a6e46890de8cdcabff51e6  PrismRover-0.2.0-macos-arm64.dmg
8defec561a0558290fc69f7d59e66959fcc1267c9c950dfae2b34ec736a242e0  PrismRover-0.2.0-macos-x86_64.dmg
```
