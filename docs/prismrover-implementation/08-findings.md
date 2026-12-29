# 08　逐项评审与回归索引

[实施手册](README.md) · [执行清单](06-execution.md) · [验收](07-verification.md) · [评审索引](08-findings.md)

本表面向实现与复审。按风险划分为 P0 13 条、P1 65 条、P2 9 条，共 87 条，引用 91 个文件中的 228 处代码位置。相同根因可合并修复，但每条必须留下独立断言。风险等级与排期是两条轴。P0 是阻断相应功能上线的风险，P1 是重要正确性或可恢复性问题，P2 是一致性与体验问题。

**证据性质**　这是对当前工作区的静态评审。源码路径证明存在相应分支或契约差异，不能直接证明生产事故、真实泄漏或平台复现。验收场景均为待执行。若基线变化，先更新位置，记录否证或修复后的回归证据，不能按行号机械修改。

代码位置从 PrismRover 仓库根计算。`examples/` 与 `../BiHarness/` 下的引用均为只读证据。涉及旧版集成的缺陷只在宿主校验或新插件契约中处理。早期发现里的「任务」指业务来源，最终路由使用所属主机、会话与请求，组织分组不参与执行寻址。

二次复审增加 `P0-13` 和 `P1-56` 至 `P1-65`，尤其检查了任务查询、阻塞状态、空闲守卫、旧进程消费新工作、授权过滤后的回放以及 BI 服务声明。具体试验须在隔离环境运行。`traceability.csv` 每行是一条可筛选的执行记录。复核按编号、任务、最近测试层、测试名称、脱敏证据和结果回填。

## 先处理的 13 条

