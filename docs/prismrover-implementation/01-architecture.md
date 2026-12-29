# 01　统一架构、协议与状态机

[实施手册](README.md) · [执行清单](06-execution.md) · [验收](07-verification.md) · [评审索引](08-findings.md)

> 目标是让两个设备看到相同的事实，保留各自的工作界面。只有拥有目标数据的主机能决定一次操作是否受理。文中的新字段、状态名和接口是建议契约，落地时优先扩展现有实现，并在同一次改动更新 Rust、TypeScript、授权矩阵及测试。

![主机、终端、插件和协调服务的职责及通信边界](assets/02-runtime.png)

[可缩放架构图](assets/vector/02-runtime.svg)

## 1. 对象和身份

`Host → Project → Workspace → Thread → Turn` 表示执行归属。工作区可以是仓库工作树、受信任文件夹或已有的虚拟工作区。用户看到的“任务”是来源或业务目标，可以通过分组整理。它不能成为必须存在的外层会话或隐式授权对象。

| 对象 | 建议稳定标识 | 原则 |
|---|---|---|
| 主机、连接 | `nodeId`，每次连接另有 `connectionEpoch` | 信任已配对身份。地址、主机名、标签序号和连接代次都不能替代主机身份。 |
| 项目、工作区 | `nodeId + repoId`、`nodeId + worktreeId` | 兼容已有 ID。项目关联多个经批准的根。解析路径在主机进行。移动目录用显式重新定位保留项目身份。 |
| 会话 | `nodeId + threadId` | 主机复核项目和工作区归属。用户切换同一目录的会话不改变待执行命令。 |
| 分组 | `groupId` 与各主机的 `membershipRevision` | 可为空，一条会话默认至多一个可见分组。不同主机只存本机成员和必要分组元数据。 |
| 工作来源 | `kind + authority + externalId` | 同一主机按明确的 PR、工单、计划来源关联。重名、同路径、同分支不构成相同来源。 |
| 轮次、调用 | `nodeId + threadId + turnId + attempt + adapter + callId` | 保留当前数值 turn 与适配器原生 ID 的映射。流事件按所属轮次路由，不能借当前焦点补身份。 |
| 委派 | `delegationId + originThreadId + originTurn + batchId` | 单列发起者、父委派、目标、来源类别、能力与尝试次数。普通分叉仅记录 `forkOf`。 |
| 待办 | `nodeId + requestId + revision` | 记录发起会话或工作流、实际等待者、类型、截止时间、输入版本。列表位置无业务含义。 |
| 工作流 | `definitionId + version → runId → stepId + attempt` | 运行快照冻结有序图和输入。步骤 ID 不随界面排序变更。 |
| 文档和产物 | `nodeId + repoId + resourceId + revision` | 路径是展示与定位线索。源版本与草稿分支独立，历史打开不能改成最新内容。 |
| 视图 | `deviceId + nodeId + threadId + kind + objectId + revision?` | 同一对象重复点击聚焦。固定历史与跟随最新是两种不同视图。 |
| 私人草稿 | `authorDevice + nodeId + threadId或draftId + draftBranch` | 首次发送前有独立 draftId，新建成功后原子关联。答题稿另加 `requestId + questionId`。 |

**示例。** A 和 B 在“月度经营分析”组内。A 委派 A1 做图表筛选并分叉 A2。移动 B 到其他组只更新成员关系。停止 A 的委派不影响 B 或 A2。A1 的提问仅在 A 可答。A2 只能接续选中回复之前合法可复制的内容，不继承临时读取票据、审批、终端控制权或委派执行树。

## 2. 沿用真实工程边界

