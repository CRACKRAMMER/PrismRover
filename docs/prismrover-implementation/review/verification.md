# 候选构建与本地验收

[总览](README.md) · [检查表和完成时间](checks.csv) · [45 个验收场景](acceptance.md) · [实拍](workbench.md) · [性能](performance.md) · [迭代复盘](iterations.md)

2026 年 12 月 28 日，用 Linux 桌面、两类本地浏览器环境、隔离的 Android 模拟器和临时 Rust 主机复核。**本地候选可供验证，暂不放行四端正式版。** Windows 和 macOS 的最终安装包以及 BI 的正式服务缺少必需的原生证据。[放行要求](../07-verification.md)保持不变。

## 先确认测的是哪一份

- 从 `5bb8a9edb4351b2171639ac843acef2ce2bb9d8d` 与接手时已有的 225 条工作区状态开始。保留接手时的代码、删除状态和实施手册。没有把初始 Git 提交当作本次构建。
- 版本 `0.2.0`，Linux 宿主构建 `1798458371000`。编译发布主机时使用 `SOURCE_DATE_EPOCH=1798458371`。普通全栈使用的 `target/release/proverd`、桌面构建目录的 sidecar 与升级用新主机逐字节一致。BI 契约测试使用独立产品配置和构建输出。
- [源文件 SHA-256 清单](sources.sha256)覆盖工作区中的应用、库、插件、产品、工作流、包、脚本、测试、供应文件与根构建清单，共 1,053 项。[工作区差异](changes.csv)另含根说明和顶层文档。按接手快照分类，568 项新增、168 项在既有改动上续改、161 项修改、25 项继承。统计口径不同，不能把差异行数当成新增源文件数量。
- `examples/` 没有改动。`packages/extension-api/examples/` 属于 PrismRover SDK。未修改同级 BI Harness、PrismDesign 或其他产品。未运行发布工作流，未清理旧版安装包。
- [结果索引](checks.csv)的时间是各批次正常退出时的 UTC 时间。批次并行运行，耗时不能累加。检查表只写摘要和相对入口，不分发含终端输出、目录、临时访问材料或测试业务数据的原始日志。

### 本地制品

实物在构建机的 `target/prism-review/`，会受 `cargo clean` 影响。以下记录可在保留制品的机器上核对。Android 只用于 x86_64 模拟器，采用一次性测试签名，不适合作为正式版更新。

| 文件 | 字节数 | SHA-256 |
|---|---:|---|
| `proverd` | 57,553,904 | `36f4f6ac99344f6e5a78e5a1af4325552526a99a5f6075b0261ea10c6b12a376` |
| `PrismRover-0.2.0-android-x86_64-smoke.apk` | 34,610,386 | `1f9197a04dc79aa121181bbac30c505137e1991cd00995848cc373132215f234` |
| `PrismRover-0.2.0-linux-amd64.deb` | 45,700,316 | `7f5ca651a623992a6e368ff327ffaef6bbefe1c60ae7f27ceb1e16407d39caa0` |
| `PrismRover-0.2.0-linux-x86_64.AppImage` | 147,175,928 | `695a1a86ea9b935b57fc8f0f655cdd6ecc5698bd03f83cf2194f4c217adcfb70` |

在仓库根校验留存的源码和候选。最后两项依赖本地构建产物。文件摘要供比对，正式发布仍须核对签名和来源。

```bash
sha256sum --quiet -c docs/prismrover-implementation/review/sources.sha256
sha256sum --quiet -c docs/prismrover-implementation/review/proofs.sha256
(cd target/prism-review && sha256sum -c SHA256SUMS)
sha256sum target/release/proverd
```

## 环境与隔离

| 维度 | 记录 |
|---|---|
| 构建机 | Linux x86_64，Ryzen 7 8745H，16 个逻辑处理器，约 30 GiB 内存 |
| 工具 | rustc / Cargo 1.93.1，Node 26.15.1，npm 12.2.3，Git 2.98，Python 3.14.10 |
| 图形链路 | WebKitGTK 2.54.6，KWin 6.8.4，Xvfb、独立 Wayland 与 D-Bus，Playwright 1.66.1，Chromium 161.0.8219.4 |
| 移动端 | KVM、Android 16 API 36 x86_64，WebView 134.0.6998.135，Java 21，独立 AVD、ADB 和测试分发器 |

命令块列出检查入口。复跑时使用离线依赖缓存、临时用户目录和全新的测试树，主机、项目、Git、数据库、显示、会话总线和模拟器均独立。只允许隔离网络内的回环及模拟器反向端口，禁止连接日常主机。明确指定 `PROVERD` 和允许启动的测试程序。专用客户端使用临时证书、空白账号环境与本地可控响应。没有对线上推理质量、真实配额、第三方账号登录或生产推送作通过声明。