| 编号 | 表现 | 先交付 |
|---|---|---|
| [P0-01](#p0-01) | 自动化可能投到其他项目。 | [T03](06-execution.md#t03) |
| [P0-02](#p0-02) | 选择独立工作树仍可能写到原目录。 | [T03](06-execution.md#t03) |
| [P0-03](#p0-03) | 采纳可能丢失其他候选的成果。 | [T06](06-execution.md#t06) |
| [P0-04](#p0-04) | 不同入口对“采纳”的处理不一致。 | [T06](06-execution.md#t06) |
| [P0-05](#p0-05) | 共享目录排除失败仍可能生成快照。 | [T06](06-execution.md#t06) |
| [P0-06](#p0-06) | 恢复文件的实际行为与确认框不符。 | [T06](06-execution.md#t06) |
| [P0-07](#p0-07) | 升级后私有数据可能看似丢失。 | [T07](06-execution.md#t07) |
| [P0-08](#p0-08) | 界面授权与执行校验分离。 | [T05](06-execution.md#t05) |
| [P0-09](#p0-09) | 工作流审批缺少明确同意时可能继续执行。 | [T02](06-execution.md#t02) |
| [P0-10](#p0-10) | 迟到的审批可能落到下一项。 | [T02](06-execution.md#t02) |
| [P0-11](#p0-11) | 等待期间修改工作流会改变后续动作。 | [T02](06-execution.md#t02) |
| [P0-12](#p0-12) | 活动网页可能跨任务带入模型。 | [T05](06-execution.md#t05) |
| [P0-13](#p0-13) | 无法确认工作区空闲时仍可能放行。 | [T06](06-execution.md#t06) |

## P0　越权、错投与数据保护

<a id="p0-01"></a>

### P0-01　自动化可能投到其他项目

事件触发器找不到目标时可退回最早添加的仓库和最近更新的会话，定时触发器也可能回退到任意项目的最近会话。应在执行前核对主机、项目、任务和执行位置。失效时暂停并提示重新绑定，不能向其他会话发送。见 `crates/rover-orchestrator/src/automations.rs:197–244,280–288,346–369,949–969`、`crates/rover-store/src/queries.rs:256–260,584–604`。

**[T03](06-execution.md#t03) · Rust·调度**　删除 A 的触发目标，B 有更新的会话。运行一次后只出现 requiresBinding，B 和首个项目均收到 0 条消息。

<a id="p0-02"></a>

### P0-02　选择独立工作树仍可能写到原目录

定时任务保存时校验三种运行方式，到期时统一向来源会话发起执行。应只在明确选择复用时沿用原会话。默认创建独立会话，选择隔离时还需验证新工作树及其基线，失败时停止派发。见 `apps/web/src/components/modals/SessionSettings.tsx:484–498,546–549,574–584`、`crates/rover-orchestrator/src/automations.rs:620–638,860–930`。

**[T03](06-execution.md#t03) · Rust·调度**　同一基线分别选复用、独立会话、隔离工作树。隔离建树失败不得启动 Agent，原目录与索引逐字节不变。

<a id="p0-03"></a>

### P0-03　采纳可能丢失其他候选的成果

当前界面与 RPC 默认启用清理，主机标记胜者后，尝试取消其余执行并强制移除其工作树和分支，忽略返回错误。该路径没有将胜者合入目标分支。界面即使未清理也报告清理成功。此为静态代码证据，没有执行破坏性操作。 建议把选择、对比、合入与清理分开。验收覆盖取消清理、候选仍在运行、目录有改动、合并冲突和部分清理失败。每一步都应说明实际发生了什么，以及如何继续。见 `apps/web/src/components/inspector/RacingMatrixView.tsx:86,551–581`、`apps/web/src/store/useV2Store.ts:443–456`、`apps/proverd/src/rpc.rs:3096–3109`、`crates/rover-orchestrator/src/racing.rs:301–336`、`crates/rover-git/src/manager.rs:762–835`。

**[T06](06-execution.md#t06) · Rust·Git + 全栈**　A 被选中，B 有未提交改动，C 仍在运行。选择后无取消、删分支或提交。主动清理仅逐项执行已授权且空闲的目标。

<a id="p0-04"></a>

### P0-04　不同入口对“采纳”的处理不一致

竞速采纳只记录胜者并可清理其他候选。协作组的合并接口则在确认后对目标工作树执行 Git 合并，通常会产生合并提交。该路径已检查两个工作树是否空闲，但目标备份失败后仍会继续，合并中止的结果也未核实。建议统一预览和确认入口，明确区分“选入待审结果”“应用到工作区”“创建提交”。见 `apps/proverd/src/swarm_rpc.rs:178–226`、`crates/rover-orchestrator/src/swarm.rs:1067–1101`。

**[T06](06-execution.md#t06) · Rust·Git + RPC**　两种入口做同一份预览，注入备份写入失败和冲突。目录、HEAD、索引均不变，未报告已合入。

<a id="p0-05"></a>

### P0-05　共享目录排除失败仍可能生成快照

当前忽略了从临时索引移除共享目录时的错误，随后继续生成文件树。建议失败即停止并复核最终文件清单。可参考 T3 Code 在文件、提交或子模块状态不确定时放弃复用旧快照的做法。见 `crates/rover-git/src/checkpoint.rs:118–139`、`examples/t3code/apps/server/src/vcs/VcsDriver.ts:122–130`。

**[T06](06-execution.md#t06) · Rust·Git**　临时索引排除共享目录失败或校验清单残留共享文件时中止。旧 ref 不移动，工作区与索引不动。

<a id="p0-06"></a>

### P0-06　恢复文件的实际行为与确认框不符

界面承诺备份、保留暂存区并新建会话。主机预览缺少前端要求的版本、改动数与暂存数，恢复时也没有核对传入版本或返回新会话。备份失败后仍可能继续清理，最后还会尝试重置暂存区。建议分开提供“从此处开启副本”和“恢复当前目录”，原地恢复必须先校验版本、空闲状态、备份和可恢复性。 核对位置包括 `apps/web/src/components/inspector/DiffReviewer.tsx:63–76`、`apps/web/src/store/useWorkbenchStore.ts:1989–1997`、`packages/protocol/schema.ts:1738–1756`、`apps/proverd/src/rpc.rs:919–958`、`crates/rover-git/src/checkpoint.rs:398–418,430–473`。用临时仓库覆盖备份失败、预览后发生修改、暂存区与磁盘内容不同、无关未跟踪文件和共享目录。

**[T06](06-execution.md#t06) · Rust·Git + RPC**　分开构造过期预览、失败备份、不同暂存内容和无关未跟踪文件。前三者按预检安全停止或保留原索引，最后一项始终保留。副本模式只开新副本。

<a id="p0-07"></a>

### P0-07　升级后私有数据可能看似丢失

当前 Rust 服务用二进制摘要、工作区和根路径等生成进程标识，又将它用作服务数据目录。BI 工作区依赖该目录。更换引擎或移动目录时可能重新初始化空项目。建议把持久数据按应用、插件与稳定项目标识分开，版本仅影响服务实例和兼容性校验。验收需覆盖升级、回退、路径变化及双应用同时安装。见 `crates/rover-platform/src/service.rs:176–181,206,369–378`、`../BiHarness/rust/crates/bih-server/src/workbench.rs:64–91`。

**[T07](06-execution.md#t07) · Rust·存储**　临时插件项目先写标识值，替换二进制并显式重定位、重启再回退。仍读同一数据或进入明确恢复页，不能静默生成空项目。

<a id="p0-08"></a>

### P0-08　界面授权与执行校验分离

设置页说明长期授权限当前会话、角色、助手和工具版本。当前主机按会话保存工具标记，却按服务列举。界面和角色 MCP 桥接直接调用服务，未走已有的逐工具参数、授权与版本复核逻辑。当前两项扩展 RPC 仅限本机所有者，不代表已发生远程访问。建议在开放第三方安装前统一调用路径，权限不足时拒绝执行。 依据见 `apps/web/src/platform/Access.tsx:21–36,57–62`、`apps/proverd/src/rpc.rs:1757–1832`、`apps/proverd/src/main.rs:760–778`、`crates/rover-platform/src/lib.rs:453–514`、`crates/rover-net/src/access.rs:433–459`。

**[T05](06-execution.md#t05) · Rust·RPC**　授权工具 A 后经 UI、MCP、委派、自动化请求同服务 B。B 的调用计数为 0，扩参、换版本或撤权后旧票据均失效。

<a id="p0-09"></a>

### P0-09　工作流审批缺少明确同意时可能继续执行

`packages/protocol/schema.ts:2468–2470` 要求布尔值，`apps/web/src/components/modals/WorkflowsPanel.tsx:122–128` 会传入决定。但 `crates/rover-net/src/server.rs:478–493,510–517` 将参数交给处理方法后，`apps/proverd/src/ecosystem_rpc.rs:969–979` 对缺失或类型错误的决定采用同意。主机应严格校验，决定无效时返回参数错误并保持原等待状态。补充隔离的 RPC 回归测试，验证没有任何下一步被调度。

**[T02](06-execution.md#t02) · Rust·RPC**　提交缺字段、null、字符串、数字四种决定。各返回 InvalidParams，等待项不动、下游步骤调用为 0。明确 false 必须进入拒绝分支。

<a id="p0-10"></a>

### P0-10　迟到的审批可能落到下一项

目前界面只发送运行 ID、决定和回复。`crates/rover-orchestrator/src/workflows.rs:259–308,325–330` 按该运行当前等待的步骤处理，未校验请求 ID 或截止时间。恢复流程另有过期检查，见 `apps/proverd/src/main.rs:592` 和 `crates/rover-orchestrator/src/workflows.rs:350–369`。每次审批绑定唯一请求、步骤、输入版本、执行目标及截止时间，接收时复核权限，在事务内只受理一次。覆盖手机与电脑同时回复、过期、拒绝后重连及同一运行连续两次审批。

**[T02](06-execution.md#t02) · Rust·存储 + RPC**　连续审批 R1/R2，电脑和手机抢答 R1 并重放旧回执及过期决定。只落一条有效决定，R2 保持等待。

<a id="p0-11"></a>

### P0-11　等待期间修改工作流会改变后续动作

`crates/rover-orchestrator/src/workflows.rs:201–248,378–411` 恢复时重新读最新定义，并按步骤序号跳过已完成项。应将本次运行锁定到启动时的定义与工具版本，新编辑仅影响后续运行。恢复时仍须复核现有权限及数据范围。测试在等待期间重排、替换步骤和停用插件，旧审批不能被新动作沿用。

**[T02](06-execution.md#t02) · Rust·工作流**　流程 v1 等待时发布重排后的 v2，再重启并回答。只运行 v1 余下节点。v1 插件不再可用时暂停，绝不切到 v2。

<a id="p0-12"></a>

### P0-12　活动网页可能跨任务带入模型

浏览器快照由主机统一保存，读取接口没有任务或会话参数。消息组装会自动追加活动页面的地址、标题以及最多 1,200 个字符的正文摘录。暂停或敏感状态会移除摘录，仍可能保留地址和标题。这里确认了代码路径，未验证实际对外发送。见 `crates/rover-net/src/engine_bridge.rs:183–224,254–262`、`apps/proverd/src/main.rs:523–555`、`crates/rover-agent/src/manager.rs:1624–1635,1838–1844,1878–1883`。

**[T05](06-execution.md#t05) · Rust·Agent + 全栈**　A 浏览器打开带唯一标记的网页，B 发无引用消息。模拟模型收到的正文、URL、标题均不含标记。只给 A 明确引用后按范围可见。

<a id="p0-13"></a>

### P0-13　无法确认工作区空闲时仍可能放行

并发守卫查不到目标时返回成功，列举工作树或会话出错时又会得到空列表，活动会话缺少路径映射也可能被略过。入口调用了守卫仍不代表证实空闲。把查询失败和映射不全返回为可重试的阻断错误。用同一资源互斥覆盖重新检查和实际写入。见 `apps/proverd/src/rpc.rs:63–103,919–958`、`apps/proverd/src/swarm_rpc.rs:190–223`。

**[T06](06-execution.md#t06) · Rust·Git + RPC**　有活动任务时分别让目标、目录列表、会话列表与路径映射不可用。每次均在变更前拒绝，工作区字节和索引不变。任务同时启动也只能有一个获准写入者。

## P1　运行正确性与恢复

<a id="p1-01"></a>

### P1-01　点击特定请求可能看到另一条

侧栏和桌面浮层只传入会话 ID。底部审批区按列表下标选择，提问区取第一条，审批优先于提问。用户从同一会话的第二条审批进入时，界面可能打开第一条。建议将主机、任务、会话和具体请求一起定位。目标已在另一台设备处理时，展示处理结果，防止确认动作落到下一条。见 `apps/web/src/components/layout/Sidebar.tsx:1030–1068`、`apps/web/src/components/canvas/GlobalNeedsYouPopup.tsx:245–253`、`apps/web/src/components/canvas/BottomInteractionDock.tsx:57–80,630–653`。

**[T11](06-execution.md#t11) · Web·逻辑 + 全栈**　同会话两问两批，从通知进第二项。第一项被别端处理后仍指向原 ID，目标已处理则只展示回执。

<a id="p1-02"></a>

### P1-02　未提交的答复可能丢失

选项与自定义答案仅存在提问组件的本地状态中。审批到来时底部区优先渲染审批，切换会话时又会按会话 ID 重新挂载。两种路径都可能销毁原输入。建议将答案草稿按主机、任务、来源会话、请求和题目标识分别保存，独立于主输入框。切换标签、插入审批、拒绝另一项和重连后都应能继续。见 `apps/web/src/components/canvas/MainCanvas.tsx:36–40`、`apps/web/src/components/canvas/BottomInteractionDock.tsx:282–289,630–653`。

**[T11](06-execution.md#t11) · Web·逻辑**　给 Q1 勾选并填写自由文本，插入审批，改答 Q2，再切回 Q1。答案、选区和主输入草稿互不污染。

<a id="p1-03"></a>

### P1-03　Grill‑Me 的跳过和答复缺少闭环

前端跳过时传 `cancelled: true`，RPC 仅读取问题 ID 和答案，统一进入 `answered`。从最终文本解析出的 Grill‑Me 卡片没有等待回复的发送端。当前答复路径保存结果并恢复会话状态，未见向原 Agent 投递后续轮次。需区分跳过、已回答、过期、取消与续跑失败。见 `packages/protocol/schema.ts:2070–2078`、`apps/web/src/components/canvas/BottomInteractionDock.tsx:340–346`、`apps/proverd/src/rpc.rs:2192–2205`、`crates/rover-agent/src/manager.rs:2277–2281,3512–3556,3664–3688`。

**[T11](06-execution.md#t11) · Rust·RPC + 全栈**　对结构化提问和从文本生成的提问分别回答、跳过、停止。每条只唤醒原等待者一次，文本模式只产生一次显式续轮，停止后不续轮。

<a id="p1-04"></a>

### P1-04　需要回答时，主输入区会消失

`apps/web/src/components/canvas/Composer.tsx:78–86,404–415,543–544` 检测到当前会话有待回答问题或审批时，既禁止发送又直接返回空视图。`apps/web/src/components/canvas/MainCanvas.tsx:36–40` 已经把问答区和普通编辑器分开挂载。建议保留同一个编辑器，按是否有草稿和附件切换单行与展开样式。将允许编辑、允许普通消息投递、允许应答或审批分别校验，防止通过普通发送绕开审批。

**[T11](06-execution.md#t11) · 全栈**　有待办时空输入变一行。正在输入、组合输入或有附件则保留，补充指令只排队，不解除提问。

<a id="p1-05"></a>

### P1-05　切换主机后可能看到旧主机的告警

传输层已丢弃过期请求的响应，但清理工作台时没有同步清空独立保存的待处理列表。新主机暂时断线或不支持刷新时，上一个主机的限流或验证失败提醒可能继续显示。按主机隔离缓存，并明确标出刷新失败。见 `apps/web/src/transport/types.ts:170–188`、`apps/web/src/store/useWorkbenchStore.ts:700–711,1320–1329`、`apps/web/src/store/useV2Store.ts:194–196,263–270`。

**[T10](06-execution.md#t10) · Web·逻辑**　A 的限流请求慢返回，切到离线 B。旧回包不展示，B 只显示自身缓存的状态和时效。

<a id="p1-06"></a>

### P1-06　系统通知可能带出命令、文件路径或问题原文

前端将审批标题和命令或路径、首个问题的正文交给系统通知接口。原生端直接展示，回退路径也使用原文。具体可见范围取决于设备设置。建议仅发送待办类型和数量，详情留在应用内。用本地替身捕获原生与回退路径的通知参数，断言命令、路径、项目名称、问题与 BI 数据中的样例标记均未出现。见 `apps/web/src/store/useWorkbenchStore.ts:549–556,580–588`、`apps/web/src/platform/index.ts:242–247,400–406`、`apps/native/src-tauri/src/commands.rs:274–284`。

**[T17](06-execution.md#t17) · 原生 + Web**　截取两条通知通道的入参。命令、路径、正文、看板值和项目名均不存在，点击只通过不透明 ID 定位。

<a id="p1-07"></a>

### P1-07　手机待办横幅里的语音任务可能发给另一个会话

横幅可以展示 B 的问题，语音入口却取当前活动会话 A，以执行模式创建普通消息，在线时尝试立即发送。建议从跨任务提醒移除这个入口，语音转写先进入用户指定会话的草稿，由用户确认发送。用模拟语音识别验证查看 B 的提问时不会向 A 投递，也不会替用户回答或批准 B。见 `apps/web/src/components/mobile/MobileApprovalBanner.tsx:47–68,86–121,185–205,270–275`、`apps/web/src/store/useV2Store.ts:765–775,783–802`。

**[T17](06-execution.md#t17) · Android + 全栈**　A 活动时出现 B 提问。横幅无快捷发语音操作，转写只进入确认过的草稿，两个会话的投递数仍为 0。

<a id="p1-08"></a>

### P1-08　同一轮中后执行的操作可能提前显示

时间线按轮次收集工具和思考事件，在首条活动处一次渲染。若依次发生读取、助手说明、审批、运行命令，末尾命令可能显示在说明和审批之前。建议按事件顺序只合并相邻、同一次运行且可折叠的操作。结果回填对应调用，后续操作不能跨过正文或用户决定。见 `apps/web/src/components/canvas/EventTimeline.tsx:773–850,1589–1604`。

**[T14](06-execution.md#t14) · Web·逻辑**　按读取、解释、审批、命令的顺序重放并补迟到结果，四段顺序和各自折叠状态不变。

<a id="p1-09"></a>

### P1-09　跨轮次复用调用标识会匹配到后来的结果

`apps/web/src/components/canvas/EventTimeline.tsx:1564–1570` 仅按 `callId` 建表。若同一会话的两个适配器或重试轮次复用标识，后来的结果会覆盖前一次。当前只做静态检查，未证实真实助手会复用。建议按实际会话、运行、调用标识关联，歧义时标注结果待核对。测试同号调用先失败再成功，检查第一条错误仍可见。

**[T14](06-execution.md#t14) · Web·逻辑**　两个轮次和两个适配器复用 callId。各自只回填本轮本来源结果，重复事件不增行。

<a id="p1-10"></a>

### P1-10　自动化选定的工作树和助手不会完整保留

界面传入工作树与助手，保存回执照抄助手，持久记录缺少这两项。重新列出触发器时助手固定为 Codex。建议保存并回读实际绑定，校验助手和工作树可用后再派发。见 `apps/web/src/components/inspector/ConnectorsPanel.tsx:174–189`、`apps/proverd/src/rpc.rs:3302–3324,3351–3414`、`crates/rover-protocol/src/v2.rs:275–289`。

**[T03](06-execution.md#t03) · Rust·调度**　选非默认助手和工作树，保存后重启列举，回读字段与真实派发一致。缺失助手不降级。

<a id="p1-11"></a>

### P1-11　休眠后可能连续补跑，失败也被记录为已派发

到期逻辑每次只前进一个周期，未根据补跑选项跳过错过的时段，调用前就记录派发。界面从首条读取最近状态，主机却向末尾追加，手动补跑请求也缺少对应处理。应分别持久化计划、到期时刻和真实执行结果，按策略跳过或只补最近一次。见 `apps/web/src/components/modals/SessionSettings.tsx:406–422,534–544,676–696`、`crates/rover-orchestrator/src/automations.rs:620–700,860–930,983–1005`。

**[T03](06-execution.md#t03) · Rust·调度**　虚拟时钟跨过三周期，分别测跳过与补最近一次。派发失败显示失败，手动补跑有独立回执。

<a id="p1-12"></a>

### P1-12　现有评分可能漏掉整个修复

评审读取默认的未暂存差异并补充未跟踪文件。若方案已暂存或提交了所有变更，显示的新增和删除行数可能都为零。建议保留每个候选的起始快照和待审版本，展示二者差异。写回目标前还要比较目标自起始时新增的改动。见 `crates/rover-orchestrator/src/racing.rs:160–185`、`crates/rover-git/src/manager.rs:92–100,982–1015`。

**[T23](06-execution.md#t23) · Rust·Git**　建立已暂存、已提交、未跟踪三个候选。以共同基线计算的差异和统计都可见，已提交候选不被误判为空。

<a id="p1-13"></a>

### P1-13　最高分未必代表有效结果

评审取会话最近一份验证报告，未核对本轮或文件版本。即使没有通过验证的方案，仍会把得分最高者记录在胜者字段。可选模型评审只看到每个方案前 6 个文件、每个最多 1,200 个字符的补丁。建议区分未验证、已过期、未通过与通过，允许没有推荐方案。见 `crates/rover-orchestrator/src/racing.rs:176–192,206–296`、`crates/rover-store/src/v2.rs:850–855`。

**[T23](06-execution.md#t23) · Rust·编排**　旧报告通过、新增量未通过或截断。推荐应为空或明确证据不足，绝不自动应用高分项。

<a id="p1-14"></a>

### P1-14　未评分状态可能使对比页报错

Rust 将缺失分数和验证结果序列化为 `null`，前端只排除 `undefined` 就调用 `toFixed`，并可能把未验证显示成失败。建议统一缺省值并用主机序列化结果覆盖未评分的历史记录。见 `crates/rover-protocol/src/v2.rs:202–218`、`packages/protocol/schema.ts:794–805`、`apps/web/src/components/inspector/RacingMatrixView.tsx:525–538`。

**[T23](06-execution.md#t23) · Web·逻辑**　用真实 Rust 序列化形状的 null 分数、缺省值和 0 分分别渲染。缺省显示未评分，0 独立保留。

<a id="p1-15"></a>

### P1-15　合并前检查容易被当作测试通过

当前的验证只看成员目录是否干净和分支冲突探测结果。探测命令启动失败或选项不受支持时，返回的也是空冲突列表。应区分未检查、检查失败、存在冲突和无冲突。测试需在实际组合结果上另行执行，记录版本。见 `crates/rover-orchestrator/src/swarm.rs:999–1033,1160–1206`。

**[T23](06-execution.md#t23) · Rust·Git**　冲突探测不可用和真实无冲突产生不同状态。两者都不能被显示成测试已通过。

<a id="p1-16"></a>

### P1-16　委派权限上限需要贯穿运行期

创建子会话时已比较父子策略，咨询模式也对写入和变更命令加以限制。现有会话策略更新路径只归一化后保存，未见再次校验委派关系。建议在修改策略、恢复、重新投递和实际工具执行时核对有效权限，无法执行限制的外部助手明确显示能力边界。见 `crates/rover-agent/src/delegation.rs:109–138,461–467`、`apps/proverd/src/rpc.rs:1726–1735`、`crates/rover-agent/src/manager.rs:1063–1069,1727–1762`。

**[T05](06-execution.md#t05) · Rust·Agent**　只读父级委派后变更子策略、重启、重试写入。每个入口均受当前有效上限约束，工具调用次数为 0。

<a id="p1-17"></a>

### P1-17　手动分叉可能被当作委派子 Agent 一并停止

普通分叉、已转正的侧边对话和 Agent 委派都保留 `parent_thread_id`。当前计算活跃子任务和取消委派树都沿用这一字段。建议任务关联中明确会话角色，分开记录对话来源和执行委派关系。只有真实委派计入子 Agent 和联动停止范围。见 `crates/rover-agent/src/manager.rs:1088–1098,1188–1199,5260–5268`、`crates/rover-agent/src/delegation.rs:164–179,310–324,547–575,759–772`、`apps/proverd/src/delegation_rpc.rs:104–115`。

**[T12](06-execution.md#t12) · Rust·Agent**　一个普通分叉、一个已转正会话和一个委派共用来源。取消委派只触达最后一个，另外两者继续。

<a id="p1-18"></a>

### P1-18　切换会话容易丢失审查目标

选择工作树时前端取首个匹配会话。行内批注统一暂存，发送时才读取当前会话与工作树。建议创建批注时固定主机、任务、会话、文件和版本，切换后保留在原处。验收时用同目录的两个会话交错添加批注再分别发送。见 `apps/web/src/store/useWorkbenchStore.ts:1360–1378,1615–1633`。

**[T15](06-execution.md#t15) · 全栈**　同一工作树的 A、B 分别添加行内批注。切换后只能发给原会话原文件版本，版本变化时要求重审。

<a id="p1-19"></a>

### P1-19　编辑排队消息时切换会话，可能重复发送

输入框按会话重新挂载。草稿保存了编辑中的正文和之前的内容，原队列项 ID 只在组件内存里。切回后再发送可能走新建消息分支。建议将编辑目标和版本与草稿一起保留，提交时核验原项。验收时在 A 编辑排队消息，切到 B 再返回，只能更新 A 的原项一次。原项已投递、被撤回或被其他设备修改时，保留编辑稿并提示冲突。见 `apps/web/src/components/canvas/MainCanvas.tsx:33–39`、`apps/web/src/components/canvas/Composer.tsx:89–110,295–316,490–505`、`apps/web/src/store/threadDrafts.ts:4–14`。

**[T04](06-execution.md#t04) · 全栈**　编辑队列项 Q 后切换会话再回到原处。提交只更新 Q 的指定版本，已撤回时保留为草稿且不新发。

<a id="p1-20"></a>

### P1-20　原会话归档后，返回可能落到同一工作树下的其他会话

归档和移入回收站会将会话移出可见列表。直接选择隐藏会话会静默返回，刷新列表时还可能选中同一工作树下的首个会话。建议保存来源主机、任务、会话和阅读位置，返回前检查原目标。原会话已归档或移入回收站时，提示所在位置，保留仍可恢复的草稿，禁止将输入移交给相邻会话。永久删除遵守既有清理规则。见 `apps/web/src/store/threadEvents.logic.ts:193–210`、`apps/web/src/store/useWorkbenchStore.ts:1004–1022,1331–1356`。

**[T10](06-execution.md#t10) · 全栈**　处理另一会话待办期间，原会话被归档。返回显示归档入口和原稿，不能把草稿交给同目录邻居。

<a id="p1-21"></a>

### P1-21　迟到的结果可能跑到下一轮

创建委派时已记录父会话的发起轮次，但写入状态更新时重新读取父会话当前轮次。消息区按轮次和子会话 ID 合并。建议沿用原委派标识并区分执行批次和重试。用户继续输入、断线重连、外部与内置来源重复上报时，仍只更新对应的原始记录。见 `crates/rover-agent/src/delegation.rs:366–388,563–575`、`apps/web/src/components/canvas/delegationCard.logic.ts:279–315`。

**[T12](06-execution.md#t12) · Rust·Agent + Web**　父会话开新轮后才收到旧委派结果。只更新原批次卡片，重复开始和重试不会增加人数。

<a id="p1-22"></a>

### P1-22　异步委派可能缺少可回看的最终结果

只读咨询等待后会再写一份快照。异步委派先返回启动状态，后续查询与等待将快照返回给调用方，在这两处未见补写最终委派消息。卡片可从活动子会话更新状态，回复预览仍取原消息。建议由主机记录本轮结果和证据引用，UI 订阅进度，重连时按同一记录恢复。见 `crates/rover-agent/src/delegation.rs:602–625,678–707,733–756`、`apps/web/src/components/canvas/DelegationCard.tsx:54–58,89–97`。

**[T12](06-execution.md#t12) · Rust·Agent**　异步子项完成时客户端离线，重连后能找到终态、来源轮次和结果引用，不依赖活动连接。

<a id="p1-23"></a>

### P1-23　长会话可能把旧答复误作本轮委派成果

查询按事件编号升序取最早 200 条，再反向分别取最后一条回复和错误，未核对所属轮次。建议按委派记录和本次运行的轮次查询对应事件，返回可定位的来源。首轮失败后第二轮成功，及第 201 条之后才出现最终回复时，汇报都只能引用本轮数据。见 `crates/rover-agent/src/delegation.rs:227–251,327–356`、`crates/rover-store/src/queries.rs:658–673`。

**[T12](06-execution.md#t12) · Rust·存储**　201 条事件后才产生本轮结果，上一轮有错误。汇报只含本轮最终结果并可跳回证据。

<a id="p1-24"></a>

### P1-24　部分输出可能被当作完整答复

Codex 读取循环看到 `turn/completed` 就退出，仅识别其中的配额错误。流中断时已有文本也可能按正常结果返回。接入子线程事件前，需按线程和轮次分开路由正文、工具和完成事件，核对最终状态。模拟子线程先结束、主线程仍输出、非配额错误、部分输出后断流，验证正文和状态不串到另一会话，未完成的内容不作为已验证成果。见 `crates/rover-agent/src/providers.rs:4013–4022,4231–4251,4318–4362`、`crates/rover-agent/src/manager.rs:2211–2242`。

**[T12](06-execution.md#t12) · Rust·适配器**　本地假适配器交错发送子线程结束、父输出、非额度错误和半截流。只有对应轮次的明确成功才结束为成功。

<a id="p1-25"></a>

### P1-25　等待结束不一定意味着所有子任务完成

等待超过时限仍会返回当前状态，批量等待还会跳过查询失败的会话。前端对未识别的状态默认使用完成样式。建议按原委派名单逐项记录等待超时、状态不可用、失败和完成，终态需要明确证据。用三个子任务分别模拟已完成、等待审批和无法查询，发起会话只能报告一项完成。见 `crates/rover-agent/src/delegation.rs:390–405,611–625,709–756`、`apps/web/src/components/canvas/delegationCard.logic.ts:233–255`。

**[T12](06-execution.md#t12) · Rust·编排 + Web**　批量等待返回完成、等审批、超时和查询失败。分母仍为 4，完成数为 1，未知状态不映射成功。

<a id="p1-26"></a>

### P1-26　延迟打开子会话可能覆盖后来选择

委派卡片查不到本地子会话时会异步拉取详情，成功后直接切换会话，异常分支仍会设置目标会话 ID。建议请求返回后校验主机和最后一次导航意图，详情暂不可用时保留父会话并提供重试。用延迟响应测试连续点击两个子会话、切换主机和关闭标签。见 `apps/web/src/components/canvas/DelegationCard.tsx:139–185`。T3 Code 在关联会话跳转时校验导航版本和原页面，区分临时缺失与已删除，见 `examples/t3code/apps/web/src/components/chat/useThreadLifecycle.tsx:497–566`。

**[T12](06-execution.md#t12) · 全栈**　点子项 A、B，先返回 B 再返回 A，关闭后再次收到详情。只读页不抢焦点、不重开，中央会话不变。

<a id="p1-27"></a>

### P1-27　新宿主可能报告导入成功却只有空会话

BI 历史入口检查来源版本、完成状态和大小，再调用 `importConversation`。当前 PrismRover 扩展接口把历史交给 `thread.create`，而 Rust 创建参数没有相应字段。本期只需修正 PrismRover 通用导入接口的成功判定，有历史且不支持时应在创建前拒绝。这一发现针对当前宿主接入，尚未在旧版安装包中复现。 依据见 `../BiHarness/platform/extension/history.tsx:37–76`、`apps/web/src/platform/runtime.ts:109–116`、`apps/proverd/src/rpc.rs:1573–1582,2048–2074`、`crates/rover-agent/src/manager.rs:73–95`、`crates/rover-store/src/queries.rs:1210–1284`。

**[T07](06-execution.md#t07) · Rust·RPC + Web**　只测 PrismRover 通用宿主。提交不支持的历史导入必须显式拒绝且无空会话。保留的通用导入须核对事件数和顺序。禁止开发旧 BI 导入。

<a id="p1-28"></a>

### P1-28　显式引用目前依赖插件主动遵守约定

宿主在采集上下文时遍历所有已注册的提供者，即使某个插件没有被引用也会调用它，并接收其返回值。现有 BI 提供者会在空引用时返回空值，单元测试中的示例也如此。开放第三方安装前，宿主应只询问实际引用的插件，按正文顺序核对来源，并拒绝插件自行追加的无关内容。见 `packages/extension-host/index.ts:229–252`、`apps/web/src/platform/runtime.test.ts:120–137`、`../BiHarness/platform/extension/index.tsx:722–725`。

**[T05](06-execution.md#t05) · Web·逻辑 + RPC**　注册两个提供者，只选一个引用。另一个的回调次数为 0，选中者越界返回的内容不进入模型。

<a id="p1-29"></a>

### P1-29　切换标签可能丢失尚未应用的表单改动

`apps/web/src/components/documents/DocumentStage.tsx:574–595` 只保留当前或正在保存的普通文档。`../BiHarness/bi-shell/src/platform/port.ts:10–14,47–76` 发送表单变动标记，有未应用的输入时拒绝提交。`../BiHarness/platform/extension/professional.tsx:61–74,105–111,187–197` 把版本交给宿主，卸载时关闭通信端口。宿主无法单凭这个版本重建尚未应用的文字。建议在切换前保存可恢复的编辑状态，暂时做不到时保留有未应用修改的实例，资源不足再请求用户处理。切换不应擅自应用、保存或放弃更改。

**[T22](06-execution.md#t22) · 全栈**　更改看板标题但不保存，切 SQL、切会话再返回，原修改和基线均在。关闭无修改页面能回收实例。

<a id="p1-30"></a>

### P1-30　从历史回复打开的看板可能已经换了版本

BI 的「查看草稿」和「打开看板」传递路径，当前版本未固定在跳转目标内。见 `../BiHarness/platform/extension/index.tsx:635–651`、`apps/web/src/platform/runtime.ts:101–104` 和 `packages/protocol/schema.ts:1138–1148`。建议保存来源主机、项目、文档及版本，定位引用时再带上图表和筛选。当时的版本不可用时说明原因，用户可以显式查看最新版。核对不同主机的同名文件、旧草稿被新修改替代，以及直接打开历史结果不会重跑查询。

**[T22](06-execution.md#t22) · 全栈**　历史卡片指向 v5，当前 v7。先打开 v5 只读，找不到只提示版本不可用，显式跳转才能看最新版。

<a id="p1-31"></a>

### P1-31　取消后较晚完成的步骤仍可能继续推进

`crates/rover-orchestrator/src/workflows.rs:333–347,474–507,537–544` 写入取消状态后，已开始的步骤可能按内存中的旧状态更新进度。`crates/rover-store/src/ecosystem.rs:318–348,443–454` 按运行或步骤主键更新，缺少预期状态校验。建议取消时通知执行方，并且在执行前和接收结果时检查运行版本，迟到结果只留记录。外部操作结果不明时先核对已有回执，避免重复写入。

**[T02](06-execution.md#t02) · Rust·工作流**　暂停在步骤回调之前，取消、重启再释放回调。终态不回退，无下游执行，外部动作返回未知时待核实。

<a id="p1-32"></a>

### P1-32　引用预览与实际投递缺少来源复核

界面提交所选事件 ID 和文字片段。主机预览按会话读取，未使用传入的工作树 ID。发送路径直接拼接附件片段，未见按所选事件重新核对内容。建议主机验证来源归属和可见范围，按事件核对快照，排队后若授权或版本有变化则保留草稿并提示用户。 依据见 `apps/proverd/src/rpc.rs:1659–1693,2613–2623`、`crates/rover-store/src/queries.rs:967–1018`、`crates/rover-protocol/src/types.rs:843–874`、`crates/rover-agent/src/manager.rs:1319–1335,1587–1597`。离线测试选取两条消息后变更来源归属，核对本地模拟助手收到的内容，确保不补入未选消息，不把失效引用自动改成最新对话。

**[T05](06-execution.md#t05) · Rust·RPC**　选择两条事件后变更来源归属、版本或只改客户端文字。过期请求阻塞，主机重建准确快照，不接受伪造片段。

<a id="p1-33"></a>

### P1-33　并行尝试启动失败，输入可能被清空

`racing.start` 的 TypeScript 接口和输入框传 `candidates`，Rust 直接反序列化要求 `contestants`。调用失败时状态层返回 `null`，输入框依然清空。建议用真实前端请求结构验证主机解码，收到成功回执才清空原草稿。见 `packages/protocol/schema.ts:2214–2219`、`apps/proverd/src/rpc.rs:3031–3036`、`crates/rover-orchestrator/src/racing.rs:30–38`、`apps/web/src/store/useV2Store.ts:407–425`、`apps/web/src/components/canvas/Composer.tsx:444–461`。

**[T04](06-execution.md#t04) · Rust·RPC + 全栈**　对照 Rust 和 TS 的候选字段做往返，注入启动错误。无成功回执时原文、引用、附件和候选配置都保留。

<a id="p1-34"></a>

### P1-34　已撤回的消息仍可能发出，修改后也可能发出旧内容

调度器先复制队首，再按 ID 撤回，只检查调用是否成功。此时若另一台设备抢先撤回，第二次撤回会成功但不写事件。若另一台设备刚更新同一 ID，调度器也仍拿着旧副本。建议在同一事务里按目标会话、队首 ID 和版本认领消息，使用认领到的最新正文和附件。已被撤回或改版的旧副本必须作废。见 `crates/rover-orchestrator/src/automations.rs:802–830`、`crates/rover-store/src/decider.rs:649–669,702–713,930–936`、`crates/rover-store/src/cqrs.rs:275–285,371–377`。

**[T04](06-execution.md#t04) · Rust·存储**　在队首读取和领取之间分别撤回、更新。已撤回投递 0 次，更新后只投新版，已领取不能谎报撤回。

<a id="p1-35"></a>

### P1-35　投递失败可导致消息消失

队首先移出，解析或提交失败后未见恢复。发送中状态会阻止修改，却没有同等的撤回限制。建议把用户撤回和投递完成分开，接收方确认后才出队。复用 `prompt_once` 的请求标识做重试去重，断线后核实结果再决定是否重试。见 `crates/rover-orchestrator/src/automations.rs:817–857`、`crates/rover-store/src/decider.rs:649–661,702–713,770–779`、`crates/rover-agent/src/manager.rs:1304–1339`。

**[T04](06-execution.md#t04) · Rust·存储**　模拟解析失败、启动前失败、受理后断线。失败项可恢复，受理不确定只查原回执，外部动作不重发。

<a id="p1-36"></a>

### P1-36　委派追问缺少按目标排队的保障

普通队列按会话跳过工作中和阻塞的目标。委派追问却直接发起轮次，附件列表为空。队列调度器仅在消息内的目标 ID 为空时才填入所属会话 ID。建议统一经发起委派的 Agent 转达，保留有序附件，绑定目标 ID。目标不一致、已被移除或权限失效时停止投递并保留内容。见 `crates/rover-agent/src/delegation.rs:628–660`、`crates/rover-orchestrator/src/automations.rs:529–565,802–817,842–856`、`apps/web/src/components/canvas/Composer.tsx:295–309,475–505,710–729`。

**[T04](06-execution.md#t04) · Rust·Agent**　给两个子项分别排队，A 等待审批，B 正常。B 可收到自己的附件，A 解锁后才发，无能力时不改投。

<a id="p1-37"></a>

### P1-37　有排队消息的会话仍可能被归档或移入回收站

归档未统一检查队列，移入回收站可被确认参数放行。部分路径先中止运行、拒绝审批和取消问题，再提交状态变更。若变更失败，也可能已经打断工作。建议由主机先原子校验并提交状态变更，成功后才执行清理。批量操作逐项核对结果，失败项留在原处。见 `apps/web/src/components/layout/Sidebar.tsx:652–690`、`apps/web/src/store/outbox.ts:18–49`、`apps/proverd/src/rpc.rs:2231–2241`、`crates/rover-agent/src/manager.rs:1460–1472`、`crates/rover-orchestrator/src/automations.rs:491–511`、`crates/rover-store/src/decider.rs:553–599`。

**[T04](06-execution.md#t04) · Rust·RPC**　有未发、阻塞或待核实队列时单项及批量归档、回收都拒绝。审批、运行和问题状态不受影响。

<a id="p1-38"></a>

### P1-38　工作流可能提前进入验证

主机启动异步轮次后返回已派发，工作流据此记为步骤完成。建议绑定具体轮次与产物版本，等待真实结果再验证。见 `apps/proverd/src/ecosystem_rpc.rs:102–118`、`crates/rover-agent/src/manager.rs:1431–1437`、`crates/rover-orchestrator/src/workflows.rs:476–507`。

**[T02](06-execution.md#t02) · Rust·工作流**　Agent 仅返回已接收，验证器次数应为 0。只有该轮最终成功且产物版本匹配后执行一次验证。

<a id="p1-39"></a>

### P1-39　引导与中断缺少可靠回执

前端在部分 Pi 纯文本场景请求引导，后台将引导与排队存为同一队列命令。中断路径等待固定 120 毫秒，忽略取消和发送错误后仍返回成功。建议等待原轮次确实结束，保留重试内容，按运行时回执显示已引导、已排队或发送失败。见 `apps/web/src/components/canvas/Composer.tsx:483–505`、`crates/rover-orchestrator/src/automations.rs:529–548`、`apps/proverd/src/rpc.rs:2218–2230`。

**[T04](06-execution.md#t04) · Rust·Agent + 全栈**　引导缺能力变排队。取消超过 120 毫秒、失败或无回执时不得发第二轮。仅确认原轮结束后再投递。

<a id="p1-40"></a>

### P1-40　长会话可能丢掉最近上下文

内置 API 路径重建聊天历史时从起点按正序取 200 个事件，然后在这个窗口里寻找最后的压缩摘要。较新的决定可能不在窗口内。建议优先取最近的有效摘要和后续完整轮次，按模型预算向前补齐。在本地模拟服务中核对超过 200 个事件的会话。见 `crates/rover-agent/src/manager.rs:4488–4513`、`crates/rover-store/src/queries.rs:658–672`。

**[T14](06-execution.md#t14) · Rust·Agent**　构造超过 200 事件且靠后有压缩摘要的历史。请求含最新合法摘要及最近完整轮次，超预算有明确提示。

<a id="p1-41"></a>

### P1-41　发送动作可能选错

`apps/web/src/components/canvas/promptInput.logic.ts:40–60` 与 `apps/web/src/components/canvas/PromptInput.tsx:737–751` 的提交判断未区分 Ctrl、Alt 和 Meta，移动系统也整体排除。建议让输入法、列表和代码块先处理普通回车，再按发送偏好、当前草稿、运行状态和队列选择唯一动作。默认回车发送时，`Mod+Enter` 在新草稿后台启动，在运行中使用另一个跟进动作，在空闲会话发送并跳到下一会话。`Mod+Alt+Enter` 在已有会话发送后新建。`Mod+Shift+Enter` 处理首条排队消息，`Alt+↑` 编辑队列。适用时空输入的 `Ctrl+Enter` 处理队首，不支持引导时按已有策略排队并避免重复入队。

**[T13](06-execution.md#t13) · Web·逻辑**　覆盖新建、空闲、运行中、IME、Enter 与修饰键的真值表。每个有效按键只命中对应动作。

<a id="p1-42"></a>

### P1-42　全局唤窗与置顶冲突

`apps/native/src-tauri/src/lib.rs:101` 和 `apps/native/src-tauri/src/tray.rs:123–132` 尝试注册系统级 `Ctrl+Shift+P`。注册成功后 Windows 和 Linux 的同一组合键会与置顶竞争。建议将全局唤窗改为主动绑定，注册失败给出可恢复提示，退出时释放。macOS 的 `⌘+Shift+P` 与 Control 键组合分开处理。

**[T13](06-execution.md#t13) · 原生 + Web**　未配置全局呼出时无系统热键抢占，配置成冲突键拒绝并定位冲突，旧自定义设置可恢复。

<a id="p1-43"></a>

### P1-43　同一个键可能到达多个操作

`apps/web/src/App.tsx:294–345,359–378` 的部分分支未排除额外修饰键，`Mod+Alt+B` 可能误切左栏，`Mod+Shift+J` 可能打开终端。数字键另算仓库顺序，可能偏离分组折叠后的可见行。建议精确匹配修饰键，复用侧栏可见列表，并让打开的模型菜单优先处理数字。终端保留 `Ctrl+B` 等控制序列。参照 `examples/t3code/apps/web/src/shortcuts/dispatcher.ts:50–82,114–135` 与 `examples/t3code/apps/web/src/keybindings.ts:570–579`。

**[T13](06-execution.md#t13) · Web·逻辑**　Mod+Alt+B、Mod+Shift+J、终端内 Mod+D 各只执行一次，缺少能力不吞键。

<a id="p1-44"></a>

### P1-44　批量处理可能把失败报告为成功

`apps/web/src/components/layout/Sidebar.tsx:652–695` 顺序处理归档及移入回收站，忽略 `editDesk` 的布尔值，按选中总数提示成功。`apps/web/src/store/outbox.ts:18–49` 在无控制权、请求失败或切换连接时会返回 `false`。建议以主机确认结果逐条计数，区分失败和回执未知，仅保留未完成项供处理。

**[T10](06-execution.md#t10) · 全栈**　批量处理三项，成功一项、阻塞一项、离线一项。显示准确三类结果和未完成项重试，成功项不再执行。

<a id="p1-45"></a>

### P1-45　切换主机可能改变批量操作的目标

`apps/web/src/components/layout/Sidebar.tsx:341–354,647–680,788–800` 仅保留会话 ID，`apps/web/src/store/outbox.ts:18–22,42–44` 每次调用读取当前连接。批量操作中切换主机后，下一项可能发往新主机。建议确认时绑定主机、会话和操作版本，不可用时停止该项，不能改投另一主机。同一会话 ID 出现在两台主机时要有独立回归测试。

**[T10](06-execution.md#t10) · 全栈**　主机 A 选择后切换同 ID 的 B 再提交。仅对已固定且再确认的 A 执行，B 操作数为 0。

<a id="p1-46"></a>

### P1-46　排队时选定的接收方可能与实际投递不一致

`apps/web/src/components/canvas/Composer.tsx:475–505,899–930` 会锁住模型菜单，但排队消息只携带会话 ID、正文、模式和附件等。`apps/proverd/src/rpc.rs:1838–1848` 调用的 `crates/rover-agent/src/manager.rs:3040–3054,3071–3084,3123–3156` 可更新助手、模型、配置或实例。`crates/rover-orchestrator/src/automations.rs:842–857` 在出队时重新发起请求，`crates/rover-agent/src/manager.rs:99–108,1319–1324` 读取会话当时的配置。建议主机在受理排队项时绑定接收方并在投递前核对，发现改变则显示原接收方与新接收方，原消息可以编辑或撤回。

**[T04](06-execution.md#t04) · Rust·RPC + Web**　排队后改变 Agent、账户、模型或数据许可。保留原目标并要求确认，授权前新旧目标均未收到消息。

<a id="p1-47"></a>

### P1-47　断线重试可能再次发起普通消息

`apps/web/src/store/useWorkbenchStore.ts:1775–1784,2207–2215` 发普通消息和新会话首条消息时没有传 `requestId`。`crates/rover-orchestrator/src/automations.rs:842–857` 也使用不带请求标识的 `prompt`。若主机已受理但客户端未收到回执，重试可能创建另一轮。建议首次发送时就保存稳定的请求标识、目标主机和工作树，重试沿用该标识。用户主动再发一条相同文字则使用新标识。

**[T01](06-execution.md#t01) · Rust·存储 + 全栈**　首次发送和普通追加各在持久化后丢回复。重连查询同一命令，各只生成一次会话或轮次，无重复计费动作。

<a id="p1-48"></a>

### P1-48　手机发送中仍可点击撤回

`apps/web/src/components/mobile/MobileApprovalBanner.tsx:148–180` 点击撤回会直接移除本地条目。`apps/web/src/store/useV2Store.ts:777–808` 在等待主机回执期间仍可能完成发送。建议把本地移除和主机确认撤回区分开。请求发出后显示「正在确认」，已开始执行时明确提供停止入口。撤回前后分别模拟延迟回执和断线，不能出现界面已经撤回、任务仍无提示地执行。

**[T04](06-execution.md#t04) · Android + 全栈**　手机在等待受理时点击撤回。按主机原子结果标明已发送、撤回或待核实，不能仅从本地删除。

<a id="p1-49"></a>

### P1-49　暂存的消息和附件可能恢复到另一台主机的会话

`apps/web/src/store/promptStash.ts:20–31,60–88` 保存了 `scopeKey`，但统一读取全部条目，按条目 ID 取出。`apps/web/src/components/canvas/Composer.tsx:89–105,271–293,763–801` 在各会话展示同一列表，把原附件恢复到当前输入框。此时还需用户发送，但条目本身没有标出原主机和会话。建议默认按来源展示，跨会话复用要明确目标，先校验文件和会话引用，失败时保留原条目。

**[T16](06-execution.md#t16) · Web·逻辑**　在 A 暂存含本地附件的草稿，切到同名 B。列表不泄露且不能直接按 ID 取回。回 A 可恢复。

<a id="p1-50"></a>

### P1-50　暂存列表已满时，取回最早的草稿可能让它消失

`apps/web/src/store/promptStash.ts:6,76–87` 只保留最新 20 条。`apps/web/src/components/canvas/Composer.tsx:271–293` 先暂存当前输入，再取出选定项。若列表已满并选择最早一条，插入时已将它挤出，随后找不到这条草稿。建议把交换合为一次更新，在保存成功前保留原列表和两个版本的正文、引用与附件。给 `apps/web/src/store/promptStash.test.ts:9–47` 增加满栈交换、校验失败及跨主机同名会话的用例。

**[T16](06-execution.md#t16) · Web·逻辑**　填满 20 条并在输入框保留另一份草稿，恢复最早一条。交换原子完成，失败时两份原文均保留。

<a id="p1-51"></a>

### P1-51　关闭终端标签会结束运行中的进程

`apps/web/src/components/inspector/PtyPanel.tsx:264–276` 的关闭按钮调用 `killPty`，`apps/web/src/store/useWorkbenchStore.ts:2249–2254` 会对运行中的终端调用 `pty.kill`。`crates/rover-net/src/server.rs:902–911` 直接终止终端。建议将「关闭标签」改为仅解除本端查看，运行中的终端可从总览找回。「终止进程」单列，明确影响其他设备，并由主机复核控制权。

**[T15](06-execution.md#t15) · Rust·PTY + 全栈**　关闭标签后测试子进程仍有相同 PID，重连可读。显式终止后进程退出，空闲非固定标签自动关闭。

<a id="p1-52"></a>

### P1-52　自动恢复终端可能改变远端显示

`crates/rover-net/src/server.rs:767–789,830–849` 和 `crates/rover-net/src/access.rs:185–204` 表明已有控制者时需要用户主动接管，但终端无人控制时具备权限的连接可以在附加时直接成为控制者。`apps/web/src/components/pty/TerminalView.tsx:144–150,292–302` 获得控制权后会调整终端行列数。恢复视图时建议使用纯观察模式，直到主动接管才允许输入和调整大小。

**[T15](06-execution.md#t15) · Rust·RPC**　电脑持有终端，手机恢复阅读。未接管前尺寸、输入和所有者不变，主动接管后旧持有者写入立即被拒。

<a id="p1-53"></a>

### P1-53　浏览器页面卸载可能停止引擎中的工作

`apps/web/src/components/documents/DocumentStage.tsx:139–148,574–585` 按工作树筛选标签，`apps/web/src/components/documents/Browser.tsx:589–603` 在组件卸载时统计当前客户端的其余浏览器标签，没有其他标签就尝试停止。`crates/rover-net/src/engine_bridge.rs:482–489,659–675,694–698,724–725` 有连接归属检查，但当前控制连接发出的停止请求可能中断原任务。建议由主机分别跟踪用户视图和任务依赖，切换项目、关闭标签仅取消本视图订阅。

**[T15](06-execution.md#t15) · 全栈**　切换标签、切会话和卸载页面不停止活动浏览器工作。显式停止只影响对应实例。

<a id="p1-54"></a>

### P1-54　浏览器控制连接异常断开后，重连可能受阻

`crates/rover-net/src/server.rs:547–554` 释放终端控制并关闭连接。`crates/rover-net/src/engine_bridge.rs:339–352,482–489,629–635` 注册了引擎断开监听，并按界面连接 ID 判定控制者。所查路径未见界面连接断开后同步释放浏览器控制权。建议对失效连接解除控制绑定，保留实际运行任务，重新核准控制权。用两个临时客户端断线再连验证，确保过期事件不会影响新连接。

**[T15](06-execution.md#t15) · Rust·RPC**　模拟控制连接异常关闭。旧租约到期或显式释放后可重新接管，晚到的释放不影响新持有者。

<a id="p1-55"></a>

### P1-55　取不到数据时会误报健康

`apps/web/src/components/workspaces/UsageWorkspace.tsx:224–235,1571–1582` 将状态请求失败变为 `null`，可能继续显示旧值，首次为空时显示「全部 Provider 状态健康」。`crates/rover-agent/src/rate_limit_guard.rs:338–345` 读取冷却记录失败也会返回空列表。建议分别显示暂不可用、未提供、已过期、未观察到限流和明确耗尽。断开主机、换账号、存储出错及新旧请求乱序时，不得用另一份额度替代。

**[T14](06-execution.md#t14) · Web·逻辑**　额度接口部分失败、为空、过期及主机离线分别展示来源和时效。不得显示充足、已耗尽或健康。

<a id="p1-56"></a>

### P1-56　旧工作进程可能把未知工作标记为完成

旧待执行项的默认分支返回成功。部分 Desk 持久化错误也未传回完成判断。引入新类型前先按处理能力领取，并让失败持久化可重试。不能只给新工作起一个不同的名称后放进旧消费者可领取的集合。见 `crates/rover-orchestrator/src/automations.rs:727–784`。

**[T01](06-execution.md#t01) · Rust·存储 + 编排**　让旧消费者和升级后的消费者都可见测试库。未知类型保留待取或隔离，持久化失败时没有成功回执。修复后仅一次生效。

<a id="p1-57"></a>

### P1-57　过期租约的迟到结果可能确认新一轮工作

领取回收到期租约，工作进程名是固定值，完成条件还接受 pending。若有重入或多代进程交接，仅凭名称无法区分两次领取。完成和失败同时约束租约所有者、代次、状态和有效期限，超时先核实外部结果。见 `crates/rover-store/src/cqrs.rs:616–699`、`crates/rover-orchestrator/src/automations.rs:727–733,768–781`。

**[T01](06-execution.md#t01) · Rust·存储**　使用可控时钟让 A 领取后过期，被 B 重新领取。A 的成功和失败均不能改 B 的状态，B 未领前 A 也不能确认 pending。

<a id="p1-58"></a>

### P1-58　追加迁移不会自动继承旧备份条件

当前备份分支枚举 14 至 16。新增版本时需显式提供兼容检查、备份触发和恢复证明。这是下一次升级的前置风险，不表明已有迁移一定丢失数据。见 `crates/rover-store/src/migrations.rs:709–764`。

**[T07](06-execution.md#t07) · Rust·迁移**　临时库升级到新序号前强制备份失败，不得开始需要备份的迁移。正常路径在副本恢复并对比队列、会话、游标和插件命名空间。

<a id="p1-59"></a>

### P1-59　私有事件和全局连续游标需要一起设计

事件列表按全局序号查询，原生客户端检测非连续事件后重连或请求重建。新增设备私有草稿与插件结果时，如果只在发送端略过事件，会产生可见空洞。分离私有数据与公开通知，按权限扫描回放并交付受信水位。当前已有缺口恢复路径，仍需验证新过滤语义。见 `crates/rover-net/src/eventbus.rs:29–86`、`crates/rover-net/src/server.rs:610–658`、`crates/rover-store/src/queries.rs:90–117`、`apps/web/src/transport/live.ts:54–79,303–343`。

**[T08](06-execution.md#t08) · Rust·网络 + Web**　授权 A、未授权 B 同时在线，A 的两个可见事件之间加入私有事件。B 不见内容也不反复重连。清空缓存模拟长断线后，重建快照不会略过新待办。

<a id="p1-60"></a>

### P1-60　部分协商文本解析缺少字符边界检查

指纹前缀的兼容判断使用固定字节偏移切分 Rust 字符串。即使长度符合要求，偏移也可能落在字符内部。改用安全的字符串或字节前缀判断，遇到格式错误返回受控拒绝。保留所有指纹均须通过的约束。见 `crates/rover-net/src/p2p.rs:113–135`。

**[T08](06-execution.md#t08) · Rust·网络**　测试正常多段、大小写兼容、非 ASCII 和格式异常文本。错误返回协议失败，无 panic、无降级，下一次合法连接仍能建立。

<a id="p1-61"></a>

### P1-61　开发兼容传输会把令牌放入 URL

非原生 WebSocket、鉴权探测和配对兼容路径处理查询串中的令牌。URL 可能进入调试或代理记录。限定为隔离测试并使用一次性测试身份。正式原生通道保持凭据只在原生端传递。需验证发布包可达性，不据此认定已经发生泄露。见 `apps/web/src/transport/live.ts:159–177`、`apps/web/src/transport/ws.ts:182–190,228–238,781–789`。

**[T08](06-execution.md#t08) · Web·传输 + 原生**　本地模拟探测失败、错误页、配对与重连。发布模式无查询令牌、无自动回退，测试输出、历史、错误、截图无测试标记。

<a id="p1-62"></a>

### P1-62　按首段解析工具 ID 与 BI 声明不兼容

两个调用点按首个点取服务且固定 30 秒，BI 声明把工具映射到 bi.engine 并指定超时。按声明解析服务、方法、权限和上限，传入已冻结的受限上下文。此项是集成兼容风险，和越权检查 P0-08 分开验收。见 `apps/proverd/src/rpc.rs:1800–1832`、`apps/proverd/src/main.rs:752–779`、`../BiHarness/platform/product.py:43–61,271–279`、`crates/rover-platform/src/lib.rs:456–505`。

**[T21](06-execution.md#t21) · Rust·平台 + 契约**　UI 与 Agent 对同一注册工具得到同一目标服务、方法和超时策略。未知前缀不回退。声明允许的长步骤以虚拟时钟验证，不重复执行。

<a id="p1-63"></a>

### P1-63　多张图表引用与单选区调用形状不一致

基线的多选引用会保留一个 references 数组，但依赖选区的部分服务方法读取单个 path、revision 和 documentId。PrismRover 适配器应分开管理有序引用与本次工具选择，版本不兼容则要求明确目标。见 `../BiHarness/platform/extension/index.tsx:572–585,722–725`、`../BiHarness/rust/crates/bih-server/src/workbench.rs:254–266,283–289`、`../BiHarness/rust/crates/bih-server/src/workbench/studio.rs:155–181`。

**[T30](06-execution.md#t30) · Rust·适配器 + Web**　按 A、正文、B 顺序插入。只有 B 被选作本次目标时服务仅接收 B。歧义或旧版本拒绝写入，不能丢 A 或自动取末项。

<a id="p1-64"></a>

### P1-64　已有任务查询和任务写入的前后端字段未对齐

task.list 声明项目与状态筛选，但两个查询别名共用按 owner 或 role 过滤的实现，存储层也只按 ownerId 过滤。传入项目、状态不会自动缩小结果。写入一侧声明 roleId、sourceRef 等，另一侧反序列化 ownerId、number、externalRef 等必需字段。统一领域对象和两组兼容适配。先校验可见范围，再按显式条件查询。现有编排任务不能充当会话分组或授权来源。见 `packages/protocol/schema.ts:780–793,2206–2213,2739–2746`、`apps/proverd/src/rpc.rs:3259–3288`、`crates/rover-store/src/v2.rs:544–565`、`crates/rover-protocol/src/v2.rs:259–273`、`apps/web/src/store/useV2Store.ts:272–291`。

**[T10](06-execution.md#t10) · Rust·存储 + RPC + Web**　用两项目和三个状态测试两个别名的过滤、序列化、回读。缺少归属的对象在限定查询中不得出现。正常加载角色列表仍保持，未知写入字段不可静默丢失。

<a id="p1-65"></a>

### P1-65　待审批可能被归类为限流

请求权限和额度限制都会把会话置为 blocked。聚合器在权限列表查询失败时仍会继续，把没有匹配项的阻塞会话归类为 quota_429。状态来源不全时应显示待刷新或未知，只有明确的限流事实才能展示额度受限。保留最后可见版本并标记时效。见 `crates/rover-agent/src/manager.rs:2118–2140,3223–3248,3291–3308,3329–3367`、`crates/rover-orchestrator/src/needs_you.rs:7–9`、`apps/proverd/src/rpc.rs:2988–2991`。

**[T11](06-execution.md#t11) · Rust·Agent + Web**　有真实待审批和没有限流信号时，让权限读取失败。界面显示待刷新，不能显示 429。读取恢复后原请求仍可准确回答，不能新增第二条。

## P2　可用性与一致性

<a id="p2-01"></a>

### P2-01　待处理计数与未读提醒含义不一致

侧栏统计全部审批、问题和两个告警类型，展开后分别最多列 5、3、3 项。桌面浮层会过滤当前会话并补充阻塞提示。移动端底栏只统计审批和问题。建议从同一份待处理记录派生不同视图，区分尚未处理、未读和已静音。见 `apps/web/src/components/layout/Sidebar.tsx:356–377,1026–1089`、`apps/web/src/components/canvas/needsYou.logic.ts:78–144`、`apps/web/src/components/mobile/MobileBottomTabs.tsx:16–23`。

**[T11](06-execution.md#t11) · Web·逻辑**　超过折叠上限的待办在三端显示相同总量，静音改变通知，查看改变未读，处理才减少待办。

<a id="p2-02"></a>

### P2-02　进度与正文的层次

现有逻辑在运行时展开整轮，结束时将多项活动折成总时长与调用次数，压缩记录另占整块。已选定智能展开与折叠。按会话、执行轮次和连续活动组记录自动、手动展开、手动收起三种状态。运行中显示当前动作，完成后仅收起自动展示的普通活动。错误、提问和审批独立显示。见 `apps/web/src/components/canvas/EventTimeline.tsx:780–850,1034–1064,1393,1549–1557`、`apps/web/src/components/canvas/ChatParts.tsx:256–297`。

**[T14](06-execution.md#t14) · Web·逻辑**　用户手动展开的已完成活动在流更新后仍展开，收起不被抢回，错误及待办保持可见。

<a id="p2-03"></a>

### P2-03　处理待办后返回可能丢失阅读位置

消息列表重新挂载时重置定位信息，默认跟随最新消息。建议按主机、任务和会话记住可见消息 ID、相对偏移及是否跟随底部。验收时在会话 A 回看旧消息，选中草稿中的文字，去会话 B 处理一项审批再返回。原选区、附件和阅读位置应保留，期间到达的新消息只提示未读。见 `apps/web/src/components/canvas/MainCanvas.tsx:33–35`、`apps/web/src/components/canvas/EventTimeline.tsx:1640–1658`。

**[T10](06-execution.md#t10) · 全栈**　滚动到历史消息并选择草稿文字，跳去另一条待办后返回。恢复事件锚点和选区，新消息只增未读。

<a id="p2-04"></a>

### P2-04　同一项目内缺少选取其他会话的入口

现有 `$` 候选列表只收集其他仓库的会话。迁移到 `@` 后，同一项目的其他会话也应可选。建议结果显示所属项目、分组和会话标题，同名时补充主机或工作树。见 `apps/web/src/components/canvas/PromptInput.tsx:163–189`、`apps/web/src/components/canvas/ProjectReference.tsx:40–80,179–200`。

**[T13](06-execution.md#t13) · Web·逻辑 + 全栈**　同项目与跨项目存在同名会话。@ 菜单可区分主机和项目，选会话不切换投递对象。

<a id="p2-05"></a>

### P2-05　设置和实际操作分散

`apps/web/src/components/modals/Shortcuts.tsx:6–46,52–100` 提供四个输入前缀与上传组合键，合并判断 Ctrl 与 Meta。当前 `Ctrl+U` 选附件，与 T3 Code 用量冲突。`apps/web/src/components/canvas/PromptInput.tsx:621–630` 用 `Mod+Shift+S` 暂存草稿，和 T3 Code 的完成标记冲突。建议改用 `Mod+S` 暂存，并保留文件编辑器的保存键。`apps/web/src/components/canvas/EventTimeline.tsx:1531–1542`、`apps/web/src/components/inspector/PtyPanel.tsx:170–181` 和 `apps/web/src/components/pty/ThreadTerminalDrawer.tsx:115–128` 分别处理查找。建议按焦点统一分发，保留编辑器保存、链接与终端复制等局部操作，菜单和提示从同一份生效配置生成。

**[T13](06-execution.md#t13) · Web·逻辑**　设置修改、解绑、重置后，菜单提示、命令面板和真实按键同时生效，重启仍一致。

<a id="p2-06"></a>

### P2-06　还原草稿时可能把普通文字标成技能

`apps/web/src/components/canvas/PromptExtras.tsx:221–236,304–334` 将带标识的附件写成引用占位符，部分其他指令仅保留文字。恢复时按正则把 `$PATH` 这类以美元符号开头的词显示为技能。历史导航、暂存恢复和会话时间线均使用此解析，见 `apps/web/src/components/canvas/Composer.tsx:154–173,271–292` 与 `apps/web/src/components/canvas/EventTimeline.tsx:2204`。这里只确认显示和还原路径，未发现由此直接执行技能的证据。

**[T13](06-execution.md#t13) · Web·逻辑**　纯文本 $PATH、$100 与真实技能并存。暂存、恢复、重编辑后仅原有技能保留类型与顺序。

<a id="p2-07"></a>

### P2-07　旧请求的回执可能指向新的轮次

`crates/rover-agent/src/manager.rs:1319–1334` 命中重复请求后返回当前会话，`apps/proverd/src/rpc.rs:1689–1693` 使用当前轮次计数生成回执。建议按原请求返回首次受理的事件和轮次。补测第 3 轮丢失回执、另一设备完成第 4 轮后再重试第 3 轮，必须定位第 3 轮且不新增消息。

**[T01](06-execution.md#t01) · Rust·存储**　请求 R 对应轮次 1，已到轮次 3 时重放 R。回执仍指向 1，使用相同 ID 和不同正文返回冲突。

<a id="p2-08"></a>

### P2-08　SQL 编辑稿没有逐个文档区分

`../BiHarness/platform/extension/index.tsx:122,383–387` 读取和更新同一个 `sql` 键。`apps/web/src/platform/runtime.ts:59–80`、`apps/web/src/store/documents.ts:39–42` 按产品、主机、工作树和扩展划分状态。支持多个 SQL 文档时应再按文档区分，验收时交替编辑两个标签，切换会话和重启后各自恢复原文，不自动执行查询。

**[T22](06-execution.md#t22) · 全栈**　在两个文档和不同项目的同名 SQL 页写不同草稿。重开分别恢复，保存一页不改变另一页。

<a id="p2-09"></a>

### P2-09　倒计时归零后仍会每秒刷新

`apps/web/src/components/workspaces/UsageWorkspace.tsx:325–334,1586–1613` 用静态 `active` 决定定时器开关，却按当前时间决定文案。最后一条冷却结束后应停止计时并按需重查，区分本地等待时间与服务确认的额度重置。用虚拟时钟覆盖归零、后台休眠再唤醒和过期数据。

**[T14](06-execution.md#t14) · Web·逻辑**　假时钟到达重置点后秒级定时器停止，合并为一次刷新，切后台或卸载不留活动定时器。
