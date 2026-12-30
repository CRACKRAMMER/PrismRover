# PrismRover 工作台 P0–P3 验收记录

[打开实测图册](index.html#chat-reply) · [设计约定](README.md) · [设置](settings.md) · [编排](orchestration.md) · [A01–A20 验收标准](delivery.md)

**本地构建 0.2.0**　应用源码 `434bc3b70e36`，主机构建号 `1798596193000`。上述两个包的全栈验收用例对应 `4795f5667bef`。后续 macOS 签名配置只影响 Mac 构建。此次交付覆盖 Linux x86_64 AppImage 与 Android 通用 APK。保留原版本号，不发 GitHub Release。

## 先试这四件事

1. **写一半再离开。** 打开项目，写一条带文件的草稿，进入「设置 → 总用量」，再返回会话。正文、引用顺序和原来的工作对象应保持不变。也可在空白输入框选择 `/usage`，只打开记录页，不创建会话、不调用模型。
2. **审查一次修改。** 收起右栏，顶部只留总览和面板开关等会话操作。回复下方显示当轮实际文件变化。点「审查」看当轮修改，点「总览」可以看工作区差异、打开文件、终端和浏览器。
3. **切换一次模型。** 悬停打开下一级，观察对号仍留在生效值上。通过最后一级确认切换。在「设置 → 模型与 API」管理自定义模型 ID。
4. **从编排里新建。** 做固定步骤的周报选「工作流」。要让多个助手分工解决一个目标选「Swarm」。浏览模板和编辑草稿不会开始执行。运行记录可以回到具体等待步骤。

![会话、折叠活动与文件审查入口](verified/chat-reply.png)

## 交付范围

| 阶段 | 用户可见变化 | 实现入口 |
|---|---|---|
| P0 | 纵向侧栏、会话总览和统一返回路径。移除右栏收起时复现的整排查找、接续、终端、更改、文件和浏览器按钮。总用量归入设置，会话保留当前额度提示。 | [导航](../../apps/web/src/store/navigation.logic.ts) · [总览](../../apps/web/src/components/canvas/WorkspaceOverview.tsx) · [命令处理](../../apps/web/src/components/canvas/usageCommand.logic.ts) |
| P1 | 设置全页显示，左侧三组 12 页，手机使用目录。搜索直达字段，保存失败和并发冲突保留输入。对话区区分执行过程、正文、问题和审查，展示回复操作。 | [设置框架](../../apps/web/src/components/modals/SettingsFrame.tsx) · [用量](../../apps/web/src/components/workspaces/UsageWorkspace.tsx) · [模型选择](../../apps/web/src/components/ui/ModelPicker.tsx) |
| P2 | 编排提供工作流、Swarm、定时和自动触发入口。共享运行记录，保留权限、预算、版本确认和独立的结果采纳。 | [运行记录](../../apps/web/src/components/automation/RunHistory.tsx) · [工作流](../../apps/web/src/components/automation/WorkflowDesigner.tsx) · [团队](../../apps/web/src/components/workspaces/SwarmEditor.tsx) |
| P3 | 手机返回、触摸、键盘、缩放、深色、对比度检查，原生托盘、选取文件与配对主机接续。 | [桌面烟测](../../scripts/smoke-desktop.py) · [Android 烟测](../../scripts/smoke-android.py) · [构建指南](../build-guide.md) |

### 桌面与手机

| 原生桌面设置 | 深色用量页 |
|---|---|
| ![WebKitGTK 设置中心](verified/desktop-general.png) | ![按模型分组的总用量](verified/used-ledger.png) |

| 移动设置目录 | 回答问题 | 文件审查 |
|---|---|---|
| ![手机设置](verified/mobile-settings.png) | ![手机问题](verified/mobile-question.png) | ![手机文件审查](verified/mobile-review.png) |

[提问和草稿](index.html#chat-ask) · [切换模型](index.html#pick-other) · [新建编排](index.html#auto-new) · [工作流画布](index.html#flow-template) · [Swarm 预算](index.html#auto-swarm)

图册前 11 张是实际程序运行截图，包含生产前端、打包后的 WebKitGTK 窗口和 Android 模拟器。数据由临时主机、假模型和测试仓库生成，图中回复里的金额、用量和测试数量仅为示例。后 30 张是保留的设计稿，另有 4 张改版前截图可切换比较。

## 这轮专门回归的故障

| 现象 | 处理和验证 |
|---|---|
| 收起侧栏后旧工具排又出现，多个界面都有用量入口 | 统一由总览和设置路由分发。覆盖原有键位、侧栏收放、历史入口和工作台返回。 |
| 输入 `/usage` 命中帮助文字含 usage 的 `/status`，或选择本地命令后发给模型 | 精确命令优先。显式选择才消费补全。带附件的草稿、含有命令的句子和自定义前缀单独处理。新聊天、普通会话和 Rover 都检查请求数和会话数。 |
| 主机先推送队首、后送达发送回执，按 `Alt+↑` 编辑再按回车偶发无效 | 分别跟踪原发送与原地保存。修复前拦住原回执，复现旧文本 15 秒不变，再验证倒序释放、连按回车只保存一次、草稿恢复和跨设备冲突。常规和延迟回执各重复 25 次，见 [43](../../e2e/fullstack/43-workbench-shortcuts.spec.ts)。 |
| 预览模型时误判为已切换，窄屏多列相互挤压 | 浏览路径与提交值分离，按空间选择分列或逐级返回。检查斜向移动、键盘、触屏和不同字体比例。 |
| 设置分类跳转覆盖草稿、过期设置或编辑对象 | 保留进入前的位置和编辑版本。离开、取消和保存冲突分别测试。检查主机切换、授权变化和插件停用。 |
| 并发启动辅助进程后，保存的 MCP 偶发消失 | 在 Apple Silicon 测试中，拒绝过期写入后立即打开注册表有一次读不到原服务。用重复的文件描述符在本地稳定复现相同断言。MCP 和模型配置在[事务结束时显式解锁](../../crates/rover-agent/src/settings_lock.rs)，不等辅助进程释放继承的描述符。保留实际争用时的拒写，拒绝通过符号链接取得锁。[设置回归](../../e2e/fullstack/92-mcp-settings.spec.ts)用第二个进程实际持锁，验证错误提示、释放后刷新、修订号不变和私密值不回传。三条用例连续跑三轮，9 次均通过。5 项锁与持久化测试在 Rust 1.93.1 和 1.101.0 下各并发执行 100 轮，全部通过。
| 并发操作可能让已确认的执行基线失效 | 执行前重新校验工作树、快照、配置版本和接收者。覆盖等待中的配置替换、授权撤销和多方重复确认。 |
| 并发更新模型配置时，定时任务编辑器可能在旧配置名下显示「确认当前目标」 | 主机从同一次读取生成执行目标校验值和界面版本。会话、工作树、模型配置、实例或权限对不上就禁止确认，保存前再校验。旧版主机缺少版本信息时也禁止确认。固定延迟配置列表后先复现，再验证恢复、重新确认、零误写和零模型请求。两条[定时任务回归](../../e2e/fullstack/130-automation-drafts.spec.ts)各重复 25 次。 |
| Android 撤权烟测偶发等不到新的审批 | 在临时主机看到 WSS 握手超时，审批尚未发出。把测试驱动的握手、收发和关闭放入同一个事件循环，保留证书校验，连接异常立即报告。对照跑 160 次配对与撤销，再用入库代码跑 100 次。撤销前后分别提交审批，共 520 次请求。新增[连接生命周期和提前失败回归](../../e2e/android/owner_rpc_test.py)。 |
| Android 验收脚本在启动后等不到应用前台 | 原签名 APK 首轮超时，系统窗口记录显示 Home 键的异步切换抢走焦点。独立复现 9 次中 1 次。改为显式等待桌面启动成功，9 次都保持前台。模拟器首次进入系统桌面时，最多尝试 3 次，未就绪就停止，安装和业务操作均不重试。新增 [启动顺序与超时回归](../../scripts/native-isolation.test.mjs)，重跑完整流程。 |
| 新版 Clippy 拒绝旧写法 | 保留最低版本兼容，改用定长切片、条件匹配和原子预算扣减。新增 [OpenSSH 主机记录](../../crates/rover-ssh/src/known_hosts.rs) 与 [8 路插件预算争用](../../crates/rover-agent/src/manager/extensions.rs) 回归。 |
| Windows 路径与 Git 操作 | Git for Windows 会拒绝一部分带设备前缀的本地目录。[仅转换传给 Git 的参数](../../crates/rover-git/src/git_path.rs)，内部仍然用规范路径校验。临时仓库覆盖中文、空格、保留设备名、目录替换、子工作树、提交和恢复。 |
| 编辑文件后误报检出目录被替换 | 在 Windows 兼容环境里，增删子项后三次读到不同的目录创建时间，物理目录没有更换。Windows 上的[检出校验](../../crates/rover-git/src/manager/checkout_binding.rs)改用[卷号和完整文件 ID](https://learn.microsoft.com/en-us/windows/win32/api/winbase/ns-winbase-file_id_info)。**此前使用时间戳绑定的 Windows 待执行操作可能需要重新确认**。无法核对物理目录时继续禁止自动写入。 |
| 目录监听线程在 Windows 退出 | 将文件通知库从 7.0.0 升至 8.2.2，增加[连续短文件名和中文文件名回归](../../crates/rover-git/src/fs.rs)，验证后续文件通知仍能到达。监听测试先收到源目录的探针事件，再写入顶层和嵌套的 `target`，逐批检查上报的相对路径，直到收到 `src/main.rs` 的真实改动。 |
| 初始化命令退出后子进程仍在写入 | 在改动前用[主机审批端到端测试](../../e2e/fullstack/60-automation-authority.spec.ts)复现，修复后连续三轮通过。命令完成、取消或超时均由[进程所有者](../../crates/rover-platform/src/process.rs)终止同组助手。测试同时验证配对控制端无法替主机授权。 |
| Linux 归档工具冷启动使整组测试提前退出 | [包验证回归](../../scripts/native-isolation.test.mjs)为每个异常包单独建目录，按步骤限时并核对具体失败原因。Debian 和 AppImage 均验证缺失、无执行权、软链接、替换内容四种异常。给 `tar` 和 `objcopy` 分别注入启动延迟后，旧检查均超时，新检查按预期拦截全部八种异常。 |
| Apple Silicon 的 DMG 可挂载，`codesign` 仍报告缺少资源清单 | [首次复验](https://github.com/CRACKRAMMER/PrismRover/actions/runs/52665042674)定位到链接器只签了可执行文件。通过 [macOS 配置](../../apps/native/src-tauri/tauri.macos.conf.json)启用 [Tauri 临时签名](https://v2.tauri.app/distribute/sign/macos/#ad-hoc-signing)，打包前先签辅助程序，再封装整个应用。[原生包校验](../../scripts/smoke-macos-app.sh)严格检查挂载后的应用、`CodeResources` 和三个辅助程序。Intel 和 Apple Silicon 任一清单缺失、空白、被软链接替换，或签名无效均不启动。[离线回归](../../scripts/native-isolation.test.mjs)覆盖上述路径。 |
| 清理预览遇到非标准文件名 | [文件名回归](../../crates/rover-git/src/space_cleanup/scan_tests.rs)覆盖反斜线、换行和非法 UTF-8。在不允许创建非法文件名的卷上，仍通过临时 Git 索引注入原始字节，验证预览和执行都拒绝清理，保留原文件。 |
| 隔离桌面首帧没有窗口 | [虚拟显示测试](../../scripts/verify-automation-v2.mjs)让 GTK 应用在首帧之后才显示。在同一隔离显示器上重新取景，按标题确认目标窗口，只点击一次，并核对 GTK 的点击回执。 |
| macOS 临时目录别名和 Windows 文本换行 | 隔离测试目录先取物理路径。逐字节核对 LF 的用例只在临时 Git 仓库里指定换行规则。临时目录指向软链接、Git 默认自动转换换行的环境通过 531 项测试。 |
| CI 浏览器提前退出却报等待超时 | [启动检查](../../apps/engine/src/browser.rs)区分提前退出和超时，保留浏览器沙箱，分别用系统 Chrome 和 Playwright Chromium 走完浏览器控制、权限撤销及虚拟桌面操作。 |
| Android 冷启动配对等待超时 | [配对脚本](../../scripts/smoke-android.py)确认完整输入，等待 Android 显示审批界面后核对主机设备尾号，只批准一次。额外验证错误指纹拒绝后可在重启客户端时通过回车提交同一份有效邀请。另支持[原地升级测试](../../e2e/README.md#upgrade-an-installed-release)。 |
| 发出终止请求后，仍运行的终端提前消失 | 在 [E2E](../../e2e/fullstack/22-terminal-control.spec.ts) 中让真实 shell 接收信号后继续运行，复现旧界面立即丢失终端。[等待主机确认退出](../../apps/web/src/store/terminalStop.logic.ts)期间保留终端并阻止重复请求。退出时按最新的固定偏好收起标签或保留日志。5 秒仍未确认时显示提示，保留手动重试。覆盖延迟退出、等待中固定和超时，另单独连续运行 3 轮，9 次通过。 |
| Intel Mac 偶发终端清理断言失败 | [原测试](../../crates/rover-agent/src/manager.rs)固定等 120 毫秒就检查活动进程数。在本地临时延迟 320 毫秒复现。改为等待退出完成通知，最多等 5 秒，再一起核对状态和活动数量。移除故障注入后，用两个 Rust 版本各连续验证 100 次。 |
| 重新选择当前会话后，快捷键打开的模型列表偶发消失 | 终端修复后的一轮全量测试中[模型目录隔离](../../e2e/fullstack/52-catalog-isolation.spec.ts)有 1 项失败。重新选择当前会话会让编辑器在下一帧抢回焦点，关闭刚打开的菜单。[输入框](../../apps/web/src/components/canvas/PromptInput.tsx)改为同步恢复焦点与光标。[固定操作顺序的回归](../../e2e/fullstack/44-picker-keys.spec.ts)在同一帧点选会话和按下快捷键，确认下一帧焦点仍在生效模型上，返回后能在原草稿末尾继续输入。修复前稳定复现，修复后与原用例各单独验证 10 次，再重跑完整测试。另在 AppImage 的 WebKitGTK 窗口里模拟组合键，连续 5 次核对 3 帧后菜单可见且焦点仍在其中。 |
| 定时任务校验恢复时，远端测试偶发找不到「重试」 | 用真实主机和隔离网络复现。测试在点击前解除故障，迟到的 `cache_refresh` 触发一次只读校验，界面已进入「确认当前目标」。[分别控制恢复顺序](../../e2e/fullstack/130-automation-drafts.spec.ts)，覆盖用户先重试、缓存通知先到和旧标签迟到。三种场景各验证 16 次。任何路径在用户确认前都不允许保存或调用模型。 |
| 重建期间临时预览缺失样式 | 并行构建替换了预览正在使用的 CSS，导致一次专项测试未加载编辑器。固定构建完成后再启动测试，每份预览在测试期间独占对应的构建目录。上面的 48 次专项检查和下面的三轮完整验收均使用固定产物。 |

## 验收结果

| 检查 | 结果与边界 |
|---|---|
| 协议与架构 | 276 个 RPC 分为 77 个配对可读、99 个控制、100 个主机专属，43 种事件。6 条检出保护路径。12 个 PrismDesign 1.1.0 归档校验通过。SDK、打包脚本和隔离设施的 25 项单测及平台检查均通过。 |
| Rust | 工作区 531 项，Tauri 28 项。另由 [WebRTC 专用脚本](../../scripts/smoke-rtc.py) 在隔离主机执行 `rtc::native_interop`。Rust 1.93.1 和 1.101.0 各完成一次。工作区和原生端在 1.93.1、1.100.1、1.101.0 均通过严格 Clippy。 |
| Web | TypeScript、生产构建、122 个测试文件共 550 项 Vitest。设置布局共 408 次检查，12 页 × 17 档宽度 × 两种场景。英文浅色鼠标与中文深色触屏分别覆盖 320–1920 像素。另从 Git 提交导出干净源码，复用离线依赖独立重建。独立构建的 Web 产物与当前工作区逐字节一致。两份源码都通过了 550 项 Vitest 和 453 项端到端测试，逐项核对了测试标识。 |
| 补充走查 | 在 11 种低高度窗口检查设置页滚动末端，逐一核对 12 页、两种语言、折叠与展开状态，共 528 组。折叠时检查展开入口，展开后检查最后一个可见控件。模型高级设置另加[横竖屏命中回归](../../e2e/fullstack/132-settings-layout.spec.ts)。20 像素大字下，鼠标与触摸各检查 10 种矮窗口的聊天和模型菜单。另用 axe 检查 21 个界面状态，未检出违规。补充走查在本地验收环境运行，不计入下方的仓库 E2E 数量。 |
| UI 与全栈 | UI 与主机共 453 项通过，0 失败，0 跳过，未重试。其中 3 项为 UI 测试组，450 项为全栈用例。本轮在 `61e0b1b` 基础上新增 13 个全栈测试文件，更新 44 个已有文件。Playwright 加载生产前端和本次构建的 Rust 主机，独立回环端口、临时仓库、本地模型夹具。 |
| BI | 23 项契约测试通过。使用真实 CLI、临时 BI 宿主和本地服务夹具，覆盖图表引用、页级读取、审批、变更、导出和断点恢复。普通版不捆绑独立的 BI 生产服务。 |
| 升级与辅助程序 | 从上次 AppImage 的主机切换到本次主机，验证活动终端、模型执行、问题、审批、拒绝和定时任务保护。空 PATH 启动、独占控制、浏览器与隔离桌面操作、回放与断开恢复通过。 |
| 原生 Linux | AppImage 实际启动 WebKitGTK。核对启动器、图标、3 个辅助程序的代码和只读数据，内嵌 141 个本次 JS/CSS 文件名，桌面前端目录与测试构建逐字节一致。KWin Wayland 窗口最大化、托盘恢复与 8 项待办同步、工作保护、XDG 文件与快捷键门户、SSH、Secret Service 失效处理和 WSS 指纹校验通过。另用 AT-SPI 找到 12 项设置并实际打开总用量。 |
| Android | Android 16 x86_64 模拟器，回环直连临时主机。在全新模拟器中安装与交付文件一致的原签名 APK，29 项检查全部通过。另用一次性测试证书签名的副本，重复相同的 29 项检查，再验证 Keystore 异常保护、初次密钥、后台服务和重置，共通过 33 项。两轮均覆盖允许与拒绝通知的路径，检查中文输入、流式 Markdown、重编辑、`/usage`、`/grill-me`、审批与文件审查、BI 共享、轮转、终端键条、盲唤醒和权限撤销。4 个 ABI 比对编译产物、原生代码段与资源，64 位库通过 16 KB 对齐检查，签名证书与上一版一致。移走构建目录的旧 APK 后重新打包，核对新索引与全部前端资源。另用 12 月 26 日的本地签名 APK 原地升级至此次版本，4 项检查通过，核对配对设备身份、控制权限、会话列表和同名会话的草稿隔离。升级期间未发起模型请求。 |
| 图册 | 在 320、390、861 和 1360 像素宽度下，逐张检查 45 张图。验证窄屏目录、翻页、原图和旧版对照。 |

### 性能与长时间运行

在同一台 Linux 测试机上做了 50 次终端重新连接和任务取消。采样时始终只有一个窗口和一条主连接，退出后测试确认没有遗留子进程。并行启动空闲和活动两台临时主机，各观察 30 分钟，每台采样 61 次。空闲主机的文件描述符保持 26 个，运行终端的主机保持 31 个。空闲主机 RSS 从 31,440 KiB 降至 27,832 KiB，活动主机从 32,872 KiB 降至 29,264 KiB。解除防休眠后，终端仍在运行，测试总线上的防休眠请求数归零。

每个宽度预热后各跑 5 轮，每轮加载 10,000 条事件、250 轮对话并持续更新 60 秒。时延取各轮 P95 的最大值。两种宽度下，时间线同时挂载的对话轮次最多为 10。读数来自本机 Chromium 与本地测试数据，390 px 代表手机宽度，不代表手机芯片上的运行时间。

| 视口 | 末尾更新到绘制 | 输入到绘制 | 阅读历史时更新到绘制 | 最大阅读偏移 |
|---|---:|---:|---:|---:|
| 1366 px | 33.7 ms | 32.2 ms | 25.6 ms | 0 px |
| 390 px | 33.9 ms | 32.5 ms | 25.5 ms | 0 px |

## 场景索引

编号沿用 [A01–A20](delivery.md)。下表链接代表性测试。对照 Playwright 的 JUnit 报告，20 行中引用的 63 个 UI 与全栈测试文件都实际运行，去重后共 224 项，计入上述 453 项。手机和桌面原生流程另由上方脚本验证。

| 编号 | 场景 | 检查重点 | 代表性测试 |
|---|---|---|---|
| A01 | 冷启动、重连和空白草稿 | 首次发送才建立会话。主机断线时保留草稿。独立开发入口不依赖模型。 | [01](../../e2e/fullstack/01-auth-and-reconnect.spec.ts) · [116](../../e2e/fullstack/116-unassigned-drafts.spec.ts) · [119](../../e2e/fullstack/119-starter-focus.spec.ts) · [启动](../../scripts/startup-browser.mjs) |
| A02 | 侧栏、总览和右栏 | 旧工具排从渲染路径移除。同一对象只开一个标签。锁定和临时借宽分开恢复。 | [41](../../e2e/fullstack/41-workspace-overview.spec.ts) · [59](../../e2e/fullstack/59-workspace-tabs.spec.ts) · [131](../../e2e/fullstack/131-workspace-layout.spec.ts) |
| A03 | 终端接续 | 检查权限、原生身份和忙碌状态。主机再验轮次和接收者。失败时保留历史。 | [49](../../e2e/fullstack/49-runtime-guard.spec.ts) · [40](../../e2e/fullstack/40-native-lineage.spec.ts) · [85](../../e2e/fullstack/85-handoff.spec.ts) |
| A04 | 总用量入口 | 菜单、组合键、指令统一到设置。编辑区内保留原文件快捷键。未发送消息及其引用保留原位。 | [123](../../e2e/fullstack/123-settings-directory.spec.ts) · [13](../../e2e/fullstack/13-ux-redesign-utility-model-and-usage.spec.ts) · [43](../../e2e/fullstack/43-workbench-shortcuts.spec.ts) |
| A05 | 用量与预算 | 查看分组和价格状态。加载失败可重试。过期预算不能覆盖新值。 | [47](../../e2e/fullstack/47-usage-ledger.spec.ts) · [122](../../e2e/fullstack/122-settings-ownership.spec.ts) |
| A06 | 切主机和权限变化 | 迟到的请求不能把前一台主机的目录、草稿或授权写回当前页。 | [34](../../e2e/fullstack/34-private-catalog.spec.ts) · [82](../../e2e/fullstack/82-host-continuity.spec.ts) · [128](../../e2e/fullstack/128-extension-settings.spec.ts) |
| A07 | 设置表单 | 按别名定位、修改、取消、离开和返回。并发修改后提示重载，防止覆盖。 | [123](../../e2e/fullstack/123-settings-directory.spec.ts) · [126](../../e2e/fullstack/126-session-settings.spec.ts) · [127](../../e2e/fullstack/127-assistant-settings.spec.ts) |
| A08 | 外观和工坊 | 七套设计语言预览、应用、撤销，校验非法和超限输入。检查深浅色、下拉控件和窄屏。 | [134](../../e2e/fullstack/134-appearance-workshop.spec.ts) · [132](../../e2e/fullstack/132-settings-layout.spec.ts) |
| A09 | 选择助手、模型和思考强度 | 悬停与生效值分开。键盘和触摸都能逐级返回。自定义 ID 在模型设置维护。 | [44](../../e2e/fullstack/44-picker-keys.spec.ts) · [98](../../e2e/fullstack/98-workbench-size.spec.ts) |
| A10 | 输入与引用 | 中文组合输入和列表退格不会误发送，命令补全与普通正文分开，附件保留顺序。 | [07](../../e2e/fullstack/07-agents-catalog-and-grill-me.spec.ts) · [17](../../e2e/fullstack/17-composer-references.spec.ts) · [123](../../e2e/fullstack/123-settings-directory.spec.ts) |
| A11 | 阅读和消息操作 | 活动与正文分开，保留滚动位置。支持复制、重新编辑、从当前消息分支和当轮审查。 | [57](../../e2e/fullstack/57-codex-activity.spec.ts) · [58](../../e2e/fullstack/58-reading-return.spec.ts) · [120](../../e2e/fullstack/120-timeline-lifetime.spec.ts) · [129](../../e2e/fullstack/129-conversation-flow.spec.ts) |
| A12 | 委派与待处理 | 请求返回来源会话。按请求保留答案草稿，跳过问题不授权，重复回执不重复执行。 | [81](../../e2e/fullstack/81-delegation-recovery.spec.ts) · [94](../../e2e/fullstack/94-delegation-replay.spec.ts) · [97](../../e2e/fullstack/97-pending-refresh.spec.ts) · [104](../../e2e/fullstack/104-decision-recovery.spec.ts) · [108](../../e2e/fullstack/108-decision-receipts.spec.ts) |
| A13 | 排队、引导与会话管理 | 引导不可用可排队。回执乱序时可原地编辑，保留独立草稿。撤回与消费竞态受保护。未执行队列阻止归档和移入回收站。 | [35](../../e2e/fullstack/35-lifecycle.spec.ts) · [36](../../e2e/fullstack/36-queue-authorization.spec.ts) · [37](../../e2e/fullstack/37-steering.spec.ts) · [43](../../e2e/fullstack/43-workbench-shortcuts.spec.ts) · [84](../../e2e/fullstack/84-withdraw-race.spec.ts) |
| A14 | 文件审查和采纳 | 区分当前回复与整个工作区，校验改动版本。冲突、拒绝或取消均不自动覆盖。 | [21](../../e2e/fullstack/21-inline-review.spec.ts) · [29](../../e2e/fullstack/29-delivery.spec.ts) · [38](../../e2e/fullstack/38-snapshot-races.spec.ts) · [66](../../e2e/fullstack/66-reviewed-commit.spec.ts) |
| A15 | 工作流 | 列表和画布编辑同一份草稿。保存与启动分开。等待和产物能追溯到运行记录。 | [19](../../e2e/fullstack/19-workflows.spec.ts) · [30](../../e2e/fullstack/30-graph.spec.ts) · [95](../../e2e/fullstack/95-workflow-artifacts.spec.ts) · [99](../../e2e/fullstack/99-workflow-start.spec.ts) · [100](../../e2e/fullstack/100-workflow-inbox.spec.ts) · [124](../../e2e/fullstack/124-orchestration-home.spec.ts) · [125](../../e2e/fullstack/125-design-drafts.spec.ts) |
| A16 | Swarm 和并行结果 | 明确成员、隔离、基线和预算。确认前后分别校验，审查后再采纳。 | [79](../../e2e/fullstack/79-swarm-navigation.spec.ts) · [80](../../e2e/fullstack/80-parallel-composer.spec.ts) · [125](../../e2e/fullstack/125-design-drafts.spec.ts) · [29](../../e2e/fullstack/29-delivery.spec.ts) |
| A17 | 主机权限 | 配对设备不能编辑长期自动化、授权初始化脚本或搜索导入外部历史。控制设备可按权限暂停和停止。 | [60](../../e2e/fullstack/60-automation-authority.spec.ts) · [61](../../e2e/fullstack/61-triggers.spec.ts) · [114](../../e2e/fullstack/114-cli-history.spec.ts) · [130](../../e2e/fullstack/130-automation-drafts.spec.ts) |
| A18 | 插件和 BI | 验证启停、权限变化、图表引用、专业布局与原稿保护。见上方 BI 契约测试。 | [28](../../e2e/fullstack/28-plugins.spec.ts) · [70](../../e2e/fullstack/70-shared-chart.spec.ts) · [131](../../e2e/fullstack/131-workspace-layout.spec.ts) · [看板](../../e2e/bi/board.spec.ts) · [周报](../../e2e/bi/weekly.spec.ts) |
| A19 | 终端和服务 | 区分关闭视图、请求终止和进程已退出。等待时可以固定日志，超时后可手动重试。预览按实际对象打开。 | [22](../../e2e/fullstack/22-terminal-control.spec.ts) · [33](../../e2e/fullstack/33-ports.spec.ts) · [54](../../e2e/fullstack/54-terminal-lifetime.spec.ts) · [59](../../e2e/fullstack/59-workspace-tabs.spec.ts) |
| A20 | 跨端布局与辅助功能 | 窄屏、缩放、中英文、触摸与键盘。验证可访问名称、焦点和颜色对比度。 | [71](../../e2e/fullstack/71-mobile-drawer.spec.ts) · [98](../../e2e/fullstack/98-workbench-size.spec.ts) · [101](../../e2e/fullstack/101-workbench-zoom.spec.ts) · [132](../../e2e/fullstack/132-settings-layout.spec.ts) · [133](../../e2e/fullstack/133-workbench-accessibility.spec.ts) |

## 如何复验

在验收提交 `4795f5667bef` 上，用干净的临时配置、配对夹具和仅回环网络运行。依赖、浏览器和离线构建缓存应在测试前准备。基础命令见 [AGENTS.md](../../AGENTS.md)，具体隔离方法见 [E2E 说明](../../e2e/README.md)。测试使用独立端口和临时项目，不连接个人主机、账户或付费模型。

```bash
npm run protocol:check
npm run e2e:check
npm run design:check
npm run invariants:check
cargo clippy --workspace --all-targets --locked -- -D warnings
cargo test --workspace --locked
cargo clippy --manifest-path apps/native/src-tauri/Cargo.toml --all-targets --locked -- -D warnings
cargo test --manifest-path apps/native/src-tauri/Cargo.toml --locked
python3 scripts/smoke-rtc.py
npm --prefix apps/web run typecheck
npm --prefix apps/web run test

# 为桌面包和待验收主机使用同一时间戳及提交标识
build_ref=434bc3b70e36
export SOURCE_DATE_EPOCH="$(git log -1 --format=%ct "$build_ref")"
export ROVER_BUILD="${SOURCE_DATE_EPOCH}000" PROVER_COMMIT="$(git rev-parse --short=7 "$build_ref")"
cargo build --release --locked --bin proverd
(cd apps/native && node sidecars.mjs)
npm --prefix apps/web run build
export PROVERD="$PWD/target/release/proverd"
npm run test:e2e
npm run test:bi
npm run test:timeline -- --soak
PRISM_TEST_PYTHON=/usr/bin/python3 PRISM_SOAK=1 npm run test:stability
```

只复查本轮的终端、焦点与定时任务问题时，保留同样的临时环境与 `PROVERD`，可在仓库根目录单独运行下列用例。三条命令都使用固定次数重复执行，任何一次失败都会保留失败结果。

```bash
node_modules/.bin/playwright test -c e2e/playwright.config.ts 22-terminal-control \
  --workers=1 -g 'independent handoff' --repeat-each=3 --timeout 30000 --reporter=line
node_modules/.bin/playwright test -c e2e/playwright.config.ts 44-picker-keys 52-catalog-isolation \
  --workers=1 -g 'reselecting a session|CLI discovery never' --repeat-each=10 --timeout 30000 --reporter=line
node_modules/.bin/playwright test -c e2e/playwright.config.ts 130-automation-drafts \
  --workers=2 -g 'rotated profile|delayed catalog notification|fresh schedule review' \
  --repeat-each=16 --timeout 48000 --reporter=line
```

有可执行的前一版主机时，用 [升级脚本](../../scripts/upgrade-engine.mjs) 在临时目录验证保护运行中工作和空闲接续。Linux 原生包与 Android 测试签名的步骤见[构建指南](../build-guide.md#3-native-packages-desktop--android)。运行 Android 测试只使用可清空的专用模拟器。

## 本地交付

| 文件 | 字节 | SHA-256 |
|---|---:|---|
| `PrismRover-0.2.0-linux-x86_64.AppImage` | 147,278,328 | `ac2fb39c032dba1a5421a93637652c7bec0bcb5c4075d8c3f113c2a3191badbb` |
| `PrismRover-0.2.0-android-universal.apk` | 127,122,089 | `5c6b2d90763d4a5eb5ef1961dc8983eaf5241e8fe8285aebe1b669b857c95655` |

两个文件直接保存在本地 `releases/`。在该目录运行 `sha256sum -c SHA256SUMS.txt` 复核。保留原有其他平台文件，安装包和签名材料没有加入 Git。

### 交付包联测

从上述 AppImage 直接解出 `proverd`、`prover` 和 `rover-engine`，逐一比对代码段、只读数据和重定位后只读数据。用包内主机再跑一轮 453 项端到端测试。逐一比对工作区、干净源码与包内主机的用例标识，三轮一致，各 453 项通过，0 失败、0 跳过、0 重试。包内主机和引擎另行通过浏览器操作、隔离桌面点击和运行中升级检查。

在全新 Android 16 模拟器上安装上述签名 APK，直接连接从 AppImage 解出的主机。29 项检查全部通过，包含正确和错误的证书指纹、同名会话草稿、中文输入、指令、文件审查、审批、终端、通知拒绝与实时撤权。Keystore 故障注入另用一次性签名的应用副本和同签名的[独立测试探针](../../scripts/smoke-android-vault.sh)，不对交付 APK 注入故障。

[提交 2ffdd20 的 CI](https://github.com/CRACKRAMMER/PrismRover/actions/runs/52665034218)在 GitHub 的隔离运行器上通过了 Linux WebKitGTK 和 Android 15 模拟器检查，同时暴露了上文的定时任务测试时序问题。修复后[提交 631e352 的四组 CI](https://github.com/CRACKRAMMER/PrismRover/actions/runs/52671311986)全部通过，包含 453 项 UI 与全栈测试。平台验证包与本地交付包分别构建，后续运行见[主分支 CI](https://github.com/CRACKRAMMER/PrismRover/actions/workflows/ci.yml?query=branch%3Amain)。

### 验收边界

- Linux 检查使用 Xvfb 和独立的 KWin 虚拟 Wayland 会话，验证程序与系统接口。另一次测试仅映射当前用户，`secret-tool` 属主显示为 UID 65534，应用拒绝使用该工具。保留系统属主映射后在独立的临时钥匙环和私有 D-Bus 下验证读写、重启和失效保护。详见[原生测试环境](../../e2e/README.md#native-checks)。实际发行版的面板主题、托盘宿主和快捷键占用可能不同。辅助功能检查覆盖 axe、键盘和 AT-SPI，不包含人工听读评测。
- Android 实际运行 x86_64 模拟器，其他三种 ABI 校验打包内容。未覆盖 Android 实体设备、厂商后台管理策略和公网推送服务。当前 Gradle 9.9.2 构建通过。Tauri 生成的 Android 工程仍提示部分旧版 Gradle 和 Android 插件接口将在后续版本移除，未在本轮更换构建工具链。
- 保留本地优先的主机与权限边界。未访问真实模型账户、外网 BI 数据、真实支付或商业计费系统。未登录的 agy 没有进行在线调用。
- 本轮安装包范围为 APK 和 AppImage。Windows 与 macOS 可在[手动构建工作流](../../.github/workflows/release.yml)选择 `windows_macos_only=true`，只验证临时安装、挂载及包内程序。GitHub 作业结果与本地测试分开记录。Windows、macOS 和 Debian 安装包不替换本地已有文件。正式用户数据和外部项目不参与测试。