| 实际入口 | 先保留 | 在此收敛 |
|---|---|---|
| `apps/native/src-tauri/src/transport.rs:91–105,132–148,278–346` | 连接替换保护、超时与原生通道 | 连接代次、原生凭据、隔离主机，旧回包不得覆盖新连接。 |
| `crates/rover-net/src/server.rs:437–518,640–660`、`crates/rover-net/src/access.rs:47–84` | JSON-RPC 分派、已配对角色及回放 | 身份来自认证连接。权限、资源归属、参数及读侧过滤按请求复查。 |
| `apps/proverd/src/rpc.rs`、`ecosystem_rpc.rs`、`delegation_rpc.rs`、`swarm_rpc.rs` | 现有方法和错误结构 | 统一调用同一领域服务。UI、CLI、Agent、工作流无旁路。 |
| `crates/rover-store/src/decider.rs:19–100,415–430,865–880`、`crates/rover-store/src/cqrs.rs:235–371` | 纯决策、事件演进、投影、回执和事务内待执行项 | 扩展现有会话聚合。新领域独立版本号，复用相同事务习惯。 |
| `crates/rover-orchestrator/src/automations.rs:447–465,727–744,789–831` | Desk 编辑入口、定时轮询、工作领取 | 拆分投递、触发、工作流。Desk 作为兼容读模型，停止并行写两套事实。 |
| `crates/rover-agent/src/manager.rs:1319–1335,1440–1468,3433–3556` | Agent 适配器、取消、交互等待 | 统一命令身份、权限重验、最终事件和失败原因。 |
| `crates/rover-platform/src/lib.rs:456–514`、`crates/rover-platform/src/service.rs:168–206` | 工具模式校验和受限宿主服务 | 合并调用入口，拆开数据身份与进程身份。 |
| `crates/rover-net/src/eventbus.rs:20–99`、`apps/web/src/store/threadEvents.logic.ts` | 持久与瞬时事件、纯逻辑层 | 断线恢复、主机分区、局部增量更新，终端字节流不得视作聊天记录。 |
| `apps/web/src/store/useWorkbenchStore.ts`、`useV2Store.ts`、`apps/web/src/platform/runtime.ts` | 组件现有选择器与公开扩展入口 | 把导航、草稿、待答、配额、活动、文档会话拆成可测状态模块，逐个替换旧写入口。 |

