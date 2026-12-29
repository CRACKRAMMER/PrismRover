# 06　分阶段执行清单

[实施手册](README.md) · [执行清单](06-execution.md) · [验收](07-verification.md) · [评审索引](08-findings.md)

把本章作为 Gemini Neon 的实施队列。每次领取一个依赖已通过的任务，先复现，再做最小闭环。编号按领域编排，实际顺序以依赖为准。每张卡可以拆成多个小提交，不能把跨语言协议和对应授权检查拆成可单独发布的半成品。所有任务当前均为**待实施**。

## 开始前的四项约定

1. 仅读写 [范围白名单](README.md) 中与当前任务有关的 PrismRover 文件。在自己的工作分支上保留用户已有修改。不要执行清树、回滚用户改动、发布、上传或修改参考工程。
2. 每个问题先在最近的快速层写永久反例，记录失败原因。若已被修复，给出对应测试和证据。无法复现的假设可以被否证，写明基线与依据。
3. 每个切片给出最小可观察结果、失败分支、升级及回退、用户可见差异和对应验收编号。状态只用待实施、进行中、待验证、已验证、受阻和已否证。命令退出码与场景断言都通过才可记已验证。
4. 每阶段复盘 [评审索引](08-findings.md) 和 [验收门槛](07-verification.md)。四端从 P0 开始维护同一协议。不能把平台差异都留到最后，也不能以一个平台的通过替代另一个。

## 推荐顺序

| 阶段 | 可开始的工作与依赖 | 完成标志 |
|---|---|---|
| P0 保护已有工作 | T00 后先做 T06、T07、T08。T07 完成备份保护后再做 T01。随后接 T02、T03、T05，最后 T04。 | 风险 P0 的 13 条全部有阻断性测试。旧消费者不误领新任务，无法确认安全时不写入。 |
| P1 统一交互 | T10 确立对象身份，T11 至 T17 分别补答题、委派、输入、时间线、工作台、草稿和通知。 | 设备、项目和会话来回切换可还原操作对象与草稿。 |
| P2 插件和审查 | T20 建立清单和隔离边界，T21 与 T22 分别验证调用和文档，再做 T23。 | 两个 SDK 样例、一个组合交付流程和一次恢复演练。 |
| P3 BI 与自动化 | 从 T30 开始走单看板。T32 可独立验证画布，再接 T31、T33、T34。 | 无模型周报与异常分析都有可复查的输入、授权、结果和恢复证明。 |
| P4 四端放行 | T40、T41、T42 是持续运行的复验清单。T43 最终核对。 | 平台、安装、真实交互和故障恢复分别给出结论。 |

较早实现的能力必须复用后续同一条执行路径。例如 T05 先把未受控工具拒掉，T21 完成正式接入时再按同一策略放开。T06 先保护现有写入，T23 才提供组合采纳。T03 先修现有目标绑定，T33 复用这些规则。阶段推进时保留所有已通过的反例。

**建议切换策略。** 按主机和协议能力逐域开关，依次做对照读取、暂停旧写、排空租约、激活唯一新写入口、验证回执和恢复后扩大范围。任何权限、身份和写入保护都不能被开关关闭。旧结构无法表达新对象时保留只读兼容视图。

## P0　保护已有工作

<a id="t00"></a>

### T00　锁定实施基线并建立反例

