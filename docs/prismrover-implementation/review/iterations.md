# 复测时发现的其他问题

[验收入口](README.md) · [原 87 条逐项复核](traceability.md) · [场景索引](acceptance.md) · [性能复测](performance.md)

这里列出本轮验收中影响用户或会让测试误报的例子。每项链接指向保留下来的回归，按编号即可单跑。表中分别说明旧行为、修正和验证重点。用例采用临时环境和固定输入，保留失败条件，不把带路径、内容或凭据的原始运行输出带入仓库。

## 可观察的行为

| 触发条件和问题 | 修改后应观察到的结果 | 回归 |
|---|---|---|
| 工作流审批曾把显式传入的 `stepId: null` 当成省略，可能提前消费待办 | 逐个检查步骤、尝试次数、答复和决定编号。拒绝有歧义的字段，保留省略可选值的兼容路径。错误返回后仍能用正确决定处理原请求 | [E100](../../../e2e/fullstack/100-workflow-inbox.spec.ts) [处理](../../../apps/proverd/src/ecosystem_rpc.rs) [契约 C03](contracts.md) |
| 传入损坏的业务编号时，请求可能以无编号方式执行。未知计划模式回退为执行，客户端还能填写调度来源 | 创建和发送区分省略、错误及冲突编号。直接发送和排队拒绝伪造的触发来源与非法模式。旧版省略编号仍能使用，不能借此取得回执保证 | [E73](../../../e2e/fullstack/73-submission-recovery.spec.ts) [E121](../../../e2e/fullstack/121-command-identity.spec.ts) [入口单测](../../../apps/proverd/src/rpc/submission.rs) |
| 新稿的异步初始化落后于下一次聚焦，Ctrl+N 后有时打不进字，或把输入焦点从搜索框夺回 | 等编辑器挂载后执行最新仍有效的聚焦意图。换会话、手动点选其他控件和关闭入口都能取消旧意图 | [E43](../../../e2e/fullstack/43-workbench-shortcuts.spec.ts) [E116](../../../e2e/fullstack/116-unassigned-drafts.spec.ts) [E119](../../../e2e/fullstack/119-starter-focus.spec.ts) |
| 主机选择顺序取决于谁先响应，次要主机可能占用初始工作台 | 首选主机优先，用户主动切换后迟到的响应不能抢回当前会话 | [E82](../../../e2e/fullstack/82-host-continuity.spec.ts) [E105](../../../e2e/fullstack/105-host-start.spec.ts) |
| 两个窗口都在编辑第一条消息，切项目时旧草稿被覆盖 | 没有项目也能保留首条草稿。明确选择目标后再移交，另一个窗口的未发草稿保持独立 | [E24](../../../e2e/fullstack/24-draft-stash.spec.ts) [E74](../../../e2e/fullstack/74-window-drafts.spec.ts) [E116](../../../e2e/fullstack/116-unassigned-drafts.spec.ts) |
| 先换主机再批量归档，网络超时和拒绝无法区分 | 只向原目标核对回执，按成员展示部分失败，不能重放已完成操作 | [E20](../../../e2e/fullstack/20-session-groups.spec.ts) [E82](../../../e2e/fullstack/82-host-continuity.spec.ts) |
| 窄面板隐藏供应商后，短模型名仍被固定比例截断，长会话名挡住按钮 | 可用空间让给模型名和操作，在小屏、大字体、横竖屏、悬停和键盘焦点下分别检查 | [E98](../../../e2e/fullstack/98-workbench-size.spec.ts) [E101](../../../e2e/fullstack/101-workbench-zoom.spec.ts) |
| 选区滚出可视窗口、滚动条拖动期间失焦、另一个指针先松开或离开会话 | 选区与阅读位置保持。只释放所属指针，失焦、取消或卸载都能清理监听。跳转被打断后可继续滚动 | [E10](../../../e2e/fullstack/10-scroll-needsyou-sidebar.spec.ts) [E58](../../../e2e/fullstack/58-reading-return.spec.ts) [E120](../../../e2e/fullstack/120-timeline-lifetime.spec.ts) |
| 工具返回与普通回答、计划混排。长记录反复搜索重新匹配同一批工具结果 | 只聚合真正配对的活动，按轮次和用户决定分隔。搜索复用索引，目标精确落在原始工具行 | [E56](../../../e2e/fullstack/56-activity-order.spec.ts) [E57](../../../e2e/fullstack/57-codex-activity.spec.ts) [逻辑单测](../../../apps/web/src/components/canvas/activityRuns.logic.test.ts) |
| 用户在正文、差异或项目文件中查找，关闭结果后焦点或作用域错误 | 查找留在启动区域，输入法选字不执行命令，Escape 可逐层返回。过期分页不可拼到新查询 | [E113](../../../e2e/fullstack/113-history-search.spec.ts) [E115](../../../e2e/fullstack/115-project-search.spec.ts) [E118](../../../e2e/fullstack/118-patch-search.spec.ts) |
| 子 Agent 多次尝试后，离线完成事件落到错误轮次，或停止委派误停独立分叉 | 恢复时按来源和实际轮次调取历史，保护等待中的后代。提升为独立会话的工作继续运行 | [E79](../../../e2e/fullstack/79-swarm-navigation.spec.ts) [E81](../../../e2e/fullstack/81-delegation-recovery.spec.ts) [E93](../../../e2e/fullstack/93-delegation-limits.spec.ts) [E94](../../../e2e/fullstack/94-delegation-replay.spec.ts) |
| 内置 API 缺少与原生工具相同的提问和跳过路径 | 等待项绑定原轮次，用户在发起处回答或跳过。停止后等待者释放，子任务得到自己的答复 | [E87](../../../e2e/fullstack/87-question-blocks.spec.ts) [E102](../../../e2e/fullstack/102-api-question.spec.ts) |
| 决定只在当前窗口消失，事后查不到处置经过。提交时断线容易再次确认 | 答复与回执绑定到原轮次。入库失败保留可处理项，两端同时提交只产生一个结果，丢失确认时核对原决定 | [E73](../../../e2e/fullstack/73-submission-recovery.spec.ts) [E103](../../../e2e/fullstack/103-decision-history.spec.ts) [E108](../../../e2e/fullstack/108-decision-receipts.spec.ts) |
| 审批快照加载失败或设备从后台回来，空数据掩盖未处理问题 | 明确标出状态过期。恢复到前台时按主机补读，定位对应请求并保留草稿 | [E97](../../../e2e/fullstack/97-pending-refresh.spec.ts) [E104](../../../e2e/fullstack/104-decision-recovery.spec.ts) [E107](../../../e2e/fullstack/107-approval-navigation.spec.ts) |
| 配对用户在降权或重连时可能看到审批详情、重放旧许可 | 只读角色仅获允许的摘要。快照、推送、回放一致。控制端只能作单次普通决定，不能保存授权 | [E60](../../../e2e/fullstack/60-automation-authority.spec.ts) [E106](../../../e2e/fullstack/106-approval-scope.spec.ts) |
| 模型替换时丢失输入约束，或排队消息借用了另一会话的授权 | 收件人、计划要求和发送者授权绑定到原消息。无法执行原约束时保留草稿或原运行，不能切换到更宽的方式发送 | [E36](../../../e2e/fullstack/36-queue-authorization.spec.ts) [E37](../../../e2e/fullstack/37-steering.spec.ts) [E49](../../../e2e/fullstack/49-runtime-guard.spec.ts) [E96](../../../e2e/fullstack/96-dispatch-scope.spec.ts) |
| 项目记忆同名、禁用文件格式破损或已删除的内容仍能被检索 | 按项目身份刷新，异常时保持禁用。搜索和工作区预览都要核对当前内容，回收站内容不能通过历史打开 | [E77](../../../e2e/fullstack/77-rover-memory.spec.ts) [E110](../../../e2e/fullstack/110-context-navigation.spec.ts) [E111](../../../e2e/fullstack/111-memory-disclosure.spec.ts) [E112](../../../e2e/fullstack/112-vault-freshness.spec.ts) |
| 外部历史很长、替换了磁盘记录或有两种来源指向同一条消息 | 限量分页、去重、验证恢复目标。已导入会话可通过工作台查找，未导入的外部历史留在主机 | [E40](../../../e2e/fullstack/40-native-lineage.spec.ts) [E113](../../../e2e/fullstack/113-history-search.spec.ts) [E114](../../../e2e/fullstack/114-cli-history.spec.ts) |
| 切换技能时上次预览迟到，其他窗口保存旧 MCP 记录可能复活已撤销的服务 | 身份与版本匹配后才更新。索引损坏时不回退到更宽的配置。区分当前可见工具、安装范围与运行条件 | [E91](../../../e2e/fullstack/91-skill-state.spec.ts) [E92](../../../e2e/fullstack/92-mcp-settings.spec.ts) [E109](../../../e2e/fullstack/109-tool-catalog.spec.ts) |
| 两个插件窗口争用编辑权，授权变化后原表单仍能插入 | 租约与授权都有效才能提交。撤权后停止新动作，保留未提交的表单内容 | [E28](../../../e2e/fullstack/28-plugins.spec.ts) [E52](../../../e2e/fullstack/52-catalog-isolation.spec.ts) |
| 验证结果推送到两个打开的审查页，自动刷新比较占用独占锁。并发评分把刚通过的候选误记为忙碌 | 比较和评分共用只读锁。重新核对工作树和活动线程，保留写操作的独占要求。新增并发断言在修复前 3/3 失败，修复后单独连续 8 次通过 | [E29](../../../e2e/fullstack/29-delivery.spec.ts) [检出锁](../../../crates/rover-git/src/manager.rs) [互斥用例](../../../crates/rover-git/src/hardening_tests.rs) |
| 相同提交下换分支，原交付或恢复预览仍然可用 | 复验分支、目录、内容及审批范围。恢复要查看实际反向变更，选择方案不隐式清理其他候选 | [E29](../../../e2e/fullstack/29-delivery.spec.ts) [E38](../../../e2e/fullstack/38-snapshot-races.spec.ts) [E55](../../../e2e/fullstack/55-cleanup.spec.ts) [E64](../../../e2e/fullstack/64-hunk-review.spec.ts) |
| 定时或外部触发配置不完整、预算无法实施，旧行为可能放宽执行条件 | 拒绝歧义目标和无法实现的预算。定时授权不可转给手动执行，发布与运行前分别检查 | [E31](../../../e2e/fullstack/31-schedules.spec.ts) [E60](../../../e2e/fullstack/60-automation-authority.spec.ts) [E61](../../../e2e/fullstack/61-triggers.spec.ts) [E78](../../../e2e/fullstack/78-checkout-bindings.spec.ts) [E90](../../../e2e/fullstack/90-trigger-validation.spec.ts) |
| 启动流程后回执丢失、切分支、暂停时撤权或取消后迟到的步骤继续执行 | 从原运行记录恢复。执行前复核目标，按原等待项处理。桌面收件箱和移动横幅能到达同一条待办 | [E30](../../../e2e/fullstack/30-graph.spec.ts) [E69](../../../e2e/fullstack/69-schedule-receipts.spec.ts) [E95](../../../e2e/fullstack/95-workflow-artifacts.spec.ts) [E99](../../../e2e/fullstack/99-workflow-start.spec.ts) [E100](../../../e2e/fullstack/100-workflow-inbox.spec.ts) |
| 用会话“完成”代替停止运行，或其他窗口收不到标记 | 完成是单独的组织属性。实时同步时保留执行、排队和文本编辑，撤销只作用于正确的对象 | [E117](../../../e2e/fullstack/117-session-marks.spec.ts) |