**排除的试跑。** 最早一次桌面试跑的可执行路径仍可能命中本机安装的 Codex 或 Claude Code。该轮使用临时目录，没有给测试提供真实凭据，但无法证明全程离线。其结果已排除。后续固定 `PRISM_ROVER_CLI_DISCOVERY=explicit` 并在隔离网络重新测试，使用可复查的本地替身。实际收发的是 PrismRover 客户端和主机。模型内容、部分系统服务和 BI 发布物的边界分别列在下文。

## 必跑检查

| 批次 | 实测结果 |
|---|---|
| 协议、供应与架构 | 12 个 PrismDesign 1.1.0 GitHub 归档包，275 个 RPC、43 个事件、6 个受保护检出入口，5 条架构规则及 6 项反向自测通过 |
| Rust 工作区 | Clippy 拒绝警告，513 项通过，无忽略或失败 |
| Tauri | Clippy 拒绝警告，28 项通过。普通测试中明确忽略的 1 项 `rtc::native_interop` 另由 `smoke-rtc.py` 启动临时主机验证通过 |
| Web | 类型检查、105 个测试文件共 496 项通过。E2E 的 TypeScript 独立检查通过 |
| 普通全栈 | 生产 Web 构建和 release 主机，Playwright **407 项全部通过**，约 9.4 分钟 |
| 原生构建与 SDK | 21 项脚本测试通过。离线 SDK 1.5.0 两次打包归档一致，独立复验的 10 项包含前面已执行的测试 |
| 草案与现行契约 | [5 项样例验证](contracts.md)。18 份 JSON 加字段变异用于检查结构和类型。不能按变异次数统计真实进程请求 |
| BI | [23 项](bi-release.md)通过，约 1.6 分钟。真实渲染器、主机和插件通信，合成数据、模型和 BI 服务，未给发行文件背书 |

```bash
npm run protocol:check
npm run design:check
npm run invariants:check
cargo clippy --workspace --all-targets --locked -- -D warnings
cargo test --workspace --locked
cargo clippy --manifest-path apps/native/src-tauri/Cargo.toml --all-targets --locked -- -D warnings
cargo test --manifest-path apps/native/src-tauri/Cargo.toml --locked
python3 scripts/smoke-rtc.py
npm --prefix apps/web run typecheck
npm --prefix apps/web run test
npm run e2e:check
node --test packages/extension-api/offline.test.mjs apps/native/bi-release.test.mjs apps/native/android/sdk.test.mjs scripts/{package-digests,collect-release,native-isolation}.test.mjs
node --test docs/prismrover-implementation/review/contracts.test.mjs
# 在带有临时 Git 索引的干净源码副本执行，包含当前未提交的新文件
python3 scripts/smoke-platform.py
cargo build --release --locked --bin proverd
npm --prefix apps/web run build
PRISM_REQUIRE_READONLY_SANDBOX=1 PROVERD="$PWD/target/release/proverd" npm run test:e2e
npm run test:bi
```

重跑 SDK 时要把待验证的改动一并复制到临时源码树。打包器按 Git 清单取文件，不能借此更改日常检出目录的暂存区。SDK 和主工作区测试分开记录。

## 端到端证据与复跑路径

### Linux 桌面和自动化

先在空白目录编译原生外壳和同构建 sidecar，再将同批二进制分别放入独占目录打 DEB 和 AppImage。DEB 解开后运行，未向真实操作系统安装。AppImage 执行解包内的 AppRun，未验证 FUSE 挂载和发行版包管理器。图形测试使用实际 GTK、WebKitGTK 与独立显示，托盘宿主、授权门户、Secret Service 和登录电源接口由隔离测试环境提供。

| 实际操作 | 通过条件和证据 |
|---|---|
| [启动、配对与接续](../../../scripts/smoke-desktop.py) | 冷启动拉起打包的主机，验证身份、复用与重开。读写不同权限、撤销、错误指纹后保留正确记录，SSH 转发和拒绝错误关闭目标 |
| [原生菜单和文件选择](../../../e2e/desktop/native_shell.py) | WebKit 与 GTK 待办数同时从 8 降为 7，再到 0。菜单可恢复窗口，托盘缺失时关闭有保护。KWin 验证最大化、隐藏和恢复。XDG 选目录、取消、多文件选择和全局按键分别验证 |
| [原生凭据](../../../scripts/smoke-deb.sh) | 独立服务往返成功。服务消失后不自动把已保护材料写回普通配置。模拟服务结果不外推到个人的 KWallet 或系统钥匙串 |
| [浏览器](../../../scripts/engine-automation.mjs) | 临时配置、单次许可、长粘贴、页面变化撤销、断流缺口、终止后不留浏览器辅助进程 |
| [桌面操作](../../../scripts/verify-automation-v2.mjs) | Chromium 与独立显示实际点击。KWin、XTEST、AT-SPI 分别验证可见范围、暂停、恢复、控件过期和停止。没有向日常桌面发送输入 |

各行在独占环境分别执行。桌面构建阶段可合并指定两种包，冒烟脚本各要求其目录内只有一份候选。

