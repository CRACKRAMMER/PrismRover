# PrismRover 0.2.0 与 Platform 1.3.0 原生验收

验收日期为 2026-12-21。构建基线为 [82d7ce7](https://github.com/CRACKRAMMER/PrismRover/commit/82d7ce7e2c3526a0e71b53d48accd0f567eee260)。本次在隔离的测试数据目录运行，未发布新版本标签。

## 产品边界

PrismRover 和 BI Harness 各自带有主机、引擎、原生壳与前端。应用安装标识、配置、模型、登录、配对、数据库、项目和权限分别保存。两者复用平台源码，独立构建与升级。BI 仅支持桌面，PrismRover APK 仅连接 PrismRover 主机。各产品仍可打开用户明确选择的同一磁盘文件，文件写入不会被系统自动复制或隔离。

BI 使用 [Platform 1.3.0](platform-versioning.md) 的清单、工具和文本历史导入接口。BI 的业务引擎、专业编辑、技能和 MCP 由 BI 仓库维护。两款产品的主机并行启动测试已验证身份和凭据隔离。BI 从远端锁定提交重建 SDK，SHA-256 为 `d5b076de8a409b101d08072049504c5bde5881d745e7df59c5cc5882fdae398e`，与本地打包输入一致。

## 实际操作与结果

| 环境 | 操作 | 观察结果 |
| --- | --- | --- |
| Linux KWin Wayland | 用 scripts/linux-window-test.py 运行两款 AppImage | 两者均通过 absent、visible 和 no-panel 三种窗口关闭场景 |
| Linux WebKitGTK | 在虚拟 KWin 中运行 BI AppImage 解包后的 AppRun。测试用 GTK 模块在 WebView 中操作真实控件 | 订单导入、链式 SQL、编辑看板、审批、历史导入和手动续聊通过。详见 BI 仓库 platform/ACCEPTANCE.md |
| Android 16 模拟器 | x86_64 API 36.1，安装签名通用 APK，使用安装包内 proverd 和一次性邀请配对，核对设备尾号 | 只读、控制切换实时生效。最终包重新配对后强制停止并启动，恢复历史和只读权限。验收后已撤销授权 |
| 真实 Codex CLI 0.179.0 | 模型 gpt-6-luna，输入 /grill 并选择 Grill-Me，检查主机轮数，手动发送并跳过提问 | 选指令前后均为第 4 轮，发送后第 5 轮显示结构化问题。跳过后可继续输入 |
| Android 审查 | 第 6 轮请求将 README.md 中的 FinalReviewed 改为 ReleaseChecked，核对工作区与主机文本 | 工具执行完成，主机状态 idle，手机合并和并排视图均显示本轮一增一删。工作区相对初始提交为新增一行 |
| 同轮早期包 | 覆盖安装、横竖屏、前后台切换、输入法与系统返回键、ESC、草稿恢复 | 未发送的草稿保留，返回键逐层退出。末次改动为 BI 权限提示和导入标识，最终包复测了配对、聊天、审查和冷启动 |

## 构建和自动测试

- 主机 Go 测试通过，覆盖本机操作授权和历史导入。前端类型检查及 42 项测试通过。原生 Rust 库测试 18 项通过，1 项由测试配置忽略。
- APK 包含 arm64-v8a 和 x86_64，使用 apksigner 验签并比对原签名证书，通过 zipalign -c -P 16 4。Linux deb 和 AppImage 生成成功。
- 首次验收的 BI 请求由固定响应驱动，后续真实模型复测见下节。未执行实体手机、agy 登录、Windows、macOS 或 BI 移动版测试。

## BI 真实模型复测与平台修复

同日用本地 Ollama 的 qwen3:4b-instruct 复测 BI。最初查出总额 16，但主机记录的输入、输出、上下文全为 0。修复见 [04e065a](https://github.com/CRACKRAMMER/PrismRover/commit/04e065a74f932e92c8ce908324af01ab2a940986)。更新后的 SDK 归档从远端重建并核对通过，SHA-256 为 `0ec6d383c4877237edcf82d758a250c060b5bde7abc3157d52ce74f2a7bb9a36`。

- 流式请求开启用量返回。首轮查表、汇总和回答合计消耗 7873 输入与 53 输出 token，最后一次请求的上下文为 2695 token。用量来自模型服务，取决于服务是否返回统计。
- 仅在审批环节按需展示本机操作，普通工具事件和终端镜像隐藏参数与原始结果。用户主动输入、审批记录及模型在回复中引用的内容仍可能包含敏感信息。
- 工具循环至多 20 次模型请求，触及上限时停止后续动作并提示检查已完成操作。空流和显式流错误不再报告成功。Go 新增回归并通过全量测试。
- PrismRover 重新打包 Linux AppImage 和 deb，再次通过 KWin 的三个场景。Android 使用此前已验收的 APK，平台修复位于主机端。
- 官方 Codex CLI 独立复核三行合成订单，结果为东区 7、西区 9、合计 16。BI 直接使用自己的模型配置，与 Codex 独立运行。详细验收结果见 BI Harness 仓库 platform/ACCEPTANCE.md。

## 本轮文件 SHA-256

```
c4943d8695d6b23ee42562d890d70e5810500b93a418a118ae142a091a50a0ea  PrismRover-0.2.0-android-universal.apk
dcea89c89160dd32e550725b87681c3365075029ac3841a56d90ea7777ae5290  PrismRover-0.2.0-linux-amd64.deb
a0b090caf4bf5ed18774df158475974df1d25cd7f1c04077ec306f1ebaf59856  PrismRover-0.2.0-linux-x86_64.AppImage
```
