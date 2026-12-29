# PrismRover 的产品边界与实现复核

[验收入口](README.md) · [工作台实拍](workbench.md) · [权限和升级](protocol.md) · [原始对照与源码位置](../09-baselines.md)

**本地优先的多 Agent 开发工作台。** 没有模型时，用户仍能在项目中编辑文件、运行终端、审查 Git 变更和使用不依赖模型的流程。有模型时，可用 CLI、协议适配器或已配置的 API 端点完成任务。自定义端点和自建网关是接入已有服务的方式。主机维护运行、授权、回执和恢复，桌面与 Android 在各自权限内查看或操作同一份工作。可选的协调服务只承担连接协调与唤醒。

## 从入口到持久化

```mermaid
flowchart TB
  UI["桌面工作台 / Android"] --> Native["Tauri 原生传输与密钥存储"]
  Native -->|"本地或已授权直连"| Host["proverd 鉴权与请求分发"]
  CLI["prover CLI / 受控 MCP 桥"] --> Host
  Host --> Agent["Agent 适配器 · 轮次 · 排队"]
  Host --> Flow["流程 · 触发器 · 可恢复执行"]
  Host --> Git["工作树 · 审查 · 采纳"]
  Host --> Store[("主机 SQLite 事件、版本和回执")]
  Agent --> Policy["角色、审批、工具和对象检查"]
  Flow --> Policy
  Policy --> Tool["宿主工具 / 允许的插件工具"]
  Store -.->|"补读与重连"| Host
  Native -.->|"信令和唤醒"| Coord["可选协调服务"]
```

| 状态由谁维护 | 关键责任 | 从哪里跟踪 |
|---|---|---|
| 主机连接 | 设备身份和角色、连接关闭、终端控制归属、请求可见性 | [连接授权](../../../crates/rover-net/src/access.rs) · [控制面](../../../apps/proverd/src/rpc.rs) |
| 原生壳与前端 | 主机信任、重连和恢复校验，按主机隔离本机布局与草稿。切换主机时丢弃迟到的旧响应 | [原生壳](../../../apps/native/src-tauri/src/) · [恢复校验](../../../apps/web/src/transport/syncRecovery.logic.ts) · [跨主机回归](../../../e2e/fullstack/82-host-continuity.spec.ts) |
| 会话与运行 | 普通会话独立。委派、分叉、恢复和引用显式建立来源关系。实现各运行时真正支持的能力 | [运行管理](../../../crates/rover-agent/src/manager/) · [委派](../../../apps/proverd/src/delegation_rpc.rs) · [工具目录](../../agent-tools.md) |
| 主机存储 | 会话事件、待决事项、草稿授权、历史、版本、操作回执。运行时占用与侧栏完成标记分开 | [存储实现](../../../crates/rover-store/src/) · [完成标记](../../../e2e/fullstack/117-session-marks.spec.ts) |
| 资源与交付 | 工作树身份、候选版本、文件快照、差异预览、校验及目标写入。选择方案不会自动删除其他候选 | [Git](../../../crates/rover-git/src/) · [交付](../../../apps/proverd/src/delivery_rpc.rs) · [验收](../../../e2e/fullstack/29-delivery.spec.ts) |
| 宿主与扩展 | 面板及命令按启用范围加载。宿主控制调用者、审批、模型披露、取消、升级与停用 | [插件](../../../apps/proverd/src/plugin_rpc.rs) · [服务桥](../../../apps/proverd/src/extension_rpc.rs) · [BI 交付边界](bi-release.md) |
| 调度器 | 受理手动启动、定时、外部触发、工作流等待与恢复，重新校验定义和执行目标 | [编排](../../../crates/rover-orchestrator/src/) · [已发布工作流](../../../e2e/fullstack/99-workflow-start.spec.ts) |

## 交互取舍

