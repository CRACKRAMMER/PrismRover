# PrismRover 发布前审查 · 2026-12-20

基线为本地工作区 `57ce6c0` 上的未提交改动。候选构建沿用 0.2.0、RPC 1.0.0。构建号区分同一版本的后台程序。当前未创建标签或推送发布。

## 审查结论

本轮收敛工作区文档、模型选择、输入与审批、设备权限变化、文件写入、后台任务保护、终端连续性和原生打包。以下结果反映已执行的回归，不代表所有平台、项目和文件组合都没有缺陷。当前建议先分发给验证人员，保留正式发布前的跨端验收。

## 主要变更和复验重点

| 范围 | 问题及修复 | 验证要点 |
| --- | --- | --- |
| 依赖 | npm 包不完整。将 GitHub v1.1.0 原始包和必要传递依赖固定在 vendor | 12 个包、SHA-256、锁文件 SHA-512、许可和干净安装。CI 在安装前检查 |
| 专业文档 | 接入九个扩展，Grid 由 Spreadsheet 使用，终端和各编辑器延迟加载 | 多表 XLSX 用独立 ExcelJS 重读，CSV 保留 BOM、前导零、CRLF；校验 PDF 第二页、图像旋转与导出尺寸、HTML 原件保留、Markdown 冲突、代码快捷键和 WAV 时长 |
| 文档恢复 | 保存过程中编辑、回执丢失和文件冲突曾可能破坏草稿 | 已提交快照与当前编辑分开。表格保存单元格草稿，图片保存编辑参数。断线时保留已知内容，拒绝无版本覆盖 |
| 工作台 | 小屏输入区域挤占会话空间，审批快捷键误触，输入法回车误提交，重名附件丢失 | 窄屏标签选择器、操作区收紧、查看完整审批、焦点范围、命令调用保留草稿、同名不同路径附件 |
| 工作树 | 默认选错仓库或分支，Agent 创建失败后工作树不可见 | 默认当前仓库及其默认分支，项目脚本由用户明确选择，失败后仍保留可用工作树 |
| 主机和权限 | 心跳触发重复刷新或挂接，迟到的权限响应覆盖更新，存储异常阻塞启动 | 分离遥测与连接事件。激活远端时先只读，追踪权限请求次序，后台发布文件前复核权限与版本。即使存储失败也清理配对 URL 参数并离开启动状态 |
| 终端和会话 | 慢消费者可能停流，恢复时队列丢事件，CLI 下一条提示可能被清空 | 710 条事件追赶、330 个排队响应、600 行中文输出、CLI 快速审批连续 15 轮。切换终端后迟到的粘贴不能进入新终端 |
| 引擎生命周期 | 保存检查点前显示空闲，直接使用交互终端后后台升级误判 | 检查点完成后结束工作状态，失败产生 checkpoint_failed。直接向 Agent 终端输入后保护该进程直至退出，退出后的可回放历史不阻挡升级 |
| 原生端 | 设置并发写、损坏身份误覆盖、旧连接影响新连接、保存失败截断原文件 | 跨进程写入保护，保留损坏身份供恢复，连接代次隔离，桌面使用临时文件替换，目录选择走系统对话框，检测任务移出界面线程 |
| Agent | 实际模型验证与本地模拟分开 | 在独立工作区发现 Codex 的 gpt-6-luna，创建会话核对模型，通过 Rover PTY 调用 Codex 只读临时任务并核对固定回执。审批、问题和断线注入使用测试夹具 |
| 自动化 | 内置浏览器和自动化授权隔离 | Linux 验证 Browser Use、逐次审批、热切换和回滚。手动浏览不会向 Agent 授权。Computer Use 仍限 Linux 可访问性后端 |

## 自动化验收记录

- 前端协议与生产构建通过，28 项单元测试通过。空目录仅带包清单、锁文件与 vendor，使用本机已缓存的第三方依赖执行离线 npm ci 成功。
- 文档集成与轻量回退在 Chromium 1366、390、320 px 通过。覆盖直接在首个正在编辑的单元格按 Ctrl+S、窄屏标签切换、草稿和同名冲突。工作台与模型交互另覆盖 768 px。
- 时间线压力测试使用 10,001 条消息。1366 px 首次渲染 4,054 ms，390 px 为 5,029 ms。各 20 次更新中滚动位置漂移均为 0，更新耗时中位数分别为 129.5 和 148 ms。同机有其他编译任务，不能将此结果用作独占环境的性能基线。首屏渲染仍有优化空间。
- Go 静态检查与 14 个有测试的包通过竞态检测。Rust 引擎 4 项、原生端 17 项通过。Go 与 Rust 的 WebRTC 互通另行启用后通过。原生端的两处 rustls ring 提供程序调用仍有弃用警告，本轮没有切换 TLS 提供程序。

