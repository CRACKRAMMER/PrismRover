# 手册样例如何对应现行接口

[验收入口](README.md) · [C01–C12 原稿](../10-contract-cases.md) · [实际线协议](../../../packages/protocol/schema.ts) · [角色变化](protocol.md) · [BI 边界](bi-release.md)

写客户端先以 `RpcMethodMap` 为准。主机内部记录、插件进程消息和建议字段不对配对设备开放。手册中的占位 ID、确认值和预览版本均不可用来调用真实工作区。

## 先分清验证对象

- **样例自检**使用 `node --test docs/prismrover-implementation/review/contracts.test.mjs`。从原稿读入 18 段 JSON，在临时目录中做 604 次单字段删除或类型替换。5 项检查通过。[测试脚本](contracts.test.mjs) 还检查了业务编号之间的关系、SDK 对声明式包的实际校验、宿主的 BI 工具注册以及图的审批分支。
- **协议对照**使用 [夹具类型](fixture-types.ts)。发送、答复、插件声明复用现行类型。示例中用于绑定收件人的可选字段，在这组示例中要求完整。分支草案、内部表结构和旧命名只做文档一致性检查，不将提案注册成 RPC。604 次变异只表示样例类型检查，不能视为 604 次主机调用。
- **运行时行为**使用下表的实际桌面页面、临时主机、SQLite、文件系统和本地替身。检查权限收紧、版本变化、重复命令、响应丢失和进程重启。这些测试未对每一条生产方法穷举所有可能的 JSON 组合。

## 从用户意图查实现