下表以两份本地快照为参照。编号对应 [B01–B21](../09-baselines.md) 的文件和行号。列出的取舍只应用于 PrismRover。对照依据是源代码和验收路径，没有在三个产品间开展同条件的用户实验。

| 用户动作 | Orca 的参照 | T3 Code 的参照 | PrismRover 采用的做法及代价 |
|---|---|---|---|
| 找到并继续工作，B01–04 | 工作树内组织工具与聊天 | 独立 Thread，可跨项目分组 | 项目与分组同屏。分组不授予读取权限。需要他处背景时显式引用，换取可预期的隔离 |
| 同时交给多个助手，B05–06 | 进入子任务查看进度 | 请求归属原发起会话 | 普通会话各自独立。只有委派建立父子关系。子页只读，在发起会话一次处理一项，其他问题、原输入和滚动位置分开保留 |
| 长时间聊天，B07–09 | 指令可插在行内、活动可折叠 | 分组有轮次边界，按焦点分派按键 | 活动、回答、问题与产物分层。明确区分排队、引导和中断。快捷键保留输入法、富文本及终端优先级，见 [105 条映射](shortcuts.csv) |
| 换设备继续，B10–12、B21 | 面板恢复，通知定位原对象 | 在当前能力范围查看和处理工作 | 接续对象和位置，屏幕布局留在各端。未保存内容按需取副本，保留两稿。只展示真实可取得的额度，缺数据时标明未知或过期 |
| 改代码或看板，B13–14 | 新建工作树时保留输入，比较磁盘变化 | 区分审查范围和写权限 | 以具体版本审查或组合。文件、片段、图表及其依赖都需要复验。目标变化时重新预览，恢复也需要明确选择 |
| 装入专业能力，B15–17 | 检查来源、更新差异、回退 | 宿主校验隔离面板请求 | 第三方只允许声明式内容和固定隔离预览。代价是不能用一个下载包执行任意程序。官方服务单独验签，安装不会自动授权查询 |
| 自动化，B18–20 | 调度、目标、漏跑和去重 | 步骤、等待、分支、回执 | 列表和画布交给同一个主机调度器。工作流只能使用其允许的工具。外部修改、撤权或收件方变化需重新检查，避免无人值守时借用聊天权限 |

## 从用户动作判断下一步

这里描述可观察的顺序。各层实际枚举以 [协议](../../../packages/protocol/schema.ts) 为准。

1. **消息**　编辑草稿 → 冻结接收范围和引用 → 发送或入队 → 主机领取 → 核验能力与授权 → 执行或暂停。撤回与领取只能有一方成功。确认丢失时查原请求的结果，切换会话不会重定向已排队内容。见 [排队](../../../e2e/fullstack/36-queue-authorization.spec.ts) 和 [并发撤回](../../../e2e/fullstack/84-withdraw-race.spec.ts)。
2. **等待用户**　发起者收到带来源的待办 → 用户选择、填写或明确跳过 → 主机对原请求写回执 → 刷新其余待办。审批拒绝、问答跳过、折叠卡片、停止执行是四个不同动作。另一设备先答或目标消失时保留未提交内容并刷新状态。见 [回执](../../../e2e/fullstack/108-decision-receipts.spec.ts)。
3. **断线**　先确认连接身份、版本与恢复位置 → 拉取缺口或当前快照 → 恢复订阅 → 检查控制权。撤权后旧连接不得继续接收原权限内容。原生助手自己的对话标识失效时，工作台历史仍可查看，但不能声称已恢复原生运行。见 [连接](../../../e2e/fullstack/01-auth-and-reconnect.spec.ts) 和 [原生会话](../../../e2e/fullstack/40-native-lineage.spec.ts)。
4. **交付**　指定候选与目标 → 比较和选择 → 生成组合 → 复验 → 确认并应用。工作树、分支、内容或候选变化时旧确认无效。提交、清理和覆盖原文件分别受控。见 [竞争变化](../../../e2e/fullstack/38-snapshot-races.spec.ts) 和 [已审提交](../../../e2e/fullstack/66-reviewed-commit.spec.ts)。
5. **自动执行**　主机发布固定定义 → 到期或收到合规触发 → 去重并核对目标 → 执行步骤或等待用户 → 记录产物及回执。重启时先查询回执，结果未知的外部写操作不自动重复。见 [调度回执](../../../e2e/fullstack/69-schedule-receipts.spec.ts) 和 [流程待办](../../../e2e/fullstack/100-workflow-inbox.spec.ts)。

