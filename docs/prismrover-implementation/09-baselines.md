# 09　只读基线与取舍依据

[实施手册](README.md) · [执行清单](06-execution.md) · [验收](07-verification.md) · [评审索引](08-findings.md)

所有交付对象都在 PrismRover。下表只记录两个本地快照中可核对的行为及 PrismRover 的取舍。证据列中的代码与文档只用于阅读。没有运行参考程序，不据此宣称其他发行版具备或缺失某项能力。若交接环境没有 examples 目录，直接使用本章和附表，不下载、不初始化、不修改示例。

## 1. 实施判断

**三处关键选择。** 会话与分组参考 T3 Code，保留 Orca 的工作区工具组织。插件参考 Orca 的分发与编辑器能力，并借鉴 T3 Code 对工具和调用对象的区分。自动化吸收两边的运行目标和恢复机制，由 PrismRover 提供主机执行、可视化编排与原生跨端约束。

| 议题 | Orca 静态基线 | T3 Code 静态基线 | PrismRover 的决定 |
|---|---|---|---|
| [B01 组织与工作区](#b01) | 工作树、文件夹、多仓工作区承载聊天与工具标签。 | Thread 为对话单位，可选分组能跨项目和环境。 | 侧栏并列分组与项目。执行仍归属单个主机和工作区。没有强制主会话。 [T10](06-execution.md#t10) |
| [B02 来源与离线归类](#b02) | 工作区本身有开发对象语义，远程重连不自动抢焦点。 | 各环境更新各自成员，检查旧归属，批量操作可部分失败。 | 明确来源才自动归类，用户调整优先。只比较成员关系版本，避免普通新消息制造冲突。 [T10](06-execution.md#t10) |
| [B03 上下文起点](#b03) | 普通聊天、指定恢复、分叉和 Bot 记忆有不同入口。 | 普通新稿与入组分开，分叉、侧聊、委派和引用各有语义。 | 同组消息默认零继承。仅在显式分叉、委派或引用时构造输入。绝不把长期记忆默认填进全组。 [T05](06-execution.md#t05)、[T12](06-execution.md#t12) |
| [B04 跨会话读取](#b04) | 已有文件提及和聊天上下文能力，不能据此推定跨主机授权。 | 支持按需读取会话，部分环境使用快照。 | 以 @ 选会话和范围。本轮只读。缺按需能力时展示待发快照，跨主机无授权不传。 [T05](06-execution.md#t05)、[T13](06-execution.md#t13) |
| [B05 委派与结果](#b05) | 原生聊天能查看子任务和审批，缺详情时显示原因。 | 原生与可交互子线程能力不同，审批回到发起会话。 | 所有子页统一只读。发起会话中展示本批人数和汇总，按实际能力传达输入。独立分叉不跟随取消。 [T12](06-execution.md#t12) |
| [B06 Needs You](#b06) | 以审批和委派标识去重并等待确认，草稿可保留。 | 以待答标识或子线程原始请求提交并呈现失败。 | 所有待决问题回到各自发起会话，焦点不抢占。底部一次展开一张，正常输入、填写答案分离。 [T11](06-execution.md#t11) |
| [B07 正文与活动](#b07) | 可单独展开思考状态。 | 工具聚合遇待答、错误、计划和轮次边界时分开。 | 正文直接流式排版。按时间分组公开状态和输出，工具详情及原生终端另看，只有真实计划可打开。 [T14](06-execution.md#t14) |
| [B08 排队或引导](#b08) | 支持运行中排队、修改、引导和失败后暂停。 | 组合键按焦点、运行态和新草稿分别路由。 | 主机保存原接收者与选项，撤回与领取竞争。缺引导能力转排队。旧客户端不支持队列时先保稿，防止误发。 [T04](06-execution.md#t04)、[T13](06-execution.md#t13) |
| [B09 快捷键与指令](#b09) | 可配置入口和快捷键，句中选择指令只完成标记。 | 默认前缀按技能、文件、会话、命令等区分。键位有平台和焦点条件。 | 主键表对齐 T3 Code，沿用 Orca 的动作可发现性与句中补全。保留自定义和 ! 动作。 [T13](06-execution.md#t13) |
| [B10 草稿保护](#b10) | 输入法组字期间延后合入追加片段。 | 取回前检查附件环境和引用可用性，本地恢复草稿。 | 未发内容默认在设备本地。按设备授权才同步，版本冲突保留双份，附件失败不清稿。 [T16](06-execution.md#t16) |
| [B11 阅读与专业布局](#b11) | 重连恢复工作区和已有标签。 | 右面板按会话保存在本机，放大、还原和焦点有独立处理。 | 接续对象和位置，宽度、锁定和面板组合由每台设备自定。关闭标签不停止工作。 [T15](06-execution.md#t15)、[T16](06-execution.md#t16) |
| [B12 配额与重置](#b12) | 读取对应 Codex 会话的账号用量，依赖实际连接。 | 适配器合并更新，桌面和手机都能展示各周期及重置。 | 常显当前账号最低有效余量，可自定义。不能用估算上下文、累计 Token 或 429 代替余额。 [T14](06-execution.md#t14) |
| [B13 建树与审查](#b13) | 创建期间可保留输入。Git 图中有基于提交的选择与恢复。 | 建树可选仓库。审查可以切换分支、未提交或指定轮次。 | 统一快照和候选 ID。文件、片段、整套和 BI 图表都要在新组合中复验。采纳不自动提交或清理。 [T06](06-execution.md#t06)、[T23](06-execution.md#t23) |
| [B14 编辑与外部变化](#b14) | 已启用的编辑器可选择，磁盘内容与未保存内容可以对照。 | 写权限变化保留草稿，检测外部改动会提示。 | 保存、放弃、冲突处理归原编辑器与实际版本。有其他设备写入时保留新旧两稿及共同基线。 [T22](06-execution.md#t22) |
| [B15 插件分发与运行](#b15) | 有来源检查、版本回退、受限面板。其 Node Worker 是高权限代码。 | MCP 应用有隔离界面及请求校验。这里不推断通用插件市场能力。 | 开放声明式与隔离界面 SDK。第三方禁原生服务。官方签名只能证明来源，工具使用还要单独授权。 [T20](06-execution.md#t20)、[T21](06-execution.md#t21) |
| [B16 工具与调用者](#b16) | 执行配置和能力门控分开，命令和编辑器有独立贡献点。 | 按模型会话暴露工具和校验目标，区分可见与可执行。 | 安装、启用、工具发现、读取、写入和模型发送独立授权。UI、MCP、自动化共用检查，按工具注册表派发。 [T05](06-execution.md#t05)、[T21](06-execution.md#t21) |
| [B17 更新与停用](#b17) | 更新检查来源、权限差异和可回退包。停用影响相关自动化。 | 助手更新避开活跃任务，服务格式兼容另有规则。 | 先验证新包再等空闲，旧包有租约则保留。数据标识不跟二进制变化。停用不卸载，卸载不清数据。 [T07](06-execution.md#t07)、[T20](06-execution.md#t20) |
| [B18 简单定时](#b18) | 自动化记录目标、漏跑与复用规则，插件创建可绑定来源和去重键。 | 可预检、指定新线程或绑定线程并记录投递结果。 | 统一单步定义。默认新会话。允许绑定或新建工作树。无有效接收者暂停，不重定向。 [T03](06-execution.md#t03)、[T33](06-execution.md#t33) |
| [B19 可视化编排](#b19) | 主机调度 Agent，约束插件传入的启动参数和脚本。 | 实验性工作流保留步骤结果，显式调用 Agent、等待回答和选择分支。 | 一个 Rust 主机执行器受理画布与列表。内置受控的插件步骤，纯本地汇总不需要模型。禁止导入可任意执行的脚本定义。 [T32](06-execution.md#t32)、[T33](06-execution.md#t33) |
| [B20 审批后复查](#b20) | 重要修改确认后复查原定义与来源。 | 决定绑定实际等待项，事务写回执。操作运行与修改定义权限不同。 | 锁定版本、接收者和资源。审批必须显式，消耗后不能再次使用。审批后撤权或修改目标应阻断执行。 [T02](06-execution.md#t02)、[T21](06-execution.md#t21) |
| [B21 移动接续](#b21) | 通知先找目标主机和原对象，可查看已保存输出。 | 移动端工作流允许按权限答复，交互面板可内嵌或放大。 | APK 通过已配对主机处理当次问题、审查与受限看板。提醒仅唤醒。安装、脚本和专业编辑留在桌面。 [T17](06-execution.md#t17)、[T41](06-execution.md#t41) |

## 2. PrismRover 现状与缺口

“已有入口”指代码或协议可以定位，运行结果须按第 07 章独立验证。“新增”指本方案需要交付完整能力。旧模块中已具备的部分沿用，不能据此把各模块替换一遍。此表同时列出本次重构必须保留的功能，避免仅看新界面遗漏后台路径。

| 用户想完成的事 | 当前可定位的基础 | 本期需要补齐的环节 | 验收 |
|---|---|---|---|
| 从项目直接开始工作 | `packages/protocol/schema.ts:1550–1598,1680–1720`、`apps/web/src/store/folders.ts:1–24` 有项目、目录、工作树和文件动作 | 统一最近项目、空状态与追加根。打开目录独立于会话首发，追加目录有可撤销来源和明确范围。 | V15、V16 |
| 给多条会话归组 | `packages/protocol/schema.ts:768–793,2202–2214,2739–2746` 有待办和编排任务 | 新增与任务记录分离的跨主机成员关系。统一 [任务字段](08-findings.md#p1-64)，不混用任务归属与分组。 | V15 |
| 用不同助手完成工作 | `packages/protocol/schema.ts:1823–1896,2008–2068` 可维护提供商、模型、实例和命令 | 可发现的动作及模型参数、实际能力降级、原生恢复失败后的明确选择。无模型仍能工作。 | V19–V22 |
| 知道谁在等待自己 | `apps/proverd/src/rpc.rs:2988–2991` 与 `crates/rover-agent/src/manager.rs:3291–3367` 已收集待处理事项 | 补精确路由、工作流请求、互斥处理、无会话运行定位和聚合状态不完整提示。 | V03、V17 |
| 分叉、转达或委派 | `packages/protocol/schema.ts:1898–1917,2591–2606,2609–2653` 有分叉、委派、协作组 | 按来源和批次区分继承、取消和排队。所有子项都只读回看，手工分叉仍可独立继续。 | V06、V18 |
| 在消息里放引用 | `packages/protocol/schema.ts:1934–1935,1960–1976` 有引用预览、文本、上下文和附件 | 有序节点、明确范围、一次授权、跨端重验、模型接收清单。引用变更不能被前台状态替换。 | V09、V19 |
| 看清执行、用量和剩余额度 | `packages/protocol/schema.ts:2148–2184,2785–2806` 有用量与会话事件 | 落实每轮排序、活动折叠、真实计划、分账号周期、未知值和重置。保护长历史和流式渲染。 | V21、V22 |
| 快速打开工作资源 | `packages/protocol/schema.ts:1472–1491,1759–1820,2294–2303` 有端口和 PTY | 工作区标签承接文件、命令、端口和浏览器，分离关闭和终止。保留文件预览及表格能力。 | V23、V24 |
| 对比几种实现 | `packages/protocol/schema.ts:1606–1669,2214–2234,2675–2694` 有 Git、竞速和局部差异 | 新增同基线片段组合、未提交增量、重新验证、写入恢复及显式清理。 | V10、V11、V31 |
| 管理 Skills 和 MCP | `packages/protocol/schema.ts:2519–2558,3294–3307,3334–3351` 已声明 global 和 repo 两种范围 | 标出来源及作用域。内置、主机安装、项目配置和插件贡献分别管理。密钥值不下发。插件停用只移除自身贡献。 | V08、V27、V29 |
| 安装 BI 和其他插件 | `packages/extension-api/index.ts:3–35`、`apps/web/src/platform/runtime.ts:63–108`、`packages/protocol/schema.ts:1958–1959` 有原有扩展入口 | 新增动态安装、隔离运行、分发、权限变更、文档会话与统一工具代理。BI 专业编辑和按图表组合需独立证据。 | V27–V34 |
| 将工作变成重复流程 | `packages/protocol/schema.ts:2251–2262,2440–2475` 有事件触发和工作流 | 保留简单定时，新增类型化插件节点和可视化编排，按定义版本重启恢复。 | V04、V05、V35–V37 |
| 换设备继续 | `packages/protocol/schema.ts:1346–1371,1377–1380,1493–1549` 有同步、设备和直连协调 | 新增按设备授权的草稿、阅读锚点、冲突保留与接管体验。原生移动端单独验收，授权即时生效。 | V13–V14、V25–V26、V40–V41 |
| 使用现有开发工具 | `packages/protocol/schema.ts:1406–1468,2263–2287,2304–2323,2369–2415,2695–2706` 有 SSH、连接器、Bot、检索、交接与审查 | 重构后保留可达入口与原有权限。外部工单和 PR 可以标注来源，不能代替提交、发送评论或推送授权。测试仅用本地替身。 | V08、V13、V44 |

**取舍。** 现阶段优先修复跨模块连续性。平台特定的高权限 Worker、跨会话常驻记忆、通过脚本随意执行工作流、自动合并写回都不直接引入。现有 Bot、连接器和 CLI 继续可用，但不能绕过统一授权、回执和审查机制。没有明确支持的 Agent 能力显示实际限制，不能通过拼接终端文本模拟完成。

## 3. 快捷键适配清单

[102 条快捷键对应表](shortcuts.csv) 逐项列出建议组合、PrismRover 动作、焦点条件、冲突处置和基线位置。T3 Code 固定规则 84 条，另有 9 个会话数字键、9 个模型数字键，合计涉及 90 个不同的命令标识。数字是静态规则数。平台保留、用户自定义、已启用能力、界面状态和设备类型决定实际可用集合。

1. 设置和命令面板共享一个动作注册表。沿用既有用户覆盖及明确禁用值。多个动作同时匹配时优先最具体的有效焦点，无法消歧时展示冲突和替代入口，绝不同时执行。
2. `Mod` 为 macOS 的 Command 和 Linux、Windows 的 Ctrl。Android 以触摸入口为主，有实体键盘才匹配适用项。系统或 WebView 独占的按键保留可达菜单。终端中不截断普通按键字节，预览中的查找留给预览。
3. 选模型时数字键只定位当前菜单。退出菜单后恢复会话导航。`Mod+Z` 在正文编辑时交给编辑器。侧栏只有最近、可逆且无冲突的操作可以撤销，不能隐式恢复磁盘。
4. `Mod+Shift+J` 默认预览，旧的显式切换原生界面映射可保留。`Mod+Enter` 在稿件、运行与空闲三种情况下分别测试。空稿的队首引导只在支持时发生。关闭终端视图不能杀进程。
5. 符号以第 02 章为准。`$` 默认技能，`@` 选择会话和其他引用，`#123` 为 PR，`# 空格` 为标题。老用户显式映射有冲突时保留其配置并提示调整。旧稿的语义随文档节点保存，文字不得因配置变化被重新解释。

**验证。** 为 K001–K102 每条至少覆盖允许和不允许各一个适用条件，再测两个可能冲突状态同时出现。用键盘操作后断言命令消费数、目标身份、授权和焦点。快捷键不可用时不吞键，输入法与只读设备不被绕开。详细要求见 [V20](07-verification.md#v20)。

## 4. 逐项源码索引

以下路径从 PrismRover 根目录计算。`08-findings.md` 提供本仓库的具体代码位置、问题或新能力的前置风险。引用只覆盖相关机制，不要求沿用参考实现的内部状态结构或运行时。

<a id="b01"></a>

### B01　组织与工作区

- **PrismRover**　[P1-05](08-findings.md#p1-05)、[P1-20](08-findings.md#p1-20) → [T10](06-execution.md#t10)
- **Orca**　`examples/orca/docs/site/content/docs/model/worktrees.mdx:10–24`、`examples/orca/src/renderer/src/store/slices/tabs/create-tabs-slice.ts:20–46`
- **T3 Code**　`examples/t3code/docs/user/thread-sidebar.md:3–23,54–73`、`examples/t3code/packages/contracts/src/settings.ts:1660–1664`

<a id="b02"></a>

### B02　来源与离线归类

- **PrismRover**　[P1-44](08-findings.md#p1-44)、[P1-45](08-findings.md#p1-45) → [T10](06-execution.md#t10)
- **Orca**　`examples/orca/docs/site/content/docs/model/worktrees.mdx:10–24`、`examples/orca/src/renderer/src/store/slices/tabs/create-tabs-slice.ts:20–46`、`examples/orca/docs/site/content/docs/remote-servers.mdx:113–123`
- **T3 Code**　`examples/t3code/apps/web/src/rightPanelStore.ts:1769–1799,1861–1877`、`examples/t3code/docs/user/thread-sidebar.md:54–67`、`examples/t3code/apps/web/src/components/ThreadGroupDialog.tsx:75–111`、`examples/t3code/apps/server/src/orchestration-v2/Orchestrator.ts:5433–5450`

<a id="b03"></a>

### B03　上下文起点

- **PrismRover**　[P1-17](08-findings.md#p1-17)、[P1-32](08-findings.md#p1-32) → [T05](06-execution.md#t05)、[T12](06-execution.md#t12)
- **Orca**　`examples/orca/src/renderer/src/lib/agent-session/launch/structured-agent-session-launch-intent.ts:90–120,135–152`、`examples/orca/docs/site/content/docs/agents/native-chat.mdx:54–58`、`examples/orca/docs/site/content/docs/agents/codex.mdx:56–58`、`examples/orca/src/main/bots/bot-preamble.ts:165–177,192–209`、`examples/orca/src/main/bots/bot-project-session-context.ts:256–282`、`examples/orca/docs/site/content/docs/bots/index.mdx:50,138`
- **T3 Code**　`examples/t3code/packages/contracts/src/settings.ts:1660–1664`、`examples/t3code/docs/user/composer.md:189–196`、`examples/t3code/docs/user/thread-sidebar.md:149–158`、`examples/t3code/apps/server/src/mcp/toolkits/orchestrator/tools.ts:94–97`、`examples/t3code/apps/server/src/mcp/toolkits/thread/tools.ts:190–201`、`examples/t3code/apps/server/src/orchestration-v2/ThreadLaunchService.ts:1682–1705,1726–1745`

<a id="b04"></a>

### B04　跨会话读取

- **PrismRover**　[P0-12](08-findings.md#p0-12)、[P2-04](08-findings.md#p2-04) → [T05](06-execution.md#t05)、[T13](06-execution.md#t13)
- **Orca**　`examples/orca/src/renderer/src/lib/agent-session/launch/structured-agent-session-launch-intent.ts:90–120,135–152`、`examples/orca/docs/site/content/docs/agents/native-chat.mdx:54–58`、`examples/orca/docs/site/content/docs/agents/codex.mdx:56–58`、`examples/orca/docs/site/content/docs/agents/native-chat.mdx:93–102`
- **T3 Code**　`examples/t3code/docs/user/composer.md:189–196`、`examples/t3code/docs/user/thread-sidebar.md:149–158`、`examples/t3code/apps/server/src/mcp/toolkits/orchestrator/tools.ts:94–97`、`examples/t3code/apps/server/src/mcp/toolkits/thread/tools.ts:190–201`

<a id="b05"></a>

### B05　委派与结果

- **PrismRover**　[P1-16](08-findings.md#p1-16)、[P1-21](08-findings.md#p1-21)、[P1-25](08-findings.md#p1-25) → [T12](06-execution.md#t12)
- **Orca**　`examples/orca/docs/site/content/docs/agents/native-chat.mdx:37–46,133–140`、`examples/orca/src/renderer/src/components/native-chat/worker-approvals/worker-approval-card-model.ts:17–37`、`examples/orca/src/renderer/src/components/native-chat/tools/tasks/dock/WorkerDockProviderDetailsDialog.tsx:120–136`
- **T3 Code**　`examples/t3code/docs/user/subagents.md:5–21`、`examples/t3code/apps/server/src/orchestration-v2/Adapters/CodexAdapter.ts:4591–4619,7049–7067`、`examples/t3code/apps/server/src/mcp/delegatedTaskModes.ts:35–57`

<a id="b06"></a>

### B06　Needs You

- **PrismRover**　[P1-01](08-findings.md#p1-01)、[P1-02](08-findings.md#p1-02)、[P1-04](08-findings.md#p1-04) → [T11](06-execution.md#t11)
- **Orca**　`examples/orca/src/renderer/src/components/native-chat/worker-approvals/NativeChatWorkerApprovals.tsx:79–102,126–145`
- **T3 Code**　`examples/t3code/apps/web/src/components/chat/ComposerPendingUserInputPanel.tsx:55–74`、`examples/t3code/apps/web/src/components/chat/ChildThreadApprovals.tsx:84–109,121–136`

<a id="b07"></a>

### B07　正文与活动

- **PrismRover**　[P1-08](08-findings.md#p1-08)、[P1-09](08-findings.md#p1-09)、[P2-02](08-findings.md#p2-02) → [T14](06-execution.md#t14)
- **Orca**　`examples/orca/src/renderer/src/components/native-chat/messages/reasoning/NativeChatReasoningRow.tsx:19–36,63–88`
- **T3 Code**　`examples/t3code/apps/web/src/components/chat/MessagesTimeline.logic.ts:2558–2608`

<a id="b08"></a>

### B08　排队或引导

- **PrismRover**　[P1-34](08-findings.md#p1-34)、[P1-39](08-findings.md#p1-39)、[P1-46](08-findings.md#p1-46) → [T04](06-execution.md#t04)、[T13](06-execution.md#t13)
- **Orca**　`examples/orca/docs/site/content/docs/agents/native-chat.mdx:99–104`
- **T3 Code**　`examples/t3code/packages/shared/src/keybindings.ts:63–192`、`examples/t3code/packages/contracts/src/keybindings.ts:10–34`、`examples/t3code/docs/user/keybindings.md:1–47,67–105`

<a id="b09"></a>

### B09　快捷键与指令

- **PrismRover**　[P1-41](08-findings.md#p1-41)、[P1-42](08-findings.md#p1-42)、[P2-06](08-findings.md#p2-06) → [T13](06-execution.md#t13)
- **Orca**　`examples/orca/docs/site/content/docs/model/quick-open.mdx:8–19,38–41`、`examples/orca/docs/site/content/docs/settings.mdx:189–194`、`examples/orca/docs/site/content/docs/agents/native-chat.mdx:115–118`
- **T3 Code**　`examples/t3code/packages/shared/src/keybindings.ts:63–192`、`examples/t3code/packages/contracts/src/keybindings.ts:10–34`、`examples/t3code/docs/user/keybindings.md:1–47,67–105`、`examples/t3code/docs/user/composer.md:166–176,189–197`、`examples/t3code/packages/shared/src/composerTrigger.ts:96–151`

<a id="b10"></a>

### B10　草稿保护

- **PrismRover**　[P1-49](08-findings.md#p1-49)、[P1-50](08-findings.md#p1-50) → [T16](06-execution.md#t16)
- **Orca**　`examples/orca/src/renderer/src/components/native-chat/drafts/use-native-chat-draft.ts:34–39,53–105`
- **T3 Code**　`examples/t3code/apps/web/src/components/chat/useComposerStash.ts:242–299`、`examples/t3code/apps/web/src/composerDraftStore.ts:149–150,309–324,4905–4913`

<a id="b11"></a>

### B11　阅读与专业布局

- **PrismRover**　[P1-18](08-findings.md#p1-18)、[P1-51](08-findings.md#p1-51)、[P1-53](08-findings.md#p1-53) → [T15](06-execution.md#t15)、[T16](06-execution.md#t16)
- **Orca**　`examples/orca/docs/site/content/docs/remote-servers.mdx:113–123`、`examples/orca/src/renderer/src/store/plugins/file-editors/plugin-custom-editors.ts:46–94`
- **T3 Code**　`examples/t3code/apps/web/src/rightPanelStore.ts:1769–1799,1861–1877`、`examples/t3code/apps/web/src/components/chat/PanelLayoutControls.tsx:148–159,174–194`

<a id="b12"></a>

### B12　配额与重置

- **PrismRover**　[P1-55](08-findings.md#p1-55)、[P2-09](08-findings.md#p2-09) → [T14](06-execution.md#t14)
- **Orca**　`examples/orca/src/main/codex/structured/session-lifecycle/codex-session-account-usage.ts:24–55`
- **T3 Code**　`examples/t3code/apps/server/src/orchestration-v2/Adapters/CodexAdapter.ts:6146–6155,6178–6189`、`examples/t3code/apps/web/src/components/usage/UsageLimits.tsx:136–185`、`examples/t3code/apps/mobile-nitro/src/features/thread/ComposerUsageLimits.tsx:224–244,273–279`

<a id="b13"></a>

### B13　建树与审查

- **PrismRover**　[P0-03](08-findings.md#p0-03)、[P0-04](08-findings.md#p0-04)、[P0-13](08-findings.md#p0-13) → [T06](06-execution.md#t06)、[T23](06-execution.md#t23)
- **Orca**　`examples/orca/src/renderer/src/components/worktree-creation/WorktreeCreationPanel.tsx:99–178`、`examples/orca/src/renderer/src/components/editor/git-graph/git-graph-commit-action-controls.tsx:25–48`
- **T3 Code**　`examples/t3code/apps/web/src/components/WorktreeRepositoriesControl.tsx:50–69,123–129`、`examples/t3code/apps/web/src/components/DiffPanel.tsx:1387–1416`

<a id="b14"></a>

### B14　编辑与外部变化

- **PrismRover**　[P1-29](08-findings.md#p1-29)、[P1-30](08-findings.md#p1-30)、[P2-08](08-findings.md#p2-08) → [T22](06-execution.md#t22)
- **Orca**　`examples/orca/src/renderer/src/store/plugins/file-editors/plugin-custom-editors.ts:46–94`、`examples/orca/src/renderer/src/components/editor/external-changes/ExternalFileChangeCompareDialog.tsx:34–49,118–132`
- **T3 Code**　`examples/t3code/apps/web/src/components/chat/PanelLayoutControls.tsx:148–159,174–194`、`examples/t3code/apps/web/src/components/files/FilePreviewPanel.tsx:2081–2110`

<a id="b15"></a>

### B15　插件分发与运行

- **PrismRover**　[P0-08](08-findings.md#p0-08) → [T20](06-execution.md#t20)、[T21](06-execution.md#t21)
- **Orca**　`examples/orca/src/cli/specs/plugin-install.ts:18–47`、`examples/orca/src/main/plugins/installation/plugin-install-trust.ts:9–28`、`examples/orca/src/main/plugins/installation/plugin-rollback-candidate.ts:12–43`、`examples/orca/src/main/plugins/panels/guest-isolation/plugin-frame-guest-sessions.ts:36–49`、`examples/orca/src/shared/plugins/contributions/plugin-execution-profile.ts:39–78`、`examples/orca/src/shared/plugins/capabilities/plugin-capability-gate.ts:39–91`、`examples/orca/src/main/plugins/commands/plugin-command-registry.ts:64–123`、`examples/orca/src/renderer/src/store/plugins/file-editors/plugin-custom-editors.ts:46–94`、`examples/orca/docs/site/content/docs/plugins/overview.mdx:51–68`
- **T3 Code**　`examples/t3code/apps/server/src/mcpApps/McpAppRequests.ts:74–111,137–159`、`examples/t3code/apps/web/src/components/chat/McpAppFrame.tsx:550–558`

<a id="b16"></a>

### B16　工具与调用者

- **PrismRover**　[P1-28](08-findings.md#p1-28)、[P1-62](08-findings.md#p1-62) → [T05](06-execution.md#t05)、[T21](06-execution.md#t21)
- **Orca**　`examples/orca/src/shared/plugins/contributions/plugin-execution-profile.ts:39–78`、`examples/orca/src/shared/plugins/capabilities/plugin-capability-gate.ts:39–91`、`examples/orca/src/main/plugins/commands/plugin-command-registry.ts:64–123`、`examples/orca/src/renderer/src/store/plugins/file-editors/plugin-custom-editors.ts:46–94`
- **T3 Code**　`examples/t3code/apps/server/src/mcp/McpToolExposure.ts:37–50`、`examples/t3code/apps/server/src/mcp/McpToolAccess.ts:239–263,289–303`、`examples/t3code/apps/server/src/mcpApps/McpAppRequests.ts:74–111,137–159`

<a id="b17"></a>

### B17　更新与停用

- **PrismRover**　[P0-07](08-findings.md#p0-07) → [T07](06-execution.md#t07)、[T20](06-execution.md#t20)
- **Orca**　`examples/orca/src/main/plugins/contributions/plugin-automation-ownership.ts:27–53,75–93`、`examples/orca/src/main/plugins/catalog/plugin-auto-updater.ts:177–242`、`examples/orca/src/main/plugins/installation/plugin-install.ts:252–303`
- **T3 Code**　`examples/t3code/apps/server/src/mcpApps/McpAppRequests.ts:74–106`、`examples/t3code/apps/server/src/provider/ProviderAutoUpdate.ts:21–76,104–129`、`examples/t3code/docs/user/updating.md:17–27,41–45`

<a id="b18"></a>

### B18　简单定时

- **PrismRover**　[P0-01](08-findings.md#p0-01)、[P0-02](08-findings.md#p0-02)、[P1-11](08-findings.md#p1-11) → [T03](06-execution.md#t03)、[T33](06-execution.md#t33)
- **Orca**　`examples/orca/src/shared/automations/automation-definition.ts:74–104`、`examples/orca/src/shared/plugins/workers/plugin-host-api-automation-methods.ts:87–120,159–200`、`examples/orca/src/main/plugins/workers/host-api/plugin-host-automation-bindings.ts:79–110,125–143`
- **T3 Code**　`examples/t3code/apps/server/src/scheduledTasks/ScheduledTaskService.ts:1577–1602,1728–1756,1888–1911`、`examples/t3code/apps/server/src/scheduledTasks/ScheduledTaskService.ts:1330–1385,1512–1531,1618–1659`

<a id="b19"></a>

### B19　可视化编排

- **PrismRover**　[P1-38](08-findings.md#p1-38) → [T32](06-execution.md#t32)、[T33](06-execution.md#t33)
- **Orca**　`examples/orca/src/shared/plugins/workers/plugin-host-api-automation-methods.ts:87–120,159–200`、`examples/orca/src/main/plugins/workers/host-api/plugin-host-automation-bindings.ts:79–110,125–143`、`examples/orca/src/main/automations/dispatch/automation-launch-runner.ts:80–116`、`examples/orca/src/main/automations/launch/automation-chat-agent-launch.ts:61–93`、`examples/orca/src/main/plugins/workers/host-api/plugin-host-automation-bindings.ts:144–196`、`examples/orca/src/main/plugins/contributions/plugin-automation-ownership.ts:27–44,70–95`
- **T3 Code**　`examples/t3code/docs/user/workflows.md:3–15,39–49`、`examples/t3code/apps/server/src/workflows/api.ts:10–27`、`examples/t3code/apps/server/src/workflows/workflow.ts:271–311`、`examples/t3code/apps/server/src/workflows/workflowAgent.ts:498–514,591–649`

<a id="b20"></a>

### B20　审批后复查

- **PrismRover**　[P0-09](08-findings.md#p0-09)、[P0-10](08-findings.md#p0-10)、[P0-11](08-findings.md#p0-11) → [T02](06-execution.md#t02)、[T21](06-execution.md#t21)
- **Orca**　`examples/orca/src/main/plugins/workers/host-api/plugin-automation-confirmation.ts:65–90`、`examples/orca/src/main/automations/launch/automation-workspace-create.ts:50–61`、`examples/orca/src/main/automations/launch/automation-terminal-reuse.ts:177–185`
- **T3 Code**　`examples/t3code/apps/web/src/components/workflows/WorkflowInbox.tsx:203–207,687–717`、`examples/t3code/apps/server/src/workflows/WorkflowEngine.ts:1251–1298,1348–1363`、`examples/t3code/apps/server/src/workflows/WorkflowStore.ts:1213–1245`、`examples/t3code/apps/server/src/workflows/Workflows.test.ts:1632–1664`、`examples/t3code/packages/contracts/src/clientRpcPermissions.ts:89–104`、`examples/t3code/apps/server/src/workflows/WorkflowAgentThreads.ts:181–207,215–251`

<a id="b21"></a>

### B21　移动接续

- **PrismRover**　[P1-06](08-findings.md#p1-06)、[P1-07](08-findings.md#p1-07) → [T17](06-execution.md#t17)、[T41](06-execution.md#t41)
- **Orca**　`examples/orca/mobile/src/notifications/navigation/notification-routing.ts:41–110`、`examples/orca/mobile/src/automations/AutomationRunDetails.tsx:115–146,170–210`
- **T3 Code**　`examples/t3code/apps/mobile-nitro/src/features/workflows/WorkflowRunScreen.tsx:83–106,182–185`、`examples/t3code/apps/mobile-nitro/src/features/thread/McpApp.tsx:449–476`