```bash
NO_STRIP=true APPIMAGE_EXTRACT_AND_RUN=1 npm --prefix apps/native run build -- --bundles deb,appimage
bash scripts/smoke-deb.sh "$DEB_RELEASE"
bash scripts/smoke-appimage.sh "$APPIMAGE_RELEASE"
node scripts/engine-automation.mjs target/release/proverd target/release/rover-engine
dbus-run-session -- node scripts/verify-automation-v2.mjs target/release/proverd target/release/rover-engine
```

`DEB_RELEASE` 和 `APPIMAGE_RELEASE` 指向含 `bundle` 子目录及同构建二进制的发布目录。`PRISM_ROVER_BROWSER` 指向已缓存的测试 Chromium。KWin 测试使用隔离会话中的本地副本。原生前提与检查入口见 [E2E 说明](../../../e2e/README.md)。

### 运行中的工作和版本变化

[升级验证](../../../scripts/upgrade-engine.mjs)依次使用接手快照重编的主机、较早打包的桌面主机、上一轮候选主机作为旧端。三组均通过。旧端保持交互终端、进行中的 API 请求、访谈等待和工具许可，验证未提前切断。原有会话可以继续，明确拒绝会生效，空闲后新版接手，旧连接材料不再有效。重开时检查配置、计划、额度保护和同版本行为。BI 导出另用独立测试验证无法判定是否成功时不会自动写第二次。

```bash
PRISM_UPGRADE_DECISIONS=1 node scripts/upgrade-engine.mjs "$OLD_PROVERD" "$NEW_PROVERD"
```

旧、新可执行文件均取本地测试构建，限定在临时文件系统和回环内。早期合成的 14 位日历数字比 13 位毫秒构建号大，无法代表“旧升级到新”。该轮没有计为升级通过。重编接手快照后使用真实可比较的构建号，保留相等或更旧版本不抢占的规则。

### Android

使用首选项隔离的临时 AVD 和仅可见这一台模拟器的 ADB。应用 ID 为 `com.crackrammer.prismrover`，versionCode 2000，target SDK 36。测试包通过签名工具的 v2/v3 验证。测试 APK、同批主机与本地分发器组成直连链路。原生密钥验证、软键盘、系统返回和通知分开断言。两条路线各在干净应用状态运行。

1. 通知开启。完成配对及中文输入法、流式 Markdown、重编、斜杠指令、提问、跳过、继续、审批、改文件与审查。对照主机读回结果。离线点击盲唤醒不显示审批详情。重连后可跨会话处理，重复消息和不符合格式的载荷无效。验证双终端、方向键、中断和实时降权。
2. 通知关闭。错误证书被拒绝，使用正确指纹重新配对。不同项目的同名会话不串草稿，旋转后保留编辑。处理 8 项待办，核对计数、工作流和单次决定。BI 只验证测试投影、本地筛选和撤回。手动重开可以拒绝请求，撤销设备后不可读新详情或做决定。

[CI 入口](../../../scripts/ci-android.sh)会重置测试应用数据，必须先确认是一次性模拟器。实际复测入口如下，测试分发器和 APK 应已安装，两个场景之间重置专用实例。正式接入前仍需真机、系统省电策略和实际分发器。没有使用 FCM、真实 UnifiedPush 服务或外网账号。

```bash
bash scripts/smoke-android-vault.sh
python3 -u scripts/android-back-test.py
python3 -u scripts/smoke-android.py --adb-reverse
python3 -u scripts/smoke-android.py --adb-reverse --no-notifications
```

有一次测试在管理端重新握手时超过 5 秒。独立重复没有稳定复现。测试改为用同一条固定指纹的管理连接读取、确认和读回，单调递增请求编号。随后两条路线重复通过，没有放宽证书条件或用无限重试隐藏超时。

### 交叉检查与缺失项

- Windows GNU x86_64、macOS x86_64 的 Rust 工作区均在 Linux 用交叉工具链执行 `cargo clippy --target "$TARGET" --workspace --all-targets --locked -- -D warnings`。Windows Tauri 交叉检查在较早一轮通过。macOS Tauri 交叉编译在 `mac-notification-sys 0.6.16` 处缺 `Cocoa/Cocoa.h`。
- Windows 安装器及两个架构的 macOS 安装包仍需各自原生构建、安装、窗口、托盘、密钥、升级与签名验证。此轮未向远端推送代码、触发 Actions 或上传制品。
- [BI 放行清单](bi-release.md)列明发行物、平台、签名和校验方式。没有把开发替身加入普通发行包，没有接受自签测试文件为供应方正式包。
- [审批和导入权限](protocol.md)按两项已确认规则验收。**待确认**的是控制设备能否发起带 Git 文件的跨主机迁移。当前控制设备仅支持纯对话，含文件的路径只在主机显式确认后导入新工作树，没有开放远程覆盖。此项不影响日常只读、控制、对话和审批。
