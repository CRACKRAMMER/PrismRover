# PrismRover 0.2.0 聊天、移动审查与托盘验收

2026-12-20 · Linux x86_64 主机 · 引擎 1797762183179 · RPC 1.0.0 · Codex CLI 0.179.0 · gpt-6-luna

## 交付范围

- 内置 Codex 在 Linux、macOS 主机使用私有 Unix 套接字连接官方 app-server。聊天读取结构化事件，终端重绘、粘贴标记和交接文本不再作为新答复写入。原生终端按需接入同一线程。旧记录仅在展示时处理，已经混入的终端文本可能无法完全还原。
- 公开的思考摘要、进度与工具调用放入可折叠的执行过程。工具可展开查看结果、补丁和耗时。最终答复独立显示，保留 Markdown 排版。已发送的提示可复制、重新编辑。取消编辑保留原草稿，发送另起一轮。
- Android 修复凭据文件锁和软键盘遮挡。桌面托盘跟随界面语言，分组显示状态、运行任务、审批与提问、定时任务、主机管理、设置和退出。空闲项禁用，退出走现有任务保护流程。

## 实测记录

| 范围 | 操作与观测 |
| --- | --- |
| 真实模型 | 在隔离 Git 仓库，使用正式构建的 Web 界面和 AppImage 内的主机引擎。句中输入 /grill-me，选中时未发送。回车后读取 README、显示提问，跳过后继续，第二轮写入 RoverReady 并打开检查点审查。断言共两轮，聊天无终端粘贴标记、交接块或访谈模板。验证剪贴板原文、指令标签回填、取消编辑恢复草稿、列表退格及独立菜单位置。 |
| Android 16 x86_64 模拟器 | 安装 APK，使用配对码经加密连接访问隔离主机，批准控制权限。实测五轮，覆盖指令菜单、提问、跳过、继续、复制与编辑、升级后重连、文件卡片、工具展开和审查。第二轮新增 AndroidReady，第四轮替换为 SearchReady，第五轮使用包内引擎替换为 Reviewed。最后两次审查均为 README.md 增一删一，对照主机相邻 Git 检查点一致。结束后已撤销测试设备、关闭测试主机。 |
| AppImage | 隔离 KWin Wayland 会话冷启动，恢复项目、会话与 Git 差异。用独立 D-Bus 观察器读取实际导出的菜单。受控测试任务开始和结束时，状态按「就绪 → 运行中 · 1 → 就绪」变化，任务项同步从禁用切换到启用再禁用。托盘外观、图标能否显示由桌面环境决定。 |
| 自动化 | Go vet 和 Go race 测试通过，15 个有测试的包。Rust 库测试 18 通过，1 个互操作用例在 Rust 独立测试中默认忽略。前端 30 项通过。工作台、时间线、Codex 测试替身与真实模型回归通过。PrismDesign 1.1.0 的 12 个 GitHub 归档包与协议检查通过。APK v2 签名及 16 KB 对齐通过。 |

桌面端真实模型回归在 Chromium 中驱动生产前端。AppImage 另测启动、托盘和引擎。Android 为系统模拟器，未在实体手机、Windows 和 macOS 上实测。带自定义参数的 CLI、Windows 主机继续使用旧接入方式。现有 agy 审计仍为 BLOCK，本次仅提供本地验证包。

## 复测

在已登录 Codex 且可用该模型的 Linux 测试主机上，从仓库根目录运行。PROVERD 指向构建出的主机程序，PLAYWRIGHT_PATH 可指向本地 Playwright。开启真实模式会产生模型用量。

```sh
npm --prefix apps/web run build
node scripts/codex-chat-browser.mjs
PRISM_LIVE_CODEX=1 node scripts/codex-chat-browser.mjs
```

验证包的 previews 目录包含桌面 codex-*.png、Android 指令与编辑 android-*.png、第五轮 mobile-five*.png 及托盘导出记录 tray.txt。