**复用已有待办与任务。** `packages/protocol/schema.ts:768–793,2202–2213,2739–2746` 有现成的待办摘要、编排任务和两组任务方法。`apps/proverd/src/rpc.rs:2988–2991,3259–3288` 复用了底层处理。先修正 [接口字段差异](08-findings.md#p1-64) 和 [阻塞状态来源](08-findings.md#p1-65)。扩展 `needsYou.list` 和 `needsYou.updated`，让具体的请求表负责决定，聚合结果只供浏览。用有类型的主体引用区分普通会话、零会话自动化和委派来源。保留旧客户端可识别的会话待办，未知类型提示升级，禁止用虚构 threadId 补齐。既有 Bot、PR 或外部任务可作为明确分组来源，不能天然取得同组历史和写权限。

## 3. 一次命令的处理顺序

1. 客户端在第一次点击时生成不可变 `commandId`。网络层 JSON-RPC `id` 仅做当前连接请求配对。`thread.prompt.requestId` 可映射到同一业务键，不能每次重试重新生成。
2. 原子捕获用户意图、主机、项目、工作区、会话、接收者、版本和附件引用。UI 保存可恢复副本。新对话将创建与首条消息按同一客户端意图关联，不能因响应丢失创建两个会话。
3. 主机从认证连接导出调用方和角色。按方法分类、资源归属、会话策略、能力、当前授权逐层检查。先确认调用者有权查询此结果，再查回执，避免回执读越界。
4. 在短事务中按 `主体 + commandId` 检查规范化操作摘要。内容相同返回不可变原回执，ID 相同内容不同返回 `command_conflict`。新请求再做版本条件、当前状态和授权检查。重复命令即使当前版本推进也返回原受理结果。
5. 在同一事务落领域事件、投影、决议、回执、唯一待执行项及可重放通知意图。冲突回滚。数据库锁内禁止等待网络、模型、用户、文件复制或进程退出。
6. 工作进程领取 `jobId + leaseEpoch`，执行前再核实目标版本及许可。可证明幂等的调用复用同一外部操作键。记录原始受理回执以及独立的完成事件。迟到回调只能更新所属 attempt，不能复活已取消任务。
7. 客户端凭主机回执决定是否清除**该版本**草稿。期间继续输入的正文单独保留。连接断开时先查操作，若第三方没有查询或幂等能力，显示“结果待核实”，不要宣称外部副作用恰好一次。

### 三类版本不能混用

`expectedRevision` 针对用户确认的业务对象，`streamVersion` 针对领域事件流，`eventId` 针对同步游标。`domain_events.seq` 与 `sync.replay.lastEventId` 分属两套序列，不能混用。若事务写入领域表但发布通知失败，通过有序待执行项补发，以领域事件稳定 ID 去重。接入现有事件总线时必须避免再次写同一条业务事件。

![消息排队、撤回、投递、核实与受理](assets/03-dispatch.png)

[查看投递状态机矢量图](assets/vector/03-dispatch.svg)

## 4. 关键状态机

| 对象 | 正常迁移 | 异常、竞争和恢复 |
|---|---|---|
| 用户会话 | `draft → active → archiving → archived`，恢复回 `active`。`removing → trash → purged` | 沿用既有线协议的 `trash` 拼写。`draft` 只有本地对象。未结束的工作、阻塞待办或未投递消息先保护。归档、回收均不能顺便取消工作。 |
| 普通消息 | `draft → queued → claimed → accepted → terminal` | `queued/blocked` 才可以按版本改或撤。`claimed` 未能确认受理进入 `uncertain`。确证未受理才放回原队列。解析错误可改稿，不能消失。 |
| 轮次 | `starting → running ↔ waitingInput/waitingApproval → succeeded` | `failed / cancelled / interrupted / unknown` 独立。`cancelling` 等待真实退出。只有匹配的真实成功终态才可结束等待。 |
| 待答 | `pending → answered / skipped / rejected / expired / cancelled` | 区分已决定和已转达。转达失败只重试传递，不能再次签发原决定。收起是本地视图状态。 |
| 审批 | `pending → approved / denied / expired / cancelled / invalidated` | 只消费一次。审批后执行前条件变更则使执行授权失效并产生新请求，保留原审计结果。无默认同意。 |
| 委派 | `requested → starting → running ↔ waiting → finished` | 分支包括拒绝、失败、不可达、未知、已取消。结果按原名单逐项汇总。停止只遍历有效委派边，检测循环及深度。 |
| 工具 | `validated → awaitingDecision → leased → invoked → recorded` | 可跳过无需审批的等待。撤权、插件下线、超时和版本变化先阻止新副作用。已调用且状态不明进入核实。 |
| 工作流 | `scheduled → bound → running ↔ waiting → succeeded` | 另有 `skipped / blocked / denied / cancelled / failed / uncertain`。拒绝不能进入成功分支，允许显式“仅保留草稿”结尾。 |
| 文档 | `clean → dirty → saving → clean` | 版本冲突保留本地、来源、主机各版本。已保存回执只清除原编辑版本。未保存表单纳入 dirty。 |
| 方案 | `snapshot → isolated → selected → composed → verified → previewed → applied` | 改动、换目标或目标漂移使校验作废。提交、推送、清理均另起命令。 |
| 接续 | `local → offered → authorized → hydrated` | 过期、撤权、能力不足或冲突时保留原稿。恢复只读视图不能运行命令或取得控制。 |

**队列公平性。** 一个接收者按稳定序号 FIFO。一条被阻塞不影响其他接收者。当前队首等待审批时允许修改或撤回尚未领取项。普通消息不回答问题。归档或回收先在事务内排除所有未投递状态和活动租约，并在该事务阻止新认领。批量逐项提交，不虚报整批成功。

## 5. 存储变更顺序

当前快照迁移序号止于 16。`crates/rover-store/src/migrations.rs:534–578,654–674,709–764` 中自动备份条件仅覆盖既有 14 至 16。实施前读实际最高序号，追加新迁移并明确把新序号纳入备份与恢复验证，不能只复制现有 SQL。

| 逻辑集合（建议名称） | 关键列与约束 | 保留和清理 |
|---|---|---|
| `command_receipts` 扩充或伴表 | 原命令键、已认证主体、操作及目标摘要、输入摘要、固定受理结果、外部操作引用、回执版本。主键冲突须比较主体和请求内容 | 不把完整草稿或凭据塞进回执。仍在重试或不确定的操作不得过期重放。旧回执无足够身份则只能供历史查看。 |
| `outbox_jobs` 增量 | 唯一 `effectId`，尝试数、`leaseEpoch`、所有者、截止时间、重试上限、关联命令、最近错误类别。领取更新带预期状态 | 到期先查询外部状态。死信可人工查看，未核实前不能“重新执行”。 |
| `thread_edges` | 组织成员、分叉、委派分别建模。委派按 `originTurn + delegationId + attempt` 去重，禁止环 | 不得按 `parent_thread_id` 对全部来源级联取消。无法判定的旧关系只保留来源。 |
| `group_members` | `threadId` 唯一，保存 `groupId? + revision + sourceId?`，索引按组和项目列出 | 移出写版本化空归属，防止旧离线操作复活。远端成员不在本机落其他主机正文。 |
| `interaction_requests` | `requestId` 唯一，绑定 `kind + target + revision + expiresAt + state + decisionRef`。挂起条目按所属会话或运行索引 | 终态不可重写。原始问题按权限读取，公开事件仅发送失效提示或获准摘要。 |
| `delivery_items` 或现有聚合扩展 | `receiver + queueSeq` 唯一，另存 itemId、rev、冻结信封、租约、原因、附件句柄、受理回执 | 提交成功后释放引用计数。移除前检查队列、待核实、活动租约与草稿依赖。 |
| `revision_branches`、`draft_acl` | 按主机、项目、文档或草稿、设备分支和基线版本寻址。对授权主体及其代次精确授权 | 无授权不上传。撤权先停止获取，再移除授权缓存并保留未同步本地原作。 |
| `plugin_installs / grants / releases` | 安装与启用分离。以插件、来源、版本、摘要、权限模式、授权代次作校验。活动执行记录依赖包版本 | 旧二进制有租约时保留。持久数据按稳定命名空间存放。 |
| `workflow_versions / runs / step_attempts` | 定义不可变。定时唯一键 `scheduleId + nominalInstantUtc`。结果按 `runId + stepId + attempt` 唯一，关联输入和产物版本 | 已完成步骤不可改写。使用副作用键校验重复触发，显式重跑有新运行号。 |
| `delivery_previews` | 目标、选择集、共同快照、目标版本、组合版本、校验记录、备份句柄、状态、过期时间 | 应用后仍保留原候选。清理须单独检查活跃引用。 |

**迁移演练。** 在临时库构造旧版、已升级、迁移中断、数据异常四种样本。冻结旧写入口，等待已提交命令落稳。按现有 SQLite 备份机制取得一致副本，在副本验证表、外键、关键行数、最新游标、会话与队列。再做幂等增量回填和对照读。旧队列无法确认接收者则转待复核，旧等待项缺输入快照则重新请求，不依据最新定义继续。禁止同时运行两个调度器消费同一历史。

**回退。** 一次只把一个领域的写入切到新入口。设置只读验证和暂停写入开关。切回旧客户端前验证它不会把新状态当活动或默认同意。新版本产生的新写入不能被恢复旧库覆盖。数据格式不向后兼容时锁定新写，保留原库和备份，提供只读导出或在副本修复。工作台升级不强杀旧任务，旧进程保留已有租约直到排空。

## 6. RPC 和事件增量表

下表中的“提议”给出接口边界，允许等价合并。新增名字须先查重。不可把示例当成已注册能力。`R` 代表配对可读，`C` 代表配对控制，`L` 代表仅本机所有者。每个方法只能归一个桶，桶内继续核实目标范围和能力。`L` 不通过前端转发绕开。

| 入口 | 现状与计划 | 授权 | 输入和输出最低要求 |
|---|---|---|---|
| `sync.hello / sync.replay` | 扩展 | R | 宣告特性版本、最旧可回放点、裁剪和授权代次。返回可见事件与已扫描游标。 |
| `thread.create / thread.prompt / desk.edit` | 扩展 | 保持现有 C | 创建与首发关联，显式目标、请求 ID、冻结接收者。返回原 threadId、turn、队列项或可查询回执。 |
| `command.lookup` | 提议 | C | 只允许查自己获授权的原命令，返回受理与完成两个维度。主机机密动作不得经此返回。 |
| `group.list / group.change` | 提议 | R / C 两方法 | 按本机成员列举。更新传旧归属与版本，返回逐项成功、冲突、无权限或不可用。 |
| `needsYou.list` | 扩展 | R | 只给有权看到的摘要，敏感审批内容另外按控制权限读，不携带草稿。 |
| `question.answer / permission.resolve / workflow.signal` | 扩展 | C | 每个入口复用原决定类型并附准确请求、预期版本、决定 ID、有效期检查。移动仅处理允许的当次操作。 |
| `reference.preview`、`reference.grant / reference.revoke` | 复用预览，后两项提议 | C | 主机重建选择范围。授予短时、单接收者、本轮读取能力。读取由宿主受限代理完成，模型拿不到凭据。 |
| `continuation.list / continuation.open / draft.put` | 提议 | C | 只对已授权设备公开私人接续。`list` 仅元信息，`open` 需明确选择，`put` 需基线版本。 |
| `device.setAccess`、`draft.authorize` | 后者提议 | L | 修改设备与同步白名单，增加授权代次、清空失效订阅。 |
| `pty.attach / pty.takeControl / pty.input / pty.resize` | 扩展 | attach 为 R，其余为 C | 恢复显式观察。接管和写入需当前控制租约，见第 03 章。 |
| `extension.access / extension.call` | 保留并收紧 | L | 已编译工具和授权记录，禁止调用任意服务方法。 |
| `plugin.install / plugin.change / plugin.grant` | 提议 | L | 审核来源、确认权限差异、作用域、生命周期。会话长期授权不能由手机批准。 |
| `artifact.preview`、`artifact.filter` | 提议 | R / C 两方法 | 只返项目许可内的脱敏版本。只读设备可本地筛选已获准数据。需重查数据的筛选限定控制设备及明示能力。 |
| `workflow.upsert / workflow.delete`，`workflow.start / workflow.cancel` | 复用 | 定义 L，启停 C | 变更定义与本次运行分权。携带 definitionVersion、runId、expectedRevision。 |
| `racing.adopt / swarm.mergeMember`，`delivery.preview / delivery.apply` | 旧入口适配，后两项提议 | 旧权限不扩大，新入口 C 并校验项目策略 | 预览返回选择、冲突、可恢复性和提交影响。应用只接受有效预览并重新检查。 |

已有 `needsYou.updated`、`thread.event`、`question.requested/resolved`、`permission.requested/resolved`、`workflow.updated`、`pty.controlChanged` 等应优先复用。确有新语义再增加如 `delivery.changed`、`group.changed` 的失效通知。`draft.available` 必须定向投递或授权轮询，不进全局广播。见 `crates/rover-protocol/src/methods.rs:297–321`。

**协议纪律。** 方法同步更新 `packages/protocol/schema.ts` 的 `RpcMethodMap` 和 `RpcMethods`、Rust `METHOD_*`、`access.rs` 的三分桶及两个镜像列表、实际注册器、Rust 参数与 CLI。事件同步 `EVENT_*`、`PushEventMap` 与 `PushEvents`。生产发布函数仅传事件常量。退役调用先做能力协商，旧写请求若无法确定唯一对象应返回升级提示，不能放松校验。生产 Rust 禁止新增裸 `.unwrap()`。

## 7. 回放、背压和停机

1. 每个主机独立连接代次、订阅、游标、待决请求、选择器及通知队列。连接状态为 `offline → connecting → authenticated → catchingUp → ready`。校验身份或授权失败进入明确阻断，不降级。瞬时故障采用有上限的抖动退避，断网休眠，恢复只建立一条有效连接。
2. 先建立受控订阅并缓冲实时事件，再请求 `sync.hello`。当前服务首批最多 500 条，见 `crates/rover-net/src/server.rs:610–658`。按 `truncated / hasMore` 分页追到水位，合并缓冲，按持久 ID 去重。只在完整应用后持久化扫描进度，不能把首批的 latest 直接当处理完毕。
3. 权限过滤会产生游标空洞。新协议返回受信的扫描水位，授权代次变更重新生成可见快照。若已截断、越界、缓冲溢出或旧客户端无法验证，重新取授权快照再补增量。严禁通过未经筛选的历史回放拿到私人草稿、工具参数或 BI 内容。
4. 持久事实有序提交。临时进度可合并，瞬时正文按同轮次序号追加并以已保存终稿修正。PTY 按连接和终端分流，积压标明需重新同步屏幕，禁止把慢客户端变成无界队列。关闭时清理等待者、订阅和当前代次租约。
5. 接收端按主机、会话和可见窗口读投影。避免每个增量扫描全历史。长对话按锚点补页。模型上下文从最新有效压缩摘要与完整后续轮次构建，再按预算往前补。原生会话恢复失败展示原因和显式新建或重绑入口，不把终端回显拼回模型。
6. 超时、切换主机、取消和应用退出分别测试。释放旧连接只能影响旧代次。停止后台前先列受保护工作和未落盘编辑，等待安全点。退出应用界面与终止主机进程分开。

下一步参见 [跨端边界](03-continuity.md) 与 [请求、回执和故障样例](10-contract-cases.md)。