## 验证过程中的修正

- 最初的一次 CLI 探测可能选中已安装的 Codex 和 Claude Code。该次结果作废，无法从那次运行证明完全离线。后续使用临时 HOME、显式列出的替身和仅有回环网络的环境，验证未使用正式登录或真实配额。见 [运行时隔离](../../../e2e/fullstack/52-catalog-isolation.spec.ts) 与 [临时主机](../../../e2e/fixtures/proverd.ts)。
- [E08](../../../e2e/fullstack/08-ui-overhaul-and-edge-cases.spec.ts) 原测试按第一个匹配项判断内容，可能选到隐藏标题。定位改为实际可见标题和相应标签。[E09](../../../e2e/fullstack/09-cqrs-workbench-regressions.spec.ts) 曾在滚动恢复时强制点击，现按真实鼠标路径检查准确轮次和分叉结果。
- [E120](../../../e2e/fullstack/120-timeline-lifetime.spec.ts) 在浏览器运行成功后，复核日志仍发现 TypeScript 对 SVG 元素的 click 方法报错。现在先验证按钮类型。重新独立运行端到端类型检查，确保后续成功的 SDK 步骤不会掩盖前一步的错误。
- 压测页面遗漏统一快捷键初始化，Ctrl+F 不能打开会话查找。现由 [压力夹具](../../../e2e/perf/timeline.jsx) 安装生产快捷键，并要求定位实际工具输出。额外检查同页六次装卸后的堆、节点和监听器。
- 并行打包时记录到长会话首次显示和旧记录刷新变慢。复测保留原样本并单独列出空闲环境结果。不同负载和实现同时变化，不能把全部差异归因于单项优化。

- [桌面连接页](../../../apps/web/src/components/modals/HostDevices.tsx) 在没有可用直连地址时短暂提供了配对入口，地址刷新还会令刚找到的控件失效。现等待可用地址并按主机和连接重新初始化。原生测试从首次渲染起观察按钮，再解码一次性邀请并执行撤权。
- WebDriver 控制的窗口会拦截普通文件输入，另开窗口又可能处于不同布局。原先跨窗口使用坐标，在未配置助手时新草稿没有输入区。现在 [桌面烟测](../../../e2e/desktop/native_shell.py) 通过 Ctrl+1 定位已有会话，使用隔离 X11 选区的所有权确认焦点，再发送 Ctrl+U，要求原生门户收到多选请求。
- Android 首次出现一次主机管理连接握手超时。单独反复握手未复现，未确定网络根因。[模拟器脚本](../../../scripts/smoke-android.py) 在一次授权过程中复用同一条已钉扎管理连接，使用递增请求号核对设备身份、审批和状态回读。没有增加写入重试。
