# PrismRover Platform 1.4.0 与 BI Harness 0.7.0 联合审查

2026-12-21 · PrismRover 桌面与 Android 0.2.0 · RPC 1.0.0

审查基线为 [PrismRover 0dccaf3](https://github.com/CRACKRAMMER/PrismRover/commit/0dccaf35f0a4158366dd108b133d4c4f9822dc13) 与 [BI Harness 122b6cb](https://github.com/oursecondspace24/bi-harness/commit/122b6cb2a9f15c2df2762027ba22b38a4877c1f7)。审查覆盖两个产品的集成路径、变更代码、有关的现有实现、测试和安装包。下述结论适用于已验证场景。详见 [BI 工作台验收](https://github.com/oursecondspace24/bi-harness/blob/122b6cb2a9f15c2df2762027ba22b38a4877c1f7/platform/ACCEPTANCE.md)。

## 结论

Linux 预览包已跑通真实 Codex 分析流程。Android 16 模拟器通过 PrismRover 独立主机配对、控制权变更、聊天与文件审查。工作台使用独立产品标识、存储和进程，安装 BI Harness 无需先安装 PrismRover。两者可以同时运行。原有 Studio 作为独立兼容入口，不能接管其正在执行的任务。

## 本轮发现与修复

| 影响 | 发现 | 处理与证据 |
| --- | --- | --- |
| 高 | 业务角色绑定 API 提供方，CLI 无法取得 BI 工具 | 分离 roleId、provider、profileId 与 model。Codex 通过官方隔离动态工具调用，旧角色会话继续使用原 API 配置。切换角色实测保留助手与模型。 |
| 高 | 普通 CLI 的工作区指令、终端及项目 MCP 会扩大角色能力 | 角色模式关闭原生终端入口和项目 MCP 注入。Codex 必须确认临时隔离才发送首轮。第三方 ACP 的原生工具无法被工作台统一管控，只在显式完全访问下允许选择。 |
| 高 | 已取消的请求、已切换的助手可能沿用临时工具或授权 | 运行时通道检查随机凭据、当前运行时、角色、助手与活动回合。队列绑定角色，切换角色恢复自动审批。单测覆盖缺少凭据、空闲、正常读取、取消与审计师越权。 |
| 中 | 切换角色后技能快捷菜单丢失，授权列表可能仍是旧角色 | 业务技能按角色提供，授权列表依赖角色和助手。验证 /tre 插入未发送草稿、bi.skill 实际读取及审计师的权限入口。 |
| 中 | 工具名重复、窄窗口按钮折行、自动化误点同名记录 | 用产品提供的业务名称和技术标识区分操作，角色选择器独立于访问模式。原生与浏览器均检查窄布局。创建看板测试限定在业务面板内。 |
| 中 | 旧历史导入和新工具结果的跳转容易丢失上下文 | 导入保留角色、模型和推理强度。专业写入使用选中对象快照。实际读取导入对话、切换看板、保存并重新检查 BIHX。 |

## 验收矩阵

| 范围 | 结果 |
| --- | --- |
| PrismRover 主机 | Go vet、全量 Go 竞态测试、单独启用的 Go 与 Rust RTC 互操作通过。SQLite 会话与角色、权限及队列回归通过。 |
| PrismRover 前端和原生 | 协议及 Web 类型检查、42 项 Web 测试、4 项引擎测试、18 项桌面库测试通过。空 PATH 下核对安装包内引擎、服务及 CLI。 |
| BI Harness | 前端 213 项、Rust 工作区 41 项、旧 Studio 桌面库 14 项通过。AppImage 和 deb 中的业务程序均检查了实际格式读写。 |
| Linux 原生 | 两产品使用 KWin Wayland 虚拟显示验证托盘有无及无面板行为。WebKitGTK 中实际点击允许本次，核对 East 7、West 9、总额 16。另打开并修改看板，检查已保存的 dashboard.json。 |
| Codex 真实模型 | 官方 CLI 0.179.0，gpt-6-luna。最终包通过分析、创建、修改、SQL 视图、读取技能、旧会话续聊与独立审计。工具审批后检查完成事件、非零用量及文件或数据结果。 |
| Android | API 36.1 x86_64 清洁模拟器。核对配对设备尾号，只读转控制，输入 /gr 显示指令。真实 Codex 在一次性仓库修改 README.md，手机审查页和 Git 均为 +1。强制退出再启动后自动重连。APK 两个 ABI 的库均与编译结果逐字节相同，验签、原证书比对和 16 KiB 对齐通过。 |

## 风险和适用边界

1. 真实推理只验证了 Codex。Claude Code 未登录，Pi 没有配置模型，OpenCode 和自定义 ACP 尚无真实会话证据。临时 MCP 通道的协议测试不能代替具体助手的端到端验证。agy 依照约定跳过，BI 角色模式不开放。
2. 主机的权限控制作用于工作台提供的工具。外部程序自身的账号、插件与网络行为由程序和系统用户控制。完全访问可执行本机命令，审批业务工具仍独立进行。模型能看到已批准的查询结果与用户发出的文本。不同产品启动同一个官方 CLI 时可能沿用相同的官方账号。
3. 产品会话以工作台历史为准。原生隔离线程结束后依据最近消息恢复，未承诺复原隐藏状态或重放工具。使用旧 Studio 与工作台时应避免并发写同一文档。
4. Windows、macOS、Android 实体设备与 BI 移动版未重新验收。构建仍提示部分前端分块较大及 rustls 提供方接口弃用。后续应分别做平台构建验证、依赖升级回归和按需加载评估。

## 构建溯源

BI 仓库从远端固定提交重新生成 Platform SDK 并校验 SHA-256，结果为 3fb130c26fcf108f909a9f4b95149efda3472a7b7ce8c0bbecf48d8b4b2a97ba。安装包仅在本机生成，未发布公开版本。

```text
6ff2555c6ac034508d899144db9415d863e64ca98b3253aec0cd00591054a127  PrismRover-0.2.0-android-universal.apk
ed12fa85da24f943a4dd086f2179950095c6bf80c203adeb8c9dea1c9f61500e  PrismRover-0.2.0-linux-amd64.deb
0191d3addc4df95093693489e007907b97a6538a5577c030ed1098adbeabc69b  PrismRover-0.2.0-linux-x86_64.AppImage
d48483e96c4225033e3d75c94b7eb0142d2bcaa6c3075f99df4c342804602f26  BI-Harness-0.7.0-linux-x86_64.deb
874b00acd3796838e601398acd98282c147d6a7f7271e60fa325565cf39722f3  BI-Harness-0.7.0-linux-x86_64.AppImage
```