## 兼容边界

- 老客户端可能不认识新事件或没有入口。主机始终在执行点检查当前权限。升级前后以实际版本与能力为准，客户端无法确认状态时保留草稿，避免退回无范围的写请求。
- 终端里的外部程序具有自身的工具、会话和沙箱。工具目录统计只覆盖工作台公布的工具，不能证明每个外部程序都按同样方式运行。
- 第三方扩展按 [SDK 1.5](../../../packages/extension-api/README.md) 打包。BI 专业服务归发布方维护。真实签名、官方服务行为和平台包尚待独立验收，详见 [BI 放行条件](bi-release.md)。

## 从参照功能找到验收证据

每行第一列链接到对应的 Orca 和 T3 Code 源码对照，最后一列指向本次 PrismRover 场景和测试。下面的步骤用于复查行为，不对三个产品作主观评分。

| 功能 | 在 PrismRover 中如何复核 | 证据 |
|---|---|---|
| [B01 组织与工作区](../09-baselines.md#b01) | 在侧栏把两个项目的会话放进一个组，再切回项目打开终端。聊天与执行目录仍归各自的主机。 | [V15](acceptance.md#v15) · [V16](acceptance.md#v16) · [V23](acceptance.md#v23) |
| [B02 来源与离线归类](../09-baselines.md#b02) | 在一个主机离线时调整分组，再恢复连接。核对每个成员的同步结果和版本冲突，保留手工调整。 | [V05](acceptance.md#v05) · [V15](acceptance.md#v15) |
| [B03 上下文起点](../09-baselines.md#b03) | 在同组新建、从指定消息分叉、委派给助手。只有后两种具有显式来源。分组不把其他聊天内容交给模型。 | [V15](acceptance.md#v15) · [V18](acceptance.md#v18) |
| [B04 跨会话读取](../09-baselines.md#b04) | 选择另一会话的片段，切换收件人再发送。检查实际接收的内容、能力不足时的快照和失效后的处理。 | [V08](acceptance.md#v08) · [V09](acceptance.md#v09) · [V19](acceptance.md#v19) |
| [B05 委派与结果](../09-baselines.md#b05) | 同时委派四项，打开某项的只读详情，回到发起会话继续。打开标签不能改变运行的归属。 | [V03](acceptance.md#v03) · [V18](acceptance.md#v18) |
| [B06 Needs You](../09-baselines.md#b06) | 交错处理多个提问和审批。切换时保留每项草稿，折叠后仍能找回，拒绝或跳过只处理该条。 | [V03](acceptance.md#v03) · [V17](acceptance.md#v17) · [V40](acceptance.md#v40) |
| [B07 正文与活动](../09-baselines.md#b07) | 边输出边阅读旧消息，折叠工具过程或定位文件，核对正文、计划和滚动位置。缺少结构化活动时不伪造。 | [V21](acceptance.md#v21) · [V22](acceptance.md#v22) · [V42](acceptance.md#v42) |
| [B08 排队或引导](../09-baselines.md#b08) | 发送、撤回或引导。助手不能原生引导时保留排队和独立的中断选择，断线后先查原回执。 | [V01](acceptance.md#v01) · [V06](acceptance.md#v06) · [V07](acceptance.md#v07) |
| [B09 快捷键与指令](../09-baselines.md#b09) | 在中文输入法、搜索、编辑、终端和模型菜单之间切换。核对每次按键由哪个控件消费，悬停不提交选项。 | [V19](acceptance.md#v19) · [V20](acceptance.md#v20) |
| [B10 草稿保护](../09-baselines.md#b10) | 同时从两个窗口开始写首条消息，再换设备和模型。草稿保留独立版本，接收者不一致时先确认。 | [V08](acceptance.md#v08) · [V25](acceptance.md#v25) |
| [B11 阅读与专业布局](../09-baselines.md#b11) | 打开专业文档、手动锁定布局再到另一设备接续。布局独立，未保存的版本可以另开草稿。 | [V16](acceptance.md#v16) · [V24](acceptance.md#v24) · [V25](acceptance.md#v25) · [V30](acceptance.md#v30) |
| [B12 配额与重置](../09-baselines.md#b12) | 切换助手、账号或主机并让旧请求迟到。只呈现当前有依据的剩余额度和重置时间，限流时检查冷却。 | [V22](acceptance.md#v22) · [V36](acceptance.md#v36) |
| [B13 建树与审查](../09-baselines.md#b13) | 隔离带改动的原工作区，从多个结果选择文件、片段或图表。预览后再改目标，旧证据失效。图表仅验契约。 | [V10](acceptance.md#v10) · [V11](acceptance.md#v11) · [V31](acceptance.md#v31) · [V34](acceptance.md#v34) |
| [B14 编辑与外部变化](../09-baselines.md#b14) | 在第二个窗口修改同一文档，再保存第一个窗口的旧版。保留原稿，恢复副本不会执行 SQL。 | [V24](acceptance.md#v24) · [V30](acceptance.md#v30) |
| [B15 插件分发与运行](../09-baselines.md#b15) | 核对发布者、版本、实际贡献和所需权限，试装不符合约束的包。正式 BI 服务仍受独立发行条件限制。 | [V27](acceptance.md#v27) · [V29](acceptance.md#v29) · [V33](acceptance.md#v33) |
| [B16 工具与调用者](../09-baselines.md#b16) | 分别从 UI、模型和工作流请求工具。确认只读范围、收件方、查询与对外发送边界，不把一次审批扩大给其他调用者。 | [V08](acceptance.md#v08) · [V29](acceptance.md#v29) · [V32](acceptance.md#v32) |
| [B17 更新与停用](../09-baselines.md#b17) | 在服务忙时替换版本，释放后再升级。新包重新授权，未知格式和旧草稿保留，停用后不再分发调用。 | [V28](acceptance.md#v28) · [V29](acceptance.md#v29) |
| [B18 简单定时](../09-baselines.md#b18) | 主机新建计划，控制设备查看或暂停。切换检出目标、重启或错过执行后，复查绑定、授权和重复触发。 | [V05](acceptance.md#v05) · [V36](acceptance.md#v36) · [V43](acceptance.md#v43) |
| [B19 可视化编排](../09-baselines.md#b19) | 切换列表与画布，先试运行再发布。核对分支条件、输入类型、失败路径和正在执行的冻结版本。 | [V04](acceptance.md#v04) · [V35](acceptance.md#v35) · [V37](acceptance.md#v37) |
| [B20 审批后复查](../09-baselines.md#b20) | 等待决定时改变权限、分支或参数，核对主机重新检查后的结果。网络断开不推断操作成功。 | [V03](acceptance.md#v03) · [V04](acceptance.md#v04) · [V36](acceptance.md#v36) |
| [B21 移动接续](../09-baselines.md#b21) | 模拟器离线收到提醒，点击后重新直连。通知本身无业务内容。撤销后即使有旧提醒也不能读出新请求。 | [V13](acceptance.md#v13) · [V14](acceptance.md#v14) · [V26](acceptance.md#v26) · [V40](acceptance.md#v40) · [V41](acceptance.md#v41) |