| 手册条目 | 当前行为及差异 | 可回放的验证 |
|---|---|---|
| C01 发送 | JSON-RPC `id` 用于配对响应。`thread.prompt` 用 `requestId` 绑定本次发送。`command.lookup` 用 `commandId` 查询当前主体的回执。原消息的新投递不能复用旧编号。命令与轮次身份由主机绑定，客户端不能填写接收时间或触发来源 | [E73](../../../e2e/fullstack/73-submission-recovery.spec.ts)、[E121](../../../e2e/fullstack/121-command-identity.spec.ts) 检查响应丢失、重连、冲突编号和未知意图。见 [入口验证](../../../apps/proverd/src/rpc/submission.rs) |
| C02 排队 | 内部快照仅用于解释。实际写入经 `desk.edit`，处理会话版本、队列项修订号、收件人和当前运行轮次。塌缩为普通文本会丢失文件与指令的位置。执行、撤回与重试各自有状态 | [E17](../../../e2e/fullstack/17-composer-references.spec.ts)、[E36](../../../e2e/fullstack/36-queue-authorization.spec.ts)、[E37](../../../e2e/fullstack/37-steering.spec.ts)、[E73](../../../e2e/fullstack/73-submission-recovery.spec.ts)。控制权和目标变化时不能悄悄改发。带未执行队列的会话不能归档或丢进回收站 |
| C03 等待决定 | `workflow.signal` 的 `requestId` 是主机发出的待办编号。示例的 `commandId` 在当前协议应转换为 `decisionId`。直接传提案字段会被拒绝。`approved` 只接受布尔值。步骤、尝试次数、答复和编号在提供时必须合法。早期客户端可省略可选字段。普通提问、跳过与权限审核各走自己的处理器 | [E16](../../../e2e/fullstack/16-interaction-lifecycle.spec.ts)、[E19](../../../e2e/fullstack/19-workflows.spec.ts)、[E39](../../../e2e/fullstack/39-agent-permissions.spec.ts)、[E100](../../../e2e/fullstack/100-workflow-inbox.spec.ts)。模拟同一决定重放、答复时撤权、单步和多步、错误类型、错轮和冲突。发送空步骤不能消费待办 |
| C04 引用 | `reference.preview` 与 `reference.authorize` 区分查看范围和当轮可读权。跨主机明确选取并预览快照。接收者变化、失效或授权不足时不能按原令牌继续读取。跨会话只读引用不赋予源目录写权限 | [E17](../../../e2e/fullstack/17-composer-references.spec.ts)、[E72](../../../e2e/fullstack/72-host-references.spec.ts)、[E86](../../../e2e/fullstack/86-peer-transfer.spec.ts)。选取、重放及移交分开验证 |
| C05 草稿 | 组织分组不共享上下文。远端草稿需要设备授权，源稿、远端版本、光标和窗口布局分别保存。示例中的分支和部件是说明性投影。断线或冲突不使用最后写入覆盖双方 | [E20](../../../e2e/fullstack/20-session-groups.spec.ts)、[E24](../../../e2e/fullstack/24-draft-stash.spec.ts)、[E25](../../../e2e/fullstack/25-continuity.spec.ts)、[E82](../../../e2e/fullstack/82-host-continuity.spec.ts)。两台主机、双窗口、离线恢复及换设备 |
| C06 SDK | `manifestVersion: 1`、SDK 1.5、静态资源、命令与视图绑定。补齐声明中引用的资源，再交给 [离线包校验器](../../../packages/extension-api/offline.mjs)。第三方数据包不能声明宿主服务 | [E28](../../../e2e/fullstack/28-plugins.spec.ts)、[SDK 测试](../../../packages/extension-api/offline.test.mjs)。验证出包、一致性、无效权限、禁用与撤销 |
| C07 BI 服务 | `initialize` 属于已验证服务的进程间协议。手册示例缺少可信制品来源和平台校验信息。工具表由 [宿主](../../../scripts/bi-product.mjs) 决定，查询对应 `bi.data.read`，图表修改对应 `bi.data.write`。签名和来源还需满足 [正式接入条件](bi-release.md) | [拒绝未签名服务](../../../apps/native/bi-release.test.mjs)、[离线主机](../../../scripts/smoke-bi.mjs)。不能用替身注册成正式服务 |
| C08 图表操作 | 输入中保留多个引用。单次写操作只绑定一张明确选择的图表，并校验来源、文档、修订号和筛选条件。改名先形成草稿，另行保存。界面不能直接调用 Agent 专用写工具 | [看板端到端](../../../e2e/bi/board.spec.ts)、[E70](../../../e2e/fullstack/70-shared-chart.spec.ts)。混合附件、双窗口修改、旧授权失效和只读投影视图 |
| C09 本地汇总 | 本地查询与模型调用分开。查询、传数据给模型、保存和导出各自授权。`thread: ""` 与 `context: null` 的进程消息不能扩大工具的使用范围 | [看板](../../../e2e/bi/board.spec.ts)、[周报](../../../e2e/bi/weekly.spec.ts)。检查拒绝和不调用模型的路径 |
| C10 周报图 | 手册展示业务逻辑。实际使用冻结的流程定义、版本化运行和按节点允许的动作。BI 工作流只开放 `bi.open` 和 `bi.report`，不会因为示例含 `bi.query` 就开放任意 SQL 节点 | [E30](../../../e2e/fullstack/30-graph.spec.ts)、[E31](../../../e2e/fullstack/31-schedules.spec.ts)、[E95](../../../e2e/fullstack/95-workflow-artifacts.spec.ts)、[E99](../../../e2e/fullstack/99-workflow-start.spec.ts) 和 [周报](../../../e2e/bi/weekly.spec.ts)。100→97、100→90、0→88 均不交给模型，100→88 只在确认后交给模型。导出需要另一次决定 |
| C11 交付 | 无 `delivery.apply` 入口。先 `racing.compare` 和 `racing.compose`，根据需要 `racing.verify`，用户确认后 `racing.deliver`。绑定候选、组合、目标、预览和当前版本。恢复有独立的 `racing.previewRestore` 和 `racing.restore` | [E29](../../../e2e/fullstack/29-delivery.spec.ts)、[Git 交付](../../../crates/rover-git/src/delivery/delivery_tests.rs)。验证冲突、写入中断、重新打开、恢复预览，以及评分期间多页面只读刷新 |
| C12 失败语义 | 原稿的错误名是面向交互的分类。客户端应根据实际 RPC 错误码、返回数据与当前状态显示操作。找不到回执不能自动证明没有产生外部副作用。写入结果不确定时停止重放，允许核实和保留现场 | [E35](../../../e2e/fullstack/35-lifecycle.spec.ts)、[E38](../../../e2e/fullstack/38-snapshot-races.spec.ts)、[E69](../../../e2e/fullstack/69-schedule-receipts.spec.ts)、[E73](../../../e2e/fullstack/73-submission-recovery.spec.ts)、[E99](../../../e2e/fullstack/99-workflow-start.spec.ts) 和 [周报](../../../e2e/bi/weekly.spec.ts)。检查取消、限流、重启、迟到结果和重复批准 |

## 待办与收件人

会话之间默认没有共享聊天记录。用户新建的普通会话可以独立输入。委派出的子 Agent 使用所属发起会话收集决定，查看页不会额外收取一份答案。待办列表能跨会话定位，实际提交仍需与来源会话、请求、当前角色及有效期相符。对没有待办控制协议的外部助手，只能使用该助手已暴露的操作。无法确认目标时保留原稿，并显示重新选择入口。