## 候选包实测

本地目录为 `releases/local-20261220-rc/`，已提供 SHA256SUMS.txt、第三方许可与 evidence 下的截图、测试输出。包及测试产物在 Git 忽略目录。

| 产物 | 结果 | SHA-256 |
| --- | --- | --- |
| Linux x86_64 AppImage | 使用空 PATH 核对三个程序，构建号 1797701751002。在隔离的 Wayland 会话实测旧服务切换、客户端重连、Rust 引擎启动与 Browser Use 截图。包内 proverd 通过四种宽度的 Agent 测试以及三种宽度的文档测试 | `33cb205e78dca26e1b5999b199de76433e28c64ce90497e9d8d3375fe2f999ec` |
| Android 通用 APK | v2 签名与上次本地包证书一致，16 KiB 对齐通过。解包比对 ARM64、x86_64 原生库的 .text 和 .rodata 与新构建完全相同 | `e753cc54bfdbc3da90a68bc88db1f6677e901255c046e70d9cf7635f17558545` |

Android 16 x86_64 独立模拟器完成安装与冷启动。系统服务首次启动时出现无响应提示，待其恢复后重测。软键盘显示时返回键仅收起键盘，弹窗内 BACK、ESCAPE、BACK 三轮均保留应用，回到主页后系统正常接管返回。未在 ARM64 实机上运行。Linux 首次桌面切换探测超时，延长观察时间后通过。隔离桌面记录了 GTK、AT-SPI 和 portal 警告。

本轮覆盖正常功能、权限边界、依赖归档及数据保护回归。不包含渗透测试、未知漏洞挖掘或零漏洞保证。

## 兼容与回滚

1. 先升级主机再升级配对设备。旧后台在有受保护的工作时继续运行。旧主机不支持 `fs.createFile` 时先下载副本，等待升级，不回退到覆盖写入。新主机只允许无版本客户端新建文件。
2. 切换版本前导出未保存的工作，尤其是图片、HTML 和表格。大文件可能只能保留在客户端内存。回退前确认已经结束交互终端或保留旧进程。继续使用原设备身份和配置目录。
3. 旧版编辑器不会解释图片或表格草稿。专业组件单独回退及支持的格式见[工作区说明](workspace-documents.md)。文件限制为 10 MiB，公式不重算，复杂工作簿优先另存。部分 1.1.0 扩展内部按钮仅提供中文。

## 可重复检查

从根目录执行，浏览器脚本使用隔离路径。PLAYWRIGHT_PATH 指向安装了 Chromium 的 Playwright 包，EXCELJS 指向测试用 ExcelJS，PROVERD 使用本次构建的服务。不要将测试服务指向真实数据目录。

```sh
npm run design:check
npm ci
npm ci --prefix apps/native
node scripts/check-versions.mjs
npm run protocol:check
npm --prefix apps/web test
npm --prefix apps/web run build
(cd apps/daemon && go vet ./... && go test -race -count=1 -p 3 ./...)
(cd apps/engine && cargo test --locked)
(cd apps/native/src-tauri && cargo test --locked)
(cd apps/daemon && PRISM_TEST_NATIVE=1 go test -count=1 -run TestNativeInterop ./internal/p2p)
node scripts/workbench-browser.mjs
node scripts/agents-browser.mjs
node scripts/editor-host-browser.mjs
node scripts/documents-browser.mjs
node scripts/extensions-browser.mjs
node scripts/timeline-browser.mjs
node scripts/timeline-stress.mjs
```

## 尚需平台签收

- Windows 与 macOS 安装、原生对话框、退出后台、权限切换和跨版本升级。分别在实际系统上验证打包和签名。
- Android 真机文档提供程序、休眠恢复、摄像头扫码、蜂窝网络切换、与桌面同时接管及撤销。Android 文档 URI 写入不保证桌面式原子替换。
- 使用 Microsoft Excel 实测含图表、公式、合并和格式的业务工作簿。视频编解码依赖系统。Computer Use 在实际桌面授权、暂停和撤销仍需实机复核。
- 确定正式版本号及签名配置后，按 [构建说明](build-guide.md) 对目标平台运行手动发布流程并复核包摘要。