**前置**　无　　**验收**　[V00](07-verification.md#v00)

**主要位置**　`AGENTS.md`、`.github/workflows/ci.yml`、`scripts/check-invariants.mjs`、`e2e/fixtures/`、`apps/proverd/src/rpc_tests.rs`

记录实现时的提交、工作区状态、已有测试和依赖版本。先用临时目录和本地替身复现，区分原有失败、可否证假设和新增失败。建立两台测试主机、两种配对角色、两个重名项目、相同相对路径和异步时钟的夹具。对失效的锚点按符号重新定位，禁止还原用户改动。

- **交付证据**　基线表、每条风险的复现层和原件摘要。若现有脚本会碰真实环境则隔离后再运行，无法隔离时标阻塞。
- **失败时**　清理本轮独有的临时进程和目录，原工作树保持原样。

<a id="t01"></a>

### T01　把受理、投递与完成分开

**前置**　[T07](#t07)　　**验收**　[V01](07-verification.md#v01)、[V02](07-verification.md#v02)

**评审**　[P1-47](08-findings.md#p1-47)、[P1-56](08-findings.md#p1-56)、[P1-57](08-findings.md#p1-57)、[P2-07](08-findings.md#p2-07)

**主要位置**　`crates/rover-store/src/{cqrs,decider,migrations}.rs`、`crates/rover-orchestrator/src/automations.rs`、`apps/proverd/src/rpc.rs`

先给旧消费端增加类型白名单、错误回传和租约代次，再开放新作业。建立主体、命令摘要、接收者、版本、外部操作键与原回执的事务关联。新建并首发使用同一意图键，重复请求读原回执。等待外部确认时不持有写事务。执行新增迁移前同时落实 T07 的备份要求。

- **交付证据**　杀在持久化前后、受理后丢响应、晚完成、双领取、未知类型五组证据。旧回执不能指向最新一轮。
- **失败时**　禁发新类型，保留已落盘事实。未知结果挂起核实，旧程序不消费新队列。

<a id="t02"></a>

### T02　冻结运行版本并修复人工决定

**前置**　[T01](#t01)　　**验收**　[V03](07-verification.md#v03)、[V04](07-verification.md#v04)

**评审**　[P0-09](08-findings.md#p0-09)、[P0-10](08-findings.md#p0-10)、[P0-11](08-findings.md#p0-11)、[P1-31](08-findings.md#p1-31)、[P1-38](08-findings.md#p1-38)

**主要位置**　`apps/proverd/src/{ecosystem_rpc,main}.rs`、`crates/rover-orchestrator/src/workflows.rs`、`crates/rover-store/src/ecosystem.rs`、`apps/web/src/components/modals/WorkflowsPanel.tsx`

创建不可变运行定义和步骤 ID，持久化每次请求身份、输入版本、截止时间与决定。用明确数据类型处理同意、拒绝与跳过。原子消费决定并安排后续。取消先失效尝试，再收尾活动资源。只在匹配的 Agent 轮次真实结束后继续。

- **交付证据**　运行 v1 等待期间重排 v2，双设备竞答、重启、过期、取消和旧回包均不推进错误节点。
- **失败时**　禁用无法绑定的新决定提交。旧等待项保留，要求重新确认，不补默认许可。

<a id="t03"></a>

### T03　让每次触发都有准确目标

**前置**　[T01](#t01)、[T06](#t06)　　**验收**　[V05](07-verification.md#v05)

**评审**　[P0-01](08-findings.md#p0-01)、[P0-02](08-findings.md#p0-02)、[P1-10](08-findings.md#p1-10)、[P1-11](08-findings.md#p1-11)

**主要位置**　`crates/rover-orchestrator/src/automations.rs`、`crates/rover-protocol/src/v2.rs`、`apps/web/src/components/inspector/ConnectorsPanel.tsx`、`apps/web/src/components/modals/SessionSettings.tsx`

统一定时、事件和单次入口。冻结主机、项目、目录、会话策略、助手实例、模型、原时点和错过策略。新建、复用、独立工作树三条路径分别实现。缺少绑定就暂停，先确保目录可用再创建会话。存真正受理结果。

- **交付证据**　被删目标、创建失败、休眠、替换助手、重复事件均有逐条结果。无回退到首项，未选项目无写入。
- **失败时**　暂停未知目标的计划，保留定义和最后运行记录。

<a id="t04"></a>

### T04　统一各接收者的可撤回队列

**前置**　[T01](#t01)、[T02](#t02)、[T05](#t05)　　**验收**　[V06](07-verification.md#v06)、[V07](07-verification.md#v07)

**评审**　[P1-19](08-findings.md#p1-19)、[P1-33](08-findings.md#p1-33)、[P1-34](08-findings.md#p1-34)、[P1-35](08-findings.md#p1-35)、[P1-36](08-findings.md#p1-36)、[P1-37](08-findings.md#p1-37)、[P1-39](08-findings.md#p1-39)、[P1-46](08-findings.md#p1-46)、[P1-48](08-findings.md#p1-48)

**主要位置**　`crates/rover-store/src/decider.rs`、`crates/rover-agent/src/{manager,delegation}.rs`、`apps/web/src/store/{outbox,threadDrafts,useV2Store}.ts`、`apps/web/src/components/canvas/Composer.tsx`

冻结有序正文、附件、引用与接收者。编辑、撤回、领取、归档和移入回收站共享版本条件。受理后才清当前版本稿。原生引导能力缺失时转排队，中断并发送必须等待退出确认。统一桌面和手机的已领取状态。对齐竞速名单字段。

- **交付证据**　双设备撤回和领取并发只会有一个结果。离线重试、失败重编、收件方变化、多个子项等待审批均不串投。
- **失败时**　停止自动投递，允许只读查看和取回原稿。不得把已受理的内容当未发稿重送。

<a id="t05"></a>

### T05　收回浏览器上下文和工具调用的隐式权限

**前置**　[T01](#t01)、[T08](#t08)　　**验收**　[V08](07-verification.md#v08)、[V09](07-verification.md#v09)

**评审**　[P0-08](08-findings.md#p0-08)、[P0-12](08-findings.md#p0-12)、[P1-16](08-findings.md#p1-16)、[P1-28](08-findings.md#p1-28)、[P1-32](08-findings.md#p1-32)

**主要位置**　`crates/rover-net/src/{access,engine_bridge}.rs`、`crates/rover-agent/src/{delegation,manager}.rs`、`apps/proverd/src/{main,rpc}.rs`、`crates/rover-platform/src/lib.rs`

集中核验当前连接身份、项目根、线程、动作、数据范围与撤权代次。补足 UI、CLI、MCP、工作流与子 Agent 相同的校验。移除未显式选择的浏览器上下文。引用先由主机复核来源，无法复核就阻止外发。已有工具先统一拒绝无权路径。

- **交付证据**　跨会话标记未误发，撤权后重放、扩参和越范围引用调用数为零。子 Agent 无法越过发起方能力。
- **失败时**　关闭不具备共同校验的入口，原有本地只读功能继续提供。

<a id="t06"></a>

### T06　先堵住破坏性写入和自动清理

**前置**　[T00](#t00)　　**验收**　[V10](07-verification.md#v10)、[V11](07-verification.md#v11)

**评审**　[P0-03](08-findings.md#p0-03)、[P0-04](08-findings.md#p0-04)、[P0-05](08-findings.md#p0-05)、[P0-06](08-findings.md#p0-06)、[P0-13](08-findings.md#p0-13)

**主要位置**　`apps/proverd/src/{rpc,swarm_rpc}.rs`、`crates/rover-git/src/{checkpoint,manager}.rs`、`crates/rover-orchestrator/src/{racing,swarm}.rs`

先禁用选择候选时的强制清理及隐式提交。查找不全必须失败。破坏性 RPC 入口和实际执行路径双重检查，统一 checkout 锁与活动写入排斥。对照真实索引、共享目录和未跟踪文件做恢复预览，备份失败拒绝写入。

- **交付证据**　多工作树、同实际路径、未合并分支、暂存与未暂存并存。检查用户文件、HEAD、索引和共享目录，不能只断言返回成功。
- **失败时**　停写并保留所有候选和恢复材料。只能退回预览，不恢复自动清理。

<a id="t07"></a>

### T07　验证迁移与稳定数据标识

**前置**　[T00](#t00)　　**验收**　[V12](07-verification.md#v12)

**评审**　[P0-07](08-findings.md#p0-07)、[P1-27](08-findings.md#p1-27)、[P1-58](08-findings.md#p1-58)

**主要位置**　`crates/rover-store/src/migrations.rs`、`crates/rover-platform/src/service.rs`、`apps/proverd/src/rpc.rs`、`apps/web/src/platform/runtime.ts`

在 T01 第一次新增表前交付可恢复的迁移壳。备份条件涵盖新增的破坏性或不可逆格式变化，副本核对旧库。插件数据以稳定项目及插件 ID 定位，执行缓存另行分区。通用导入按实际写入验收。禁止开发旧 BI 导入或清除独立版数据。

- **交付证据**　测试迁移两次、执行中断、备份失败、替换服务包、移动目录、回退只读。历史有内容但不能导入时不新建空项目或会话。
- **失败时**　冻结不兼容写入，保留新库及一致备份。副本恢复，不能用旧库直接覆盖新工作。

<a id="t08"></a>

### T08　固定连接身份、授权与回放边界

**前置**　[T00](#t00)　　**验收**　[V13](07-verification.md#v13)、[V14](07-verification.md#v14)

**评审**　[P1-59](08-findings.md#p1-59)、[P1-60](08-findings.md#p1-60)、[P1-61](08-findings.md#p1-61)

**主要位置**　`crates/rover-net/src/{server,access,p2p,eventbus}.rs`、`apps/native/src-tauri/src/{transport,tls_pin,rtc,storage}.rs`、`apps/web/src/transport/{live,ws}.ts`

逐一核对认证、Origin、凭据来源、固定指纹和设备降级。隔离主机游标和连接代次，区分可见数据和扫描进度。回放与实时路径同等过滤，落后时通过受权快照补齐。正式壳不进入 URL 令牌兼容分支。用安全字符串边界完成协议解析。

- **交付证据**　重连、旧回包、跨主机同号、角色变更、长断线、多语种输入、错误指纹和不合规来源全部有正反例，敏感值不出原生边界。
- **失败时**　断开未能证明身份的连接，禁用私有增量，改为受权全量同步。不得放宽证书或改用中转。

## P1　统一交互

<a id="t10"></a>

### T10　独立会话与跨主机分组

**前置**　[T04](#t04)、[T08](#t08)　　**验收**　[V15](07-verification.md#v15)、[V16](07-verification.md#v16)

**评审**　[P1-05](08-findings.md#p1-05)、[P1-20](08-findings.md#p1-20)、[P1-44](08-findings.md#p1-44)、[P1-45](08-findings.md#p1-45)、[P1-64](08-findings.md#p1-64)、[P2-03](08-findings.md#p2-03)

**主要位置**　`apps/web/src/store/{useWorkbenchStore,useV2Store,projects,folders}.ts`、`apps/web/src/components/layout/Sidebar.tsx`、`apps/proverd/src/rpc.rs`

把会话归属、来源、组织关系和阅读位置拆开。侧栏同屏展示分组与项目。恢复最近主机和已打开项目，打开目录不建空会话。分组操作按主机验证并逐项同步，手动归类优先。历史和批量操作绑定捕获时的对象。同时核对 task 和 orchestrator 两套查询及写入字段，先统一适配再关联来源。

- **交付证据**　同组不同主机不共享模型上下文。离线改组、改名、手工调整、恢复、回收和返回锚点均无错位。
- **失败时**　退到按项目浏览，保留分组映射与离线冲突，不把分组删除翻译为删除会话。

<a id="t11"></a>

### T11　统一 Needs You 与底部草稿

**前置**　[T02](#t02)、[T04](#t04)、[T10](#t10)　　**验收**　[V03](07-verification.md#v03)、[V17](07-verification.md#v17)

**评审**　[P1-01](08-findings.md#p1-01)、[P1-02](08-findings.md#p1-02)、[P1-03](08-findings.md#p1-03)、[P1-04](08-findings.md#p1-04)、[P1-65](08-findings.md#p1-65)、[P2-01](08-findings.md#p2-01)

**主要位置**　`apps/web/src/components/canvas/{BottomInteractionDock,GlobalNeedsYouPopup,MainCanvas,Composer}.tsx`、`apps/web/src/components/canvas/needsYou.logic.ts`、`apps/proverd/src/rpc.rs`

将单例弹窗替换为按请求定位的列表和单张答题卡。请求稿按题保存。空白主输入栏缩成一行，正文、附件、焦点和 IME 独立。请求分为回答、审批和审查。结构化回调与文本提问分开处理。回答、跳过、拒绝、收起和停止都有明确结果。复用 needsYou.list 和 needsYou.updated。欠缺状态来源时仅标待刷新。

- **交付证据**　四个请求交错到达，另一设备先回答。当前草稿不覆盖，过期操作不改下一项。隐藏后可回到准确问题。
- **失败时**　回到按 ID 打开的窄版决定视图。不得恢复以数组首项为目标的逻辑。

<a id="t12"></a>

### T12　把委派与分叉分开

**前置**　[T05](#t05)、[T11](#t11)　　**验收**　[V18](07-verification.md#v18)

**评审**　[P1-17](08-findings.md#p1-17)、[P1-21](08-findings.md#p1-21)、[P1-22](08-findings.md#p1-22)、[P1-23](08-findings.md#p1-23)、[P1-24](08-findings.md#p1-24)、[P1-25](08-findings.md#p1-25)、[P1-26](08-findings.md#p1-26)

**主要位置**　`apps/proverd/src/delegation_rpc.rs`、`crates/rover-agent/src/{delegation,manager,providers}.rs`、`apps/web/src/components/canvas/{DelegationCard.tsx,delegationCard.logic.ts}`

建明确委派边和冻结批次。外部助手按能提供的 ID 和能力接入。人数入口和总览都打开右侧只读详情。问题、最终结果与手动指定的转达均路由回发起者。普通分叉从指定消息创建独立上下文，不继承授权或取消链。

- **交付证据**　并发成功、等待、失败、未知、嵌套、晚到和重试不串轮次。新一批不覆盖上一批的结果，停止不影响手动分叉。
- **失败时**　退为只读记录与原生入口，原委派边和已答回执保留。

<a id="t13"></a>

### T13　输入、模型、引用与快捷键共用动作注册表

**前置**　[T04](#t04)、[T05](#t05)、[T10](#t10)　　**验收**　[V19](07-verification.md#v19)、[V20](07-verification.md#v20)

**评审**　[P1-41](08-findings.md#p1-41)、[P1-42](08-findings.md#p1-42)、[P1-43](08-findings.md#p1-43)、[P2-04](08-findings.md#p2-04)、[P2-05](08-findings.md#p2-05)、[P2-06](08-findings.md#p2-06)

**主要位置**　`apps/web/src/components/canvas/{PromptInput,ProjectReference,Composer,PromptExtras}.tsx`、`apps/web/src/components/canvas/promptInput.logic.ts`、`apps/web/src/components/modals/Shortcuts.tsx`、`apps/native/src-tauri/src/{lib,tray}.rs`

采用第 02 章的前缀和触发规则。文档节点是发送、复制、重编、引用预览和草稿恢复的共同来源。键盘和菜单调用相同动作。悬停只导航，选定才写配置。自定义模型放设置。建立基线按键、适用平台、冲突及替代动作清单。

- **交付证据**　中英文混排、命令中插、拖放顺序、列表退格、按键优先级、未知标记降级、旧快捷键保留均有断言。
- **失败时**　保留可逆文本和附件清单。禁用冲突按键，不删除自定义映射或自动重发。

<a id="t14"></a>

### T14　时间线、上下文与真实额度

**前置**　[T08](#t08)、[T10](#t10)　　**验收**　[V21](07-verification.md#v21)、[V22](07-verification.md#v22)

**评审**　[P1-08](08-findings.md#p1-08)、[P1-09](08-findings.md#p1-09)、[P1-40](08-findings.md#p1-40)、[P1-55](08-findings.md#p1-55)、[P2-02](08-findings.md#p2-02)、[P2-09](08-findings.md#p2-09)

**主要位置**　`apps/web/src/components/canvas/{ChatParts,EventTimeline}.tsx`、`apps/web/src/store/{threadEvents.logic,useStreamingStore}.ts`、`apps/web/src/components/workspaces/UsageWorkspace.tsx`、`crates/rover-agent/src/{manager,rate_limit_guard}.rs`

分段归并结构化事件，按轮次与调用身份配对。流式 Markdown 与活动摘要独立。计划和压缩只认真实事件。支持复制、重编、从此分叉和文件审查。分离上下文、历史成本、限流与可用额度。默认显示最低有效余量，可自定义。

- **交付证据**　跨轮相同调用 ID、超长历史、状态恢复、无额度、过期与重置不重复。聊天区无 PTY 控制序列或隐藏转交提示。
- **失败时**　优先展示已确认的正文与时间顺序，关闭异常聚合和失真指标。

<a id="t15"></a>

### T15　标签与底层运行生命周期解耦

**前置**　[T06](#t06)、[T10](#t10)　　**验收**　[V23](07-verification.md#v23)、[V24](07-verification.md#v24)

**评审**　[P1-18](08-findings.md#p1-18)、[P1-51](08-findings.md#p1-51)、[P1-52](08-findings.md#p1-52)、[P1-53](08-findings.md#p1-53)、[P1-54](08-findings.md#p1-54)

**主要位置**　`apps/web/src/components/documents/{DocumentStage,Browser}.tsx`、`apps/web/src/components/inspector/PtyPanel.tsx`、`apps/web/src/components/pty/TerminalView.tsx`、`crates/rover-net/src/{server,engine_bridge}.rs`

总览只保留入口，资源按需打开右侧标签。文件、Git、终端保持易达，移除子 Agent 标签左边固定工具图标。关闭视图只解绑观察者。进程真正退出后收起空闲未固定标签。浏览器、端口、终端按稳定身份恢复，控制与观察分离。

- **交付证据**　跨设备只读重连不重置尺寸。切换标签与关窗口不杀进程。显式停止可回收。浏览器断线可恢复原对象。
- **失败时**　停自动重连与自动关页，保留显式重连、终止和日志。

<a id="t16"></a>

### T16　设备授权下的草稿及工作接续

**前置**　[T08](#t08)、[T10](#t10)、[T13](#t13)、[T15](#t15)　　**验收**　[V25](07-verification.md#v25)

**评审**　[P1-49](08-findings.md#p1-49)、[P1-50](08-findings.md#p1-50)

**主要位置**　`apps/web/src/store/{promptStash,threadDrafts,documents,terminalTabs}.ts`、`apps/web/src/components/mobile/`、`apps/proverd/src/rpc.rs`、`apps/native/src-tauri/src/storage.rs`

本地持久与授权同步分层。按节点、设备与对象维护草稿版本、附件占位、撤权代次、内容基线和冲突副本。恢复阅读锚点和视图目标，保留设备布局。恢复未保存文档先产生个人副本。

- **交付证据**　A、B 离线改同一稿，C 未授权。可见冲突保留两版，C 获取不到摘要或内容。切换主机、队列满和撤销授权均不丢原稿。
- **失败时**　暂停同步，只保留本机编辑版本。删除失效授权缓存时不能清掉作者原件。

<a id="t17"></a>

### T17　按会话路由通知并限制敏感内容

**前置**　[T08](#t08)、[T11](#t11)、[T16](#t16)　　**验收**　[V26](07-verification.md#v26)

**评审**　[P1-06](08-findings.md#p1-06)、[P1-07](08-findings.md#p1-07)

**主要位置**　`apps/web/src/platform/index.ts`、`apps/web/src/components/mobile/MobileApprovalBanner.tsx`、`apps/web/src/store/useWorkbenchStore.ts`、`apps/native/src-tauri/src/{commands,tray}.rs`

将系统通知、应用内提醒、计数、已读状态和真正待办分开。移动端只跳准确目标，语音转成可编辑草稿。静音、合并重复提醒、跨会话一键往返都不影响审批。系统和盲推只显示无业务内容提示。

- **交付证据**　手机在 A 时收到 B 的请求，通知不得向 A 投递。锁屏、失联、过期、撤权和去重全部覆盖。
- **失败时**　仅保留应用内部计数与手动刷新，原请求和返回位置不变。

## P2　插件和成果审查

<a id="t20"></a>

### T20　交付插件清单、隔离界面和 SDK

**前置**　[T05](#t05)、[T07](#t07)、[T15](#t15)　　**验收**　[V27](07-verification.md#v27)、[V28](07-verification.md#v28)

**主要位置**　`packages/extension-api/`、`packages/extension-host/`、`crates/rover-platform/`、`apps/web/src/platform/`、`apps/native/src-tauri/`

区分受信内置、声明式、隔离交互与官方原生服务。校验来源、完整性、兼容性和权限差异后暂存安装。运行时声明命令、文件编辑器、工具、引用和流程模板。项目智能建议、临时启用和全局启用分离。提供离线开发、打包、模拟宿主和卸载示范。

- **交付证据**　空白开发环境仅用公开 SDK 构造两个测试包。一个可正常使用，一个因能力或接口错误被拒。停用释放资源且不删数据。
- **失败时**　关闭动态激活，恢复上一个兼容版本。未能隔离时不运行第三方界面。

<a id="t21"></a>

### T21　统一插件代理、授权与服务调用

**前置**　[T01](#t01)、[T05](#t05)、[T20](#t20)　　**验收**　[V08](07-verification.md#v08)、[V29](07-verification.md#v29)

**评审**　[P1-62](08-findings.md#p1-62)

**主要位置**　`crates/rover-platform/src/{lib,service}.rs`、`apps/proverd/src/{main,rpc}.rs`、`packages/extension-host/`、`apps/web/src/platform/runtime.ts`

工具全名按已验证的登记表解析。所有入口经过同一策略、审批、执行前复查和结果裁剪。分开调用方、服务与模型收件人。限制 IPC、文件、网络、模型输入和持久化范围。建立进程按需启动、租约、取消、超时和故障隔离。

- **交付证据**　UI、命令、MCP、委派、工作流触发同一工具的执行身份一致。工具更版、服务拒绝、超时和权限撤销不会重复调用或扩权。
- **失败时**　关闭不兼容入口。挂起不确定写，释放进程前保护已打开的文档。

<a id="t22"></a>

### T22　宿主管理文档版本、草稿分支和引用

**前置**　[T13](#t13)、[T16](#t16)、[T20](#t20)　　**验收**　[V25](07-verification.md#v25)、[V30](07-verification.md#v30)

**评审**　[P1-29](08-findings.md#p1-29)、[P1-30](08-findings.md#p1-30)、[P2-08](08-findings.md#p2-08)

**主要位置**　`apps/web/src/store/documents.ts`、`apps/web/src/components/documents/DocumentStage.tsx`、`apps/web/src/platform/runtime.ts`、`packages/extension-api/`

每个文档、SQL 页和待应用表单都用稳定资源 ID 和独立版本。插件卸载视图前给出可恢复状态。支持版本历史、显式保存、另存、三方冲突和有序引用。区分当前视图与实际发送的选区。

- **交付证据**　切换两个文档和同一文档的两个版本，离线编辑、标签卸载及保存中续写。任何返回都不能覆盖新内容或改用最新版本。
- **失败时**　保留只读快照和草稿副本，关闭自动恢复写入。

<a id="t23"></a>

### T23　交付整套与组合采纳

**前置**　[T06](#t06)、[T14](#t14)、[T15](#t15)、[T22](#t22)　　**验收**　[V10](07-verification.md#v10)、[V11](07-verification.md#v11)、[V31](07-verification.md#v31)

**评审**　[P1-12](08-findings.md#p1-12)、[P1-13](08-findings.md#p1-13)、[P1-14](08-findings.md#p1-14)、[P1-15](08-findings.md#p1-15)

**主要位置**　`crates/rover-git/src/`、`crates/rover-orchestrator/src/{racing,swarm}.rs`、`apps/proverd/src/{rpc,swarm_rpc}.rs`、`apps/web/src/components/inspector/`

实现公共基线、候选、组合草稿、验证、预览、写入日志与冲突处理。对 Git、普通目录、版本文档提供同一交付步骤。默认应用到原目标。补齐未评分、不可验证与测试失败的展示。提交、推送、清理分离。

- **交付证据**　A 改查询、B 加测试、C 保持运行。组合后复验，注入换目标、部分写入和晚编辑，失败无原件损失。
- **失败时**　关闭应用与删除，保留预览、未交付结果及恢复日志。

## P3　BI 与自动化

<a id="t30"></a>

### T30　接入 BI 纵向流程

**前置**　[T21](#t21)、[T22](#t22)　　**验收**　[V29](07-verification.md#v29)、[V32](07-verification.md#v32)、[V33](07-verification.md#v33)

**评审**　[P1-63](08-findings.md#p1-63)

**主要位置**　`extensions/bi/（建议新建）`、`packages/extension-api/`、`crates/rover-platform/`、`apps/web/src/platform/`、`e2e/fixtures/`

先做本地 rpc1 替身和单张看板，验证加载、冻结选区、助手调用、受控修改标题与版本保存。再接兼容官方服务包，补导入、查询、专业编辑、移动只读预览、筛选、引用、静态 HTML 导出和出错恢复。BI 的领域语义由包提供。

- **交付证据**　分开提交替身与真实官方服务证据。单选、多选、跨会话、拒绝、过期、换版本、同名导出均覆盖。缺包如实写阻塞。
- **失败时**　禁用未实现能力，保留已生成文档。不得通过修改另一个仓库解除阻塞。

<a id="t31"></a>

### T31　按图表组合并核验依赖

**前置**　[T23](#t23)、[T30](#t30)　　**验收**　[V34](07-verification.md#v34)

**主要位置**　`extensions/bi/（建议新增）`、`apps/web/src/components/documents/`、`crates/rover-platform/`

对齐基线、图表、查询、筛选、字段、指标和布局，先列出直接与传递依赖。重名不同义分开解决，受影响的图表逐张标出。在独立草稿验证真实数据与联动效果，应用到指定看板版本。

- **交付证据**　缺渠道字段时拒绝应用。补齐后切换筛选并核对 88、51、37。指标改变另做决定，原候选不丢失。
- **失败时**　退回按版本对比与另存，保留组合稿和未解决依赖。

<a id="t32"></a>

### T32　可视化流程和类型检查

**前置**　[T02](#t02)、[T03](#t03)、[T20](#t20)、[T21](#t21)　　**验收**　[V35](07-verification.md#v35)

**主要位置**　`apps/web/src/components/modals/WorkflowsPanel.tsx`、`apps/web/src/components/inspector/ConnectorsPanel.tsx`、`crates/rover-orchestrator/src/workflows.rs`、`apps/proverd/src/ecosystem_rpc.rs`

统一单步与画布定义，补类型校验、依赖、条件、并行、汇合、脚本、人工步骤和模板。列表提供同等键盘操作。预览用本地输入计算可达路径与外发清单，正式发布锁定版本和权限。

- **交付证据**　无模型图可完成。断边、环、参数错、未授权脚本和未选分支均有可见结果。预览无外部写操作。
- **失败时**　停用新定义的发布，不删除草稿。保留已经冻结的旧运行。

<a id="t33"></a>

### T33　主机统一调度与恢复

**前置**　[T01](#t01)、[T02](#t02)、[T03](#t03)、[T21](#t21)、[T32](#t32)　　**验收**　[V02](07-verification.md#v02)、[V04](07-verification.md#v04)、[V05](07-verification.md#v05)、[V36](07-verification.md#v36)

**主要位置**　`crates/rover-orchestrator/src/{automations,workflows}.rs`、`crates/rover-store/src/{cqrs,ecosystem}.rs`、`apps/proverd/src/{main,ecosystem_rpc}.rs`

定时、事件与手动执行统一作用域、预算、版本、去重、错过策略、租约和回执。步骤绑定已批准工具与收件人，未选分支明确跳过。未知副作用先核实，旧轮次晚到不推进。设置中心可视化管理运行模式、调度与防休眠。

- **交付证据**　时钟前后跳变、审批跨重启、连续限流、撤权和普通会话授权隔离有记录。同一时点最多一项有效运行。
- **失败时**　停用新触发源，等待旧租约归还后切换到安全只读管理。

<a id="t34"></a>

### T34　打通无模型周报与异常分析

**前置**　[T17](#t17)、[T30](#t30)、[T31](#t31)、[T33](#t33)　　**验收**　[V37](07-verification.md#v37)

**主要位置**　`extensions/bi/（建议新增）`、`e2e/fixtures/`、`e2e/fullstack/`、`apps/web/src/components/mobile/`

用第 05 章的销售样例走完主机触发、本地汇总、异常分支、受限模型、待办、审查、拒绝或批准导出、重启接续。按一次性和明示周期授权分别验收。

- **交付证据**　四组输入得到确定分支、模型次数、实际字段和文件数。手机处理同一请求时桌面同步，去重成功。
- **失败时**　关闭异常分析或导出节点，保留本地摘要，不能静默更换接收者。

## P4　四端放行

<a id="t40"></a>

### T40　桌面原生与安装烟测

**前置**　[T08](#t08)、[T15](#t15)、[T17](#t17)、[T21](#t21)　　**验收**　[V38](07-verification.md#v38)、[V39](07-verification.md#v39)

**主要位置**　`apps/native/src-tauri/`、`scripts/smoke-desktop.py`、`scripts/smoke-engine.mjs`、`scripts/smoke-rtc.py`、`.github/workflows/ci.yml`、`.github/workflows/release.yml`

复用隔离 WebKitGTK、Tauri 驱动和本地密钥环测试。增加有托盘宿主与无托盘、真实受控证书、存储失败、引擎复用与升级排空、文件选择和插件进程关闭。Windows 和双架构 macOS 按独立平台出安装与交互证据。

- **交付证据**　可证明原生 UI、Sidecar、密钥环与指纹行为，安装测试不能代替窗口交互。工作进程与测试窗口都有回收记录。
- **失败时**　不发布失败平台。保留上个兼容构建及临时环境内的脱敏记录。

<a id="t41"></a>

### T41　Android 模拟器全链路

**前置**　[T08](#t08)、[T15](#t15)、[T16](#t16)、[T17](#t17)、[T30](#t30)　　**验收**　[V40](07-verification.md#v40)、[V41](07-verification.md#v41)

**主要位置**　`scripts/ci-android.sh`、`scripts/smoke-android.py`、`e2e/android/`、`apps/native/src-tauri/`、`apps/web/src/components/mobile/`

复用隔离模拟器、测试分发器和本地主机。增加输入法与抽屉、精确问题处理、文件审查、控制权切换、主机断线后盲唤醒和 BI 受限能力。使用真实 APK，桌面和手机对照同一个请求。

- **交付证据**　记录收到唤醒、重新验权、重连取数和确认已生效四个不同事件。无真实 FCM、用户手机或外网参与。
- **失败时**　关闭无法验证的快捷动作，只展示受权且标记时效的只读数据。

<a id="t42"></a>

### T42　故障恢复和容量回归

**前置**　[T12](#t12)、[T14](#t14)、[T16](#t16)、[T23](#t23)、[T33](#t33)　　**验收**　[V14](07-verification.md#v14)、[V42](07-verification.md#v42)、[V43](07-verification.md#v43)

**主要位置**　`crates/rover-{net,store,agent,orchestrator}/`、`apps/proverd/`、`apps/engine/`、`apps/web/src/transport/`、`e2e/`

注入乱序、取消、慢连接、队列积压、跨版本接管、磁盘受限与插件异常。建立长会话渲染、内存、文件描述符、事件滞后与进程退出基线。校验升级后活动工作不会被抢占。

- **交付证据**　比较同一设备、同一测试数据和构建模式的分位数与资源曲线。无失序、重复写入、持续增长或孤儿进程。
- **失败时**　按领域禁用新写并保留可读证据，禁止删除用户队列或清库恢复。

<a id="t43"></a>

### T43　复审并判定各平台能否交付

**前置**　[T34](#t34)、[T40](#t40)、[T41](#t41)、[T42](#t42)　　**验收**　[V00](07-verification.md#v00)、[V44](07-verification.md#v44)

**主要位置**　`本章`、`07-verification.md`、`traceability.csv`、`.github/workflows/`、`scripts/collect-release.mjs`

复查范围、有效门槛、禁改目录与完整回归。核对四端版本、包摘要、平台依赖、安装和恢复证据。汇总缺失项和按平台放行状态。仅在获得后续发布授权后产出或分发正式包。

- **交付证据**　所有依赖的结果和证据可复查。缺任何关键真实环境证据时禁止以替身、模拟器或单一平台结果替代。
- **失败时**　保留上一套兼容安装包及受保护工作。不自动发布、清历史包、停维或卸载独立版。

## 每个切片结束时的交接

```text
任务 / 版本 / 实际修改文件
用户可观察的变化 / 保持不变的行为
复现编号 / 修复前的失败 / 永久测试路径与测试名
协议与角色变化 / 数据迁移与回退 / 旧客户端行为
执行命令、环境、结果、未覆盖场景、脱敏证据路径
剩余风险 / 受阻原因 / 下一项已满足依赖的任务
```

执行进度可复制 [任务清单](tasks.csv) 到工作记录中更新。技术风险在 [逐项回归表](traceability.csv) 回填。两个表的编号不能重排，新增问题在对应级别末尾追加。所有已知风险都要有归宿。
