# 原始问题与验证

本地验证 87

[验收说明](README.md) · [表格](traceability.csv) · [原始标准](../traceability.csv)

编号沿用实施手册。每项列出可复核的测试或实现入口。全栈 E 编号指向同编号的测试文件。原始列中的位置对应评审前快照，下面的代码链接对应本次工作区。

<a id="p0-01"></a>

## P0-01　自动化可能投到其他项目

**本地验证**　删除或替换绑定的工作树会停止调度，标记需要重新绑定。不会选择别的仓库或最近活跃会话。

- 验收要求　删除 A 的触发目标，B 有更新的会话。运行一次后只出现 requiresBinding，B 和首个项目均收到 0 条消息。

- [t03_automation_target_binding_roundtrip_tree_isolation_and_missed_schedule_catchup](../../../apps/proverd/src/rpc_tests.rs#L3400)
- [61-triggers.spec.ts](../../../e2e/fullstack/61-triggers.spec.ts)
- [78-checkout-bindings.spec.ts](../../../e2e/fullstack/78-checkout-bindings.spec.ts)

<a id="p0-02"></a>

## P0-02　选择独立工作树仍可能写到原目录

**本地验证**　同一输入可复用会话、新建会话或建工作树。建树失败时未创建执行轮次，原目录与 Git 索引保持原样。

- 验收要求　同一基线分别选复用、独立会话、隔离工作树。隔离建树失败不得启动 Agent，原目录与索引逐字节不变。

- [t03_automation_target_binding_roundtrip_tree_isolation_and_missed_schedule_catchup](../../../apps/proverd/src/rpc_tests.rs#L3400)
- [69-schedule-receipts.spec.ts](../../../e2e/fullstack/69-schedule-receipts.spec.ts)
- [78-checkout-bindings.spec.ts](../../../e2e/fullstack/78-checkout-bindings.spec.ts)

<a id="p0-03"></a>

## P0-03　采纳可能丢失其他候选的成果

**本地验证**　选择候选不删除其他工作树或终止其会话。清理由另一次操作执行，保留未提交、未合并、运行中和目录已变更的候选。

- 验收要求　A 被选中，B 有未提交改动，C 仍在运行。选择后无取消、删分支或提交。主动清理仅逐项执行已授权且空闲的目标。

- [p0_03_racing_adopt_rpc_defaults_cleanup_false_and_preserves_dirty_and_running_losers](../../../apps/proverd/src/rpc_tests.rs#L2136)
- [p0_03_remove_worktree_restores_shared_links_and_watcher_when_forced_remove_fails](../../../crates/rover-git/src/hardening_tests.rs#L854)
- [29-delivery.spec.ts](../../../e2e/fullstack/29-delivery.spec.ts)
- [55-cleanup.spec.ts](../../../e2e/fullstack/55-cleanup.spec.ts)

<a id="p0-04"></a>

## P0-04　不同入口对“采纳”的处理不一致

**本地验证**　协作合并和方案采纳各自绑定预览。已注入备份失败、目标变化和冲突。校验两个检出目录、分支、树与操作者，拒绝直接确认和重放。

- 验收要求　两种入口做同一份预览，注入备份写入失败和冲突。目录、HEAD、索引均不变，未报告已合入。

- [p0_04_swarm_merge_aborts_on_backup_checkpoint_failure_without_mutating_target](../../../apps/proverd/src/rpc_tests.rs#L2481)
- [p0_04_swarm_merge_surfaces_explicit_error_when_merge_abort_fails](../../../apps/proverd/src/rpc_tests.rs#L2631)
- [p0_04_verify_clean_post_abort_state_rejects_lingering_merge_head_and_drifted_index](../../../crates/rover-orchestrator/src/swarm.rs#L1305)
- [p3_cross_framework_swarm_board_tasks_dry_run_and_confirmed_merge](../../../apps/proverd/src/rpc_tests.rs#L1346)
- [12-security-skills-delegation-swarm.spec.ts](../../../e2e/fullstack/12-security-skills-delegation-swarm.spec.ts)
- [29-delivery.spec.ts](../../../e2e/fullstack/29-delivery.spec.ts)

<a id="p0-05"></a>

## P0-05　共享目录排除失败仍可能生成快照

**本地验证**　排除命令失败、临时清单残留共享目录均中止。正常快照不移动 HEAD，也不写用户索引。

- 验收要求　临时索引排除共享目录失败或校验清单残留共享文件时中止。旧 ref 不移动，工作区与索引不动。

- [p0_05_checkpoint_aborts_on_shared_dir_exclusion_failure_and_residual_leak](../../../crates/rover-git/src/hardening_tests.rs#L569)
- [hidden_checkpoints_never_pollute_git_log_exclude_shared_dirs_and_preserve_symlinks_on_rollback](../../../crates/rover-git/src/hardening_tests.rs#L91)

<a id="p0-06"></a>

## P0-06　恢复文件的实际行为与确认框不符

**本地验证**　预览绑定版本。备份失败、内容变化均拒绝，回滚保留暂存区及无关文件，恢复到副本有独立入口。

- 验收要求　分开构造过期预览、失败备份、不同暂存内容和无关未跟踪文件。前三者按预检安全停止或保留原索引，最后一项始终保留。副本模式只开新副本。

- [p0_06_checkpoint_preview_and_rollback_rpc_enforces_revision_preserves_index_and_forks](../../../apps/proverd/src/rpc_tests.rs#L2775)
- [p0_06_rollback_preview_backup_failure_preserves_real_index_untracked_and_shared_dirs](../../../crates/rover-git/src/hardening_tests.rs#L668)
- [03-agent-stream-approval-checkpoint.spec.ts](../../../e2e/fullstack/03-agent-stream-approval-checkpoint.spec.ts)

<a id="p0-07"></a>

## P0-07　升级后私有数据可能看似丢失

**本地验证**　临时服务覆盖替换、显式迁移、重启、回退和旧版绑定。身份不明时停在恢复流程。业务服务用本地契约替身。

- 验收要求　临时插件项目先写标识值，替换二进制并显式重定位、重启再回退。仍读同一数据或进入明确恢复页，不能静默生成空项目。

- [p0_07_binary_upgrade_relocation_and_rollback_preserve_stable_plugin_data](../../../crates/rover-platform/src/service.rs#L1451)
- [p0_07_legacy_migration_dataset_isolation_dual_app_and_newer_binding_guard](../../../crates/rover-platform/src/service.rs#L1736)
- [smoke-bi.mjs](../../../scripts/smoke-bi.mjs)

<a id="p0-08"></a>

## P0-08　界面授权与执行校验分离

**本地验证**　已通过真实本机 MCP 进程配合测试 BI 服务校验。记住 bi.selected 不授权 bi.patch，分别经 UI、MCP、委派及工作流尝试，拒绝后 patch 调用为 0，另测版本、扩参、撤权和数据放行。

- 验收要求　授权工具 A 后经 UI、MCP、委派、自动化请求同服务 B。B 的调用计数为 0，扩参、换版本或撤权后旧票据均失效。

- [t05_no_ambient_browser_context_tool_registry_enforcement_policy_ceiling_and_host_verified_refs](../../../apps/proverd/src/rpc_tests.rs#L3619)
- [registry_schema_validation_and_bi_harness_isolation](../../../crates/rover-platform/src/service.rs#L1135)
- [39-agent-permissions.spec.ts](../../../e2e/fullstack/39-agent-permissions.spec.ts)
- [board.spec.ts](../../../e2e/bi/board.spec.ts)
- [weekly.spec.ts](../../../e2e/bi/weekly.spec.ts)

<a id="p0-09"></a>

## P0-09　工作流审批缺少明确同意时可能继续执行

**本地验证**　缺值、空值、字符串和数字不能推进审批。提交前等待 Git 时降级控制权，主机拒绝迟到的决定并保留待办。显式无效的步骤、尝试次数、答复或决定编号不会消费待办。

- 验收要求　提交缺字段、null、字符串、数字四种决定。各返回 InvalidParams，等待项不动、下游步骤调用为 0。明确 false 必须进入拒绝分支。

- [p0_09_and_p1_38_workflow_signal_strict_bool_and_agent_step_waits_for_completion](../../../apps/proverd/src/rpc_tests.rs#L3216)
- [19-workflows.spec.ts](../../../e2e/fullstack/19-workflows.spec.ts)
- [100-workflow-inbox.spec.ts](../../../e2e/fullstack/100-workflow-inbox.spec.ts)
- [ecosystem_rpc.rs](../../../apps/proverd/src/ecosystem_rpc.rs)

<a id="p0-10"></a>

## P0-10　迟到的审批可能落到下一项

**本地验证**　两端决议竞争只有一个生效，已过期或上个节点的决定不落到新节点，重试读取原回执。

- 验收要求　连续审批 R1/R2，电脑和手机抢答 R1 并重放旧回执及过期决定。只落一条有效决定，R2 保持等待。

- [p0_11_signal_cas_single_winner_idempotent_replay_and_expired_rejection](../../../crates/rover-orchestrator/src/workflows.rs#L896)
- [19-workflows.spec.ts](../../../e2e/fullstack/19-workflows.spec.ts)

<a id="p0-11"></a>

## P0-11　等待期间修改工作流会改变后续动作

**本地验证**　等待期间更改或删除定义后仍按冻结版本继续。运行使用单独保存的图和授权，过期的工具版本不得自动替换。

- 验收要求　流程 v1 等待时发布重排后的 v2，再重启并回答。只运行 v1 余下节点。v1 插件不再可用时暂停，绝不切到 v2。

- [p0_10_resumed_run_executes_frozen_v1_snapshot_even_after_v2_mutation_or_delete](../../../crates/rover-orchestrator/src/workflows.rs#L814)
- [19-workflows.spec.ts](../../../e2e/fullstack/19-workflows.spec.ts)
- [30-graph.spec.ts](../../../e2e/fullstack/30-graph.spec.ts)
- [weekly.spec.ts](../../../e2e/bi/weekly.spec.ts)

<a id="p0-12"></a>

## P0-12　活动网页可能跨任务带入模型

**本地验证**　未引用页面不会随普通消息进入模型上下文，切换会话后前一视图的读取权限不沿用。显式引用限制在所选范围。

- 验收要求　A 浏览器打开带唯一标记的网页，B 发无引用消息。模拟模型收到的正文、URL、标题均不含标记。只给 A 明确引用后按范围可见。

- [t05_no_ambient_browser_context_tool_registry_enforcement_policy_ceiling_and_host_verified_refs](../../../apps/proverd/src/rpc_tests.rs#L3619)
- [06-workbench-composer-and-browser-use.spec.ts](../../../e2e/fullstack/06-workbench-composer-and-browser-use.spec.ts)
- [23-browser-session.spec.ts](../../../e2e/fullstack/23-browser-session.spec.ts)

<a id="p0-13"></a>

## P0-13　无法确认工作区空闲时仍可能放行

**本地验证**　缺失映射、阻塞轮次和嵌套路径均阻止破坏性修改。检查与变更共用检出目录租约，终端退出后才释放。

- 验收要求　有活动任务时分别让目标、目录列表、会话列表与路径映射不可用。每次均在变更前拒绝，工作区字节和索引不变。任务同时启动也只能有一个获准写入者。

- [p0_13_checkout_guard_fails_closed_on_missing_target_blocked_thread_and_unmapped_paths](../../../apps/proverd/src/rpc_tests.rs#L1902)
- [destructive_git_and_worktree_rpcs_block_while_thread_holds_checkout](../../../apps/proverd/src/rpc_tests.rs#L282)
- [checkout_guard_catches_nested_subdirs_and_symlinks_across_sibling_worktrees](../../../crates/rover-git/src/hardening_tests.rs#L402)
- [54-terminal-lifetime.spec.ts](../../../e2e/fullstack/54-terminal-lifetime.spec.ts)
- [55-cleanup.spec.ts](../../../e2e/fullstack/55-cleanup.spec.ts)

<a id="p1-01"></a>

## P1-01　点击特定请求可能看到另一条

**本地验证**　侧栏和通知携带请求标识，处理其他请求不会改变选中项。迟到的通知不能重开已解决的请求。

- 验收要求　同会话两问两批，从通知进第二项。第一项被别端处理后仍指向原 ID，目标已处理则只展示回执。

- [75-sidebar-inbox.spec.ts](../../../e2e/fullstack/75-sidebar-inbox.spec.ts)
- [27-notices.spec.ts](../../../e2e/fullstack/27-notices.spec.ts)

<a id="p1-02"></a>

## P1-02　未提交的答复可能丢失

**本地验证**　同一会话内多个问题各自保留答案、选项和选区，主输入草稿独立。跨断点切换不会替换编辑器。

- 验收要求　给 Q1 勾选并填写自由文本，插入审批，改答 Q2，再切回 Q1。答案、选区和主输入草稿互不污染。

- [75-sidebar-inbox.spec.ts](../../../e2e/fullstack/75-sidebar-inbox.spec.ts)
- [16-interaction-lifecycle.spec.ts](../../../e2e/fullstack/16-interaction-lifecycle.spec.ts)
- [10-scroll-needsyou-sidebar.spec.ts](../../../e2e/fullstack/10-scroll-needsyou-sidebar.spec.ts)

<a id="p1-03"></a>

## P1-03　Grill‑Me 的跳过和答复缺少闭环

**本地验证**　分别覆盖原生等待者与文本访谈。回答、跳过、停止后会话均可继续，已结束的请求不追加轮次。

- 验收要求　对结构化提问和从文本生成的提问分别回答、跳过、停止。每条只唤醒原等待者一次，文本模式只产生一次显式续轮，停止后不续轮。

- [16-interaction-lifecycle.spec.ts](../../../e2e/fullstack/16-interaction-lifecycle.spec.ts)
- [35-lifecycle.spec.ts](../../../e2e/fullstack/35-lifecycle.spec.ts)
- [40-native-lineage.spec.ts](../../../e2e/fullstack/40-native-lineage.spec.ts)

<a id="p1-04"></a>

## P1-04　需要回答时，主输入区会消失

**本地验证**　空输入在待答时收窄。文字、附件和输入法组合保持编辑高度，补充要求独立排队。

- 验收要求　有待办时空输入变一行。正在输入、组合输入或有附件则保留，补充指令只排队，不解除提问。

- [16-interaction-lifecycle.spec.ts](../../../e2e/fullstack/16-interaction-lifecycle.spec.ts)
- [10-scroll-needsyou-sidebar.spec.ts](../../../e2e/fullstack/10-scroll-needsyou-sidebar.spec.ts)
- [42-agent-forwarding.spec.ts](../../../e2e/fullstack/42-agent-forwarding.spec.ts)
- [75-sidebar-inbox.spec.ts](../../../e2e/fullstack/75-sidebar-inbox.spec.ts)

<a id="p1-05"></a>

## P1-05　切换主机后可能看到旧主机的告警

**本地验证**　两台独立主机 A 报告 71%，B 报告 34%。延迟 A 回包、停止 B 再切回，B 显示自己的同步时间和缓存，不能清理冷却。移除或更改证书后清除缓存。

- 验收要求　A 的限流请求慢返回，切到离线 B。旧回包不展示，B 只显示自身缓存的状态和时效。

- [82-host-continuity.spec.ts](../../../e2e/fullstack/82-host-continuity.spec.ts)
- [16-interaction-lifecycle.spec.ts](../../../e2e/fullstack/16-interaction-lifecycle.spec.ts)
- [27-notices.spec.ts](../../../e2e/fullstack/27-notices.spec.ts)
- [47-usage-ledger.spec.ts](../../../e2e/fullstack/47-usage-ledger.spec.ts)
- [hostStatus.logic.ts](../../../apps/web/src/store/hostStatus.logic.ts)

<a id="p1-06"></a>

## P1-06　系统通知可能带出命令、文件路径或问题原文

**本地验证**　系统通知采用通用文案与不透明定位信息。延时通知不会泄露正文或跳回已解决的待办。

- 验收要求　截取两条通知通道的入参。命令、路径、正文、看板值和项目名均不存在，点击只通过不透明 ID 定位。

- [27-notices.spec.ts](../../../e2e/fullstack/27-notices.spec.ts)
- [smoke-desktop.py](../../../scripts/smoke-desktop.py)

<a id="p1-07"></a>

## P1-07　手机待办横幅里的语音任务可能发给另一个会话

**本地验证**　语音结果只进入指定会话草稿，离开时停止录入并丢弃失效结果。移动待办不直接发送语音。

- 验收要求　A 活动时出现 B 提问。横幅无快捷发语音操作，转写只进入确认过的草稿，两个会话的投递数仍为 0。

- [26-dictation.spec.ts](../../../e2e/fullstack/26-dictation.spec.ts)
- [71-mobile-drawer.spec.ts](../../../e2e/fullstack/71-mobile-drawer.spec.ts)

<a id="p1-08"></a>

## P1-08　同一轮中后执行的操作可能提前显示

**本地验证**　历史和流式消息按原事件顺序混排工具、解释、决议与结果，不会把后面的命令提到前面。

- 验收要求　按读取、解释、审批、命令的顺序重放并补迟到结果，四段顺序和各自折叠状态不变。

- [56-activity-order.spec.ts](../../../e2e/fullstack/56-activity-order.spec.ts)
- [57-codex-activity.spec.ts](../../../e2e/fullstack/57-codex-activity.spec.ts)

<a id="p1-09"></a>

## P1-09　跨轮次复用调用标识会匹配到后来的结果

**本地验证**　工具结果按会话、轮次、适配器和调用标识归并。跨来源复用标识及推送重放不串行。

- 验收要求　两个轮次和两个适配器复用 callId。各自只回填本轮本来源结果，重复事件不增行。

- [56-activity-order.spec.ts](../../../e2e/fullstack/56-activity-order.spec.ts)
- [40-native-lineage.spec.ts](../../../e2e/fullstack/40-native-lineage.spec.ts)

<a id="p1-10"></a>

## P1-10　自动化选定的工作树和助手不会完整保留

**本地验证**　调度保存选定的助手、模型、工作树和目录身份，不可用时停止派发。

- 验收要求　选非默认助手和工作树，保存后重启列举，回读字段与真实派发一致。缺失助手不降级。

- [t03_automation_target_binding_roundtrip_tree_isolation_and_missed_schedule_catchup](../../../apps/proverd/src/rpc_tests.rs#L3400)
- [61-triggers.spec.ts](../../../e2e/fullstack/61-triggers.spec.ts)
- [78-checkout-bindings.spec.ts](../../../e2e/fullstack/78-checkout-bindings.spec.ts)

<a id="p1-11"></a>

## P1-11　休眠后可能连续补跑，失败也被记录为已派发

**本地验证**　错过周期可跳过或只补最近一次。失败不当作成功，手动运行有独立回执且不推进下一次触发。

- 验收要求　虚拟时钟跨过三周期，分别测跳过与补最近一次。派发失败显示失败，手动补跑有独立回执。

- [t03_local_events_advance_before_dispatch_and_utc_catchup_is_durable](../../../apps/proverd/src/rpc_tests.rs#L4271)
- [31-schedules.spec.ts](../../../e2e/fullstack/31-schedules.spec.ts)
- [69-schedule-receipts.spec.ts](../../../e2e/fullstack/69-schedule-receipts.spec.ts)

<a id="p1-12"></a>

## P1-12　现有评分可能漏掉整个修复

**本地验证**　同场三个候选仅改动一个文件，分别处于暂存、提交、未跟踪状态。共同基线统计均为新增一行，未验证前得分为空。

- 验收要求　建立已暂存、已提交、未跟踪三个候选。以共同基线计算的差异和统计都可见，已提交候选不被误判为空。

- [two_branches_keep_user_index_and_common_dirty_baseline](../../../crates/rover-git/src/delivery/delivery_tests.rs#L51)
- [29-delivery.spec.ts](../../../e2e/fullstack/29-delivery.spec.ts)

<a id="p1-13"></a>

## P1-13　最高分未必代表有效结果

**本地验证**　评分绑定检出目录、分支、索引、文件版本、配置和报告。主机可预览并单次确认向指定端点提交完整候选改动。缺项、并列、证据变化不产生新推荐，过时结果只作历史保留。两个审查页同时刷新和判分不再漏掉候选，保留写锁验证。

- 验收要求　旧报告通过、新增量未通过或截断。推荐应为空或明确证据不足，绝不自动应用高分项。

- [29-delivery.spec.ts](../../../e2e/fullstack/29-delivery.spec.ts)
- [53-verification.spec.ts](../../../e2e/fullstack/53-verification.spec.ts)
- [judgment_is_all_or_none_across_invalid_scores_and_ties](../../../crates/rover-orchestrator/src/racing/judge.rs#L432)
- [evidence.rs](../../../crates/rover-git/src/delivery/evidence.rs)
- [hardening_tests.rs](../../../crates/rover-git/src/hardening_tests.rs)
- [judge.rs](../../../crates/rover-orchestrator/src/racing/judge.rs)

<a id="p1-14"></a>

## P1-14　未评分状态可能使对比页报错

**本地验证**　已用真实空分值载入对比页。空值或缺字段显示未评分，当前版本的 0 分保留。旧报告不显示推荐。

- 验收要求　用真实 Rust 序列化形状的 null 分数、缺省值和 0 分分别渲染。缺省显示未评分，0 独立保留。

- [29-delivery.spec.ts](../../../e2e/fullstack/29-delivery.spec.ts)
- [delivery.logic.test.ts](../../../apps/web/src/components/inspector/delivery.logic.test.ts)

<a id="p1-15"></a>

## P1-15　合并前检查容易被当作测试通过

**本地验证**　区分预检不可用、冲突和可合并。合并预检不显示成通过测试。

- 验收要求　冲突探测不可用和真实无冲突产生不同状态。两者都不能被显示成测试已通过。

- [ambiguous_merge_tree_output_never_counts_as_clean](../../../crates/rover-orchestrator/src/swarm/review.rs#L342)
- [12-security-skills-delegation-swarm.spec.ts](../../../e2e/fullstack/12-security-skills-delegation-swarm.spec.ts)
- [29-delivery.spec.ts](../../../e2e/fullstack/29-delivery.spec.ts)

<a id="p1-16"></a>

## P1-16　委派权限上限需要贯穿运行期

**本地验证**　父级变更权限与子级启动互斥。已启动、等待审批和多层委派执行期间拒绝变更，结束后按当前上限审批。只读咨询重启后再次尝试写入也不改文件，不发放额外授权。

- 验收要求　只读父级委派后变更子策略、重启、重试写入。每个入口均受当前有效上限约束，工具调用次数为 0。

- [93-delegation-limits.spec.ts](../../../e2e/fullstack/93-delegation-limits.spec.ts)
- [t05_no_ambient_browser_context_tool_registry_enforcement_policy_ceiling_and_host_verified_refs](../../../apps/proverd/src/rpc_tests.rs#L3619)
- [p2_cross_framework_delegation_clamps_policy_isolates_worktree_and_enforces_depth_cap](../../../apps/proverd/src/rpc_tests.rs#L1194)
- [p3_cross_framework_swarm_board_tasks_dry_run_and_confirmed_merge](../../../apps/proverd/src/rpc_tests.rs#L1346)
- [clamp_child_policy_never_escalates_and_consult_forces_readonly](../../../crates/rover-agent/src/delegation.rs#L864)
- [39-agent-permissions.spec.ts](../../../e2e/fullstack/39-agent-permissions.spec.ts)
- [42-agent-forwarding.spec.ts](../../../e2e/fullstack/42-agent-forwarding.spec.ts)

<a id="p1-17"></a>

## P1-17　手动分叉可能被当作委派子 Agent 一并停止

**本地验证**　分别启动普通分叉、转正会话与真实委派。停止委派及变更来源权限不打断前两者。

- 验收要求　一个普通分叉、一个已转正会话和一个委派共用来源。取消委派只触达最后一个，另外两者继续。

- [93-delegation-limits.spec.ts](../../../e2e/fullstack/93-delegation-limits.spec.ts)
- [delegation_depth_and_descendant_collection_handle_chains_and_cycles](../../../crates/rover-agent/src/delegation.rs#L889)
- [48-sidechat.spec.ts](../../../e2e/fullstack/48-sidechat.spec.ts)
- [65-session-graph.spec.ts](../../../e2e/fullstack/65-session-graph.spec.ts)

<a id="p1-18"></a>

## P1-18　切换会话容易丢失审查目标

**本地验证**　批注绑定会话、差异侧、原文和文件版本。会话切换、重复提交和版本变化不会投错。

- 验收要求　同一工作树的 A、B 分别添加行内批注。切换后只能发给原会话原文件版本，版本变化时要求重审。

- [21-inline-review.spec.ts](../../../e2e/fullstack/21-inline-review.spec.ts)
- [67-diff-window.spec.ts](../../../e2e/fullstack/67-diff-window.spec.ts)

<a id="p1-19"></a>

## P1-19　编辑排队消息时切换会话，可能重复发送

**本地验证**　版本冲突保留本地编辑稿。原队列项撤回或切换会话不把修改当新消息发送。

- 验收要求　编辑队列项 Q 后切换会话再回到原处。提交只更新 Q 的指定版本，已撤回时保留为草稿且不新发。

- [36-queue-authorization.spec.ts](../../../e2e/fullstack/36-queue-authorization.spec.ts)
- [73-submission-recovery.spec.ts](../../../e2e/fullstack/73-submission-recovery.spec.ts)
- [78-checkout-bindings.spec.ts](../../../e2e/fullstack/78-checkout-bindings.spec.ts)

<a id="p1-20"></a>

## P1-20　原会话归档后，返回可能落到同一工作树下的其他会话

**本地验证**　两类恢复路径均直达原会话的归档或回收站条目，显示本机草稿，恢复后回到准确会话。相邻会话和待办会话草稿保持独立。

- 验收要求　处理另一会话待办期间，原会话被归档。返回显示归档入口和原稿，不能把草稿交给同目录邻居。

- [82-host-continuity.spec.ts](../../../e2e/fullstack/82-host-continuity.spec.ts)
- [35-lifecycle.spec.ts](../../../e2e/fullstack/35-lifecycle.spec.ts)
- [75-sidebar-inbox.spec.ts](../../../e2e/fullstack/75-sidebar-inbox.spec.ts)
- [27-notices.spec.ts](../../../e2e/fullstack/27-notices.spec.ts)

<a id="p1-21"></a>

## P1-21　迟到的结果可能跑到下一轮

**本地验证**　迟到结果更新原轮次，重复事件不会增加子项总数。

- 验收要求　父会话开新轮后才收到旧委派结果。只更新原批次卡片，重复开始和重试不会增加人数。

- [16-interaction-lifecycle.spec.ts](../../../e2e/fullstack/16-interaction-lifecycle.spec.ts)
- [40-native-lineage.spec.ts](../../../e2e/fullstack/40-native-lineage.spec.ts)
- [42-agent-forwarding.spec.ts](../../../e2e/fullstack/42-agent-forwarding.spec.ts)

<a id="p1-22"></a>

## P1-22　异步委派可能缺少可回看的最终结果

**本地验证**　离线期间重试结束后重启主机，原轮次只显示一个委派入口，能打开只读结果。原生助手按能提供的证据展示。

- 验收要求　异步子项完成时客户端离线，重连后能找到终态、来源轮次和结果引用，不依赖活动连接。

- [94-delegation-replay.spec.ts](../../../e2e/fullstack/94-delegation-replay.spec.ts)
- [16-interaction-lifecycle.spec.ts](../../../e2e/fullstack/16-interaction-lifecycle.spec.ts)
- [38-snapshot-races.spec.ts](../../../e2e/fullstack/38-snapshot-races.spec.ts)
- [40-native-lineage.spec.ts](../../../e2e/fullstack/40-native-lineage.spec.ts)

<a id="p1-23"></a>

## P1-23　长会话可能把旧答复误作本轮委派成果

**本地验证**　旧轮失败并追加 205 条历史事件后重试，汇报只含新轮结果。重启后按子会话与轮次打开记录。

- 验收要求　201 条事件后才产生本轮结果，上一轮有错误。汇报只含本轮最终结果并可跳回证据。

- [94-delegation-replay.spec.ts](../../../e2e/fullstack/94-delegation-replay.spec.ts)
- [late_conversation_switches_forks_receipts_and_completion_are_not_first_page_queries](../../../crates/rover-store/src/hardening_tests.rs#L12)
- [38-snapshot-races.spec.ts](../../../e2e/fullstack/38-snapshot-races.spec.ts)
- [40-native-lineage.spec.ts](../../../e2e/fullstack/40-native-lineage.spec.ts)

<a id="p1-24"></a>

## P1-24　部分输出可能被当作完整答复

**本地验证**　半截流、子线程结束及非额度错误不代表父轮成功。取消后清理辅助进程。

- 验收要求　本地假适配器交错发送子线程结束、父输出、非额度错误和半截流。只有对应轮次的明确成功才结束为成功。

- [37-steering.spec.ts](../../../e2e/fullstack/37-steering.spec.ts)
- [40-native-lineage.spec.ts](../../../e2e/fullstack/40-native-lineage.spec.ts)
- [51-stdio-agents.spec.ts](../../../e2e/fullstack/51-stdio-agents.spec.ts)

<a id="p1-25"></a>

## P1-25　等待结束不一定意味着所有子任务完成

**本地验证**　四个结果按顺序返回，完成、待审批、等待超时和不可用各一项。错误和无完成证据都不计成功，超时后后台继续执行。

- 验收要求　批量等待返回完成、等审批、超时和查询失败。分母仍为 4，完成数为 1，未知状态不映射成功。

- [81-delegation-recovery.spec.ts](../../../e2e/fullstack/81-delegation-recovery.spec.ts)
- [42-agent-forwarding.spec.ts](../../../e2e/fullstack/42-agent-forwarding.spec.ts)
- [delegation_batch_requires_evidence_and_preserves_failed_slots](../../../apps/proverd/src/rpc_tests.rs#L1159)

<a id="p1-26"></a>

## P1-26　延迟打开子会话可能覆盖后来选择

**本地验证**　按 A、B、迟到 A、关闭 A、再次迟到 A 验收只读子页。未改变中央会话或草稿，引用展示文件名。

- 验收要求　点子项 A、B，先返回 B 再返回 A，关闭后再次收到详情。只读页不抢焦点、不重开，中央会话不变。

- [81-delegation-recovery.spec.ts](../../../e2e/fullstack/81-delegation-recovery.spec.ts)
- [16-interaction-lifecycle.spec.ts](../../../e2e/fullstack/16-interaction-lifecycle.spec.ts)
- [40-native-lineage.spec.ts](../../../e2e/fullstack/40-native-lineage.spec.ts)
- [65-session-graph.spec.ts](../../../e2e/fullstack/65-session-graph.spec.ts)

<a id="p1-27"></a>

## P1-27　新宿主可能报告导入成功却只有空会话

**本地验证**　不支持的历史导入在创建会话前拒绝。宿主接口测试校验事件数量和顺序，不迁移旧 BI 数据。

- 验收要求　只测 PrismRover 通用宿主。提交不支持的历史导入必须显式拒绝且无空会话。保留的通用导入须核对事件数和顺序。禁止开发旧 BI 导入。

- [P1-27: rejects unsupported conversation history import with zero thread.create RPC calls](../../../apps/web/src/platform/runtime.test.ts#L300)
- [P1-27: rejects empty conversation history with zero RPC calls](../../../apps/web/src/platform/runtime.test.ts#L327)
- [P1-27: verifies imported event count and order on hosts advertising structured history import](../../../apps/web/src/platform/runtime.test.ts#L338)
- [P1-27: fails closed when host-side import persists empty, truncated, or reordered events](../../../apps/web/src/platform/runtime.test.ts#L379)

<a id="p1-28"></a>

## P1-28　显式引用目前依赖插件主动遵守约定

**本地验证**　只调用显式选择的来源。工作区、接收者、附件内容与顺序由主机再次核验，不能追加未选字段、跨窗口对象或替换快照。

- 验收要求　注册两个提供者，只选一个引用。另一个的回调次数为 0，选中者越界返回的内容不进入模型。

- [P1-28: ExtensionHost.capture invokes ONLY explicitly referenced context providers](../../../apps/web/src/platform/runtime.test.ts#L428)
- [P1-28: rejects added fields, reordered selections, changed recipients and mutations by a selected context provider](../../../apps/web/src/platform/runtime.test.ts#L483)
- [17-composer-references.spec.ts](../../../e2e/fullstack/17-composer-references.spec.ts)
- [28-plugins.spec.ts](../../../e2e/fullstack/28-plugins.spec.ts)
- [extension_snapshot_matches_only_the_ordered_explicit_references](../../../apps/proverd/src/rpc/references.rs#L92)
- [context.logic.ts](../../../packages/extension-host/context.logic.ts)

<a id="p1-29"></a>

## P1-29　切换标签可能丢失尚未应用的表单改动

**本地验证**　看板和 SQL 草稿分窗口、版本保留。切换会话、原件变化和保存期间再编辑均不能覆盖较新的输入。

- 验收要求　更改看板标题但不保存，切 SQL、切会话再返回，原修改和基线均在。关闭无修改页面能回收实例。

- [board.spec.ts](../../../e2e/bi/board.spec.ts)
- [74-window-drafts.spec.ts](../../../e2e/fullstack/74-window-drafts.spec.ts)

<a id="p1-30"></a>

## P1-30　从历史回复打开的看板可能已经换了版本

**本地验证**　旧消息只能按原版本读取。缺失或过期不显示新版内容，明确打开当前版本时刷新已打开的看板，冲突草稿等待选择且不写源文件。

- 验收要求　历史卡片指向 v5，当前 v7。先打开 v5 只读，找不到只提示版本不可用，显式跳转才能看最新版。

- [two_boards_require_an_explicit_frozen_target](../../../crates/rover-agent/src/manager/extensions.rs#L1173)
- [board.spec.ts](../../../e2e/bi/board.spec.ts)

<a id="p1-31"></a>

## P1-31　取消后较晚完成的步骤仍可能继续推进

**本地验证**　中断执行中 Agent、拒绝迟到结果和不完整执行日志。取消后重启不会执行后续验证或重发未知的外部动作。

- 验收要求　暂停在步骤回调之前，取消、重启再释放回调。终态不回退，无下游执行，外部动作返回未知时待核实。

- [19-workflows.spec.ts](../../../e2e/fullstack/19-workflows.spec.ts)
- [95-workflow-artifacts.spec.ts](../../../e2e/fullstack/95-workflow-artifacts.spec.ts)
- [stale_or_partial_workflow_journals_do_not_repeat_side_effects](../../../crates/rover-orchestrator/src/workflows.rs#L1052)

<a id="p1-32"></a>

## P1-32　引用预览与实际投递缺少来源复核

**本地验证**　按来源、接收者和所选消息范围重建内容，拒绝客户端改写及来源失效。跨主机只传明确选定快照。

- 验收要求　选择两条事件后变更来源归属、版本或只改客户端文字。过期请求阻塞，主机重建准确快照，不接受伪造片段。

- [t05_no_ambient_browser_context_tool_registry_enforcement_policy_ceiling_and_host_verified_refs](../../../apps/proverd/src/rpc_tests.rs#L3619)
- [17-composer-references.spec.ts](../../../e2e/fullstack/17-composer-references.spec.ts)
- [72-host-references.spec.ts](../../../e2e/fullstack/72-host-references.spec.ts)

<a id="p1-33"></a>

## P1-33　并行尝试启动失败，输入可能被清空

**本地验证**　逐候选校验实例、账号、模型、思考强度和接收者，拒绝已删除实例及未知驱动。未选够两个不可发送，刷新及发起失败保留正文、引用与选项。远程发起人权限在每一路提交时重验。

- 验收要求　对照 Rust 和 TS 的候选字段做往返，注入启动错误。无成功回执时原文、引用、附件和候选配置都保留。

- [t04_queue_atomic_claim_cas_drift_block_archive_guard_and_racing_candidates_alias](../../../apps/proverd/src/rpc_tests.rs#L3832)
- [delayed_parallel_launch_rechecks_the_initiator_in_the_prompt_transaction](../../../crates/rover-store/src/queue.rs#L418)
- [29-delivery.spec.ts](../../../e2e/fullstack/29-delivery.spec.ts)
- [80-parallel-composer.spec.ts](../../../e2e/fullstack/80-parallel-composer.spec.ts)

<a id="p1-34"></a>

## P1-34　已撤回的消息仍可能发出，修改后也可能发出旧内容

**本地验证**　领取核对消息版本，撤回和改写后旧版本不能再投递。失败使用原标识及回执恢复。

- 验收要求　在队首读取和领取之间分别撤回、更新。已撤回投递 0 次，更新后只投新版，已领取不能谎报撤回。

- [t04_queue_atomic_claim_cas_drift_block_archive_guard_and_racing_candidates_alias](../../../apps/proverd/src/rpc_tests.rs#L3832)
- [transactional_queue_claim_recovers_after_failed_bubble_without_sticking_or_resending](../../../crates/rover-store/src/queue.rs#L382)
- [36-queue-authorization.spec.ts](../../../e2e/fullstack/36-queue-authorization.spec.ts)

<a id="p1-35"></a>

## P1-35　投递失败可导致消息消失

**本地验证**　未受理可找回输入。受理状态不明仅核对原请求，不重新调用外部服务。

- 验收要求　模拟解析失败、启动前失败、受理后断线。失败项可恢复，受理不确定只查原回执，外部动作不重发。

- [transactional_queue_claim_recovers_after_failed_bubble_without_sticking_or_resending](../../../crates/rover-store/src/queue.rs#L382)
- [36-queue-authorization.spec.ts](../../../e2e/fullstack/36-queue-authorization.spec.ts)
- [73-submission-recovery.spec.ts](../../../e2e/fullstack/73-submission-recovery.spec.ts)

<a id="p1-36"></a>

## P1-36　委派追问缺少按目标排队的保障

**本地验证**　在发起会话定向排队。A 等审批时 B 已收到自己的两份文件，A 解锁后依原位置接收。核验接收者、思考强度、附件顺序和权限，不传原会话的授权或服务选区。

- 验收要求　给两个子项分别排队，A 等待审批，B 正常。B 可收到自己的附件，A 解锁后才发，无能力时不改投。

- [42-agent-forwarding.spec.ts](../../../e2e/fullstack/42-agent-forwarding.spec.ts)
- [relay.rs](../../../crates/rover-agent/src/manager/relay.rs)

<a id="p1-37"></a>

## P1-37　有排队消息的会话仍可能被归档或移入回收站

**本地验证**　排队、阻塞或损坏的队列会阻止归档和回收，当前轮与未回答请求保持可用。

- 验收要求　有未发、阻塞或待核实队列时单项及批量归档、回收都拒绝。审批、运行和问题状态不受影响。

- [t04_queue_atomic_claim_cas_drift_block_archive_guard_and_racing_candidates_alias](../../../apps/proverd/src/rpc_tests.rs#L3832)
- [corrupt_snapshot_or_event_must_not_reset_the_queue_or_permit_removal](../../../crates/rover-store/src/hardening_tests.rs#L371)
- [35-lifecycle.spec.ts](../../../e2e/fullstack/35-lifecycle.spec.ts)
- [36-queue-authorization.spec.ts](../../../e2e/fullstack/36-queue-authorization.spec.ts)

<a id="p1-38"></a>

## P1-38　工作流可能提前进入验证

**本地验证**　绑定实际完成轮次和答复事件，按需核对原文。验证前后检查分支、索引和文件内容。工作树不完整或会话推进则停止，不能把受理当作完成。

- 验收要求　Agent 仅返回已接收，验证器次数应为 0。只有该轮最终成功且产物版本匹配后执行一次验证。

- [p0_09_and_p1_38_workflow_signal_strict_bool_and_agent_step_waits_for_completion](../../../apps/proverd/src/rpc_tests.rs#L3216)
- [19-workflows.spec.ts](../../../e2e/fullstack/19-workflows.spec.ts)
- [30-graph.spec.ts](../../../e2e/fullstack/30-graph.spec.ts)
- [95-workflow-artifacts.spec.ts](../../../e2e/fullstack/95-workflow-artifacts.spec.ts)
- [workflowReply.logic.test.ts](../../../apps/web/src/components/automation/workflowReply.logic.test.ts)

<a id="p1-39"></a>

## P1-39　引导与中断缺少可靠回执

**本地验证**　引导不可用时回落排队。超 120 毫秒继续等待，超时、接收者改变或 CLI 无法遵守只读要求时不启动替换轮次。丢失回执先查询。

- 验收要求　引导缺能力变排队。取消超过 120 毫秒、失败或无回执时不得发第二轮。仅确认原轮结束后再投递。

- [steering_commits_one_message_with_the_queue_and_cannot_release_a_newer_claim](../../../crates/rover-store/src/queue.rs#L316)
- [interrupt_needs_teardown_confirmation_and_rechecks_the_receiver](../../../crates/rover-agent/src/manager/queued/interrupt_tests.rs#L90)
- [interrupt_timeout_never_accepts_a_replacement_even_after_late_teardown](../../../crates/rover-agent/src/manager/queued/interrupt_tests.rs#L96)
- [36-queue-authorization.spec.ts](../../../e2e/fullstack/36-queue-authorization.spec.ts)
- [37-steering.spec.ts](../../../e2e/fullstack/37-steering.spec.ts)
- [73-submission-recovery.spec.ts](../../../e2e/fullstack/73-submission-recovery.spec.ts)
- [96-dispatch-scope.spec.ts](../../../e2e/fullstack/96-dispatch-scope.spec.ts)

<a id="p1-40"></a>

## P1-40　长会话可能丢掉最近上下文

**本地验证**　摘要独立于页面，按预算保留完整轮次。超限先拦截并提示，可重新编辑原文。连续压缩与重启保留最近结论。旧模型迟到结果失效，未配置的后台任务只用本地规则。图片额度由供应商核算，主机上限为文本估算。

- 验收要求　构造超过 200 事件且靠后有压缩摘要的历史。请求含最新合法摘要及最近完整轮次，超预算有明确提示。

- [83-api-context.spec.ts](../../../e2e/fullstack/83-api-context.spec.ts)
- [85-handoff.spec.ts](../../../e2e/fullstack/85-handoff.spec.ts)
- [38-snapshot-races.spec.ts](../../../e2e/fullstack/38-snapshot-races.spec.ts)
- [13-ux-redesign-utility-model-and-usage.spec.ts](../../../e2e/fullstack/13-ux-redesign-utility-model-and-usage.spec.ts)
- [compaction_is_atomic_and_rejects_an_older_result_for_the_same_turn](../../../crates/rover-store/src/queries/chat_history.rs#L231)
- [chat_window_preserves_summary_and_excludes_noise_future_and_incomplete_pages](../../../crates/rover-store/src/queries/chat_history.rs#L309)
- [utility_prompts_are_piped_not_process_arguments](../../../crates/rover-agent/src/providers.rs#L4396)
- [usage_analytics_entries_and_summarize_title_enforce_three_way_access_and_utility_config](../../../apps/proverd/src/rpc_tests.rs#L1616)

<a id="p1-41"></a>

## P1-41　发送动作可能选错

**本地验证**　输入法、回车、组合键、排队与引导按焦点和运行状态分派，访谈选择不直接投递。

- 验收要求　覆盖新建、空闲、运行中、IME、Enter 与修饰键的真值表。每个有效按键只命中对应动作。

- [43-workbench-shortcuts.spec.ts](../../../e2e/fullstack/43-workbench-shortcuts.spec.ts)
- [37-steering.spec.ts](../../../e2e/fullstack/37-steering.spec.ts)
- [16-interaction-lifecycle.spec.ts](../../../e2e/fullstack/16-interaction-lifecycle.spec.ts)

<a id="p1-42"></a>

## P1-42　全局唤窗与置顶冲突

**本地验证**　可选全局唤窗。实测 X11 冲突、隐藏与恢复、停用释放及快捷键投递。私有 D-Bus 覆盖 Wayland 门户拒绝、改键与撤销。真实 KWin 另验窗口与托盘。

- 验收要求　未配置全局呼出时无系统热键抢占，配置成冲突键拒绝并定位冲突，旧自定义设置可恢复。

- [43-workbench-shortcuts.spec.ts](../../../e2e/fullstack/43-workbench-shortcuts.spec.ts)
- [45-binding-editor.spec.ts](../../../e2e/fullstack/45-binding-editor.spec.ts)
- [native_shell.py](../../../e2e/desktop/native_shell.py)
- [portal.rs](../../../apps/native/src-tauri/src/window_shortcut/portal.rs)

<a id="p1-43"></a>

## P1-43　同一个键可能到达多个操作

**本地验证**　浏览器、工作台和终端各自处理快捷键。修改、停用和恢复配置后动作只触发一次。

- 验收要求　Mod+Alt+B、Mod+Shift+J、终端内 Mod+D 各只执行一次，缺少能力不吞键。

- [43-workbench-shortcuts.spec.ts](../../../e2e/fullstack/43-workbench-shortcuts.spec.ts)
- [45-binding-editor.spec.ts](../../../e2e/fullstack/45-binding-editor.spec.ts)
- [46-terminal-keys.spec.ts](../../../e2e/fullstack/46-terminal-keys.spec.ts)

<a id="p1-44"></a>

## P1-44　批量处理可能把失败报告为成功

**本地验证**　成功、阻塞、主机回执不明逐项展示。未确认先核实，已受理项不再执行，失败项可单独重试，回执丢失后仅写一次。

- 验收要求　批量处理三项，成功一项、阻塞一项、离线一项。显示准确三类结果和未完成项重试，成功项不再执行。

- [82-host-continuity.spec.ts](../../../e2e/fullstack/82-host-continuity.spec.ts)
- [11-p1-p2-workbench-closure.spec.ts](../../../e2e/fullstack/11-p1-p2-workbench-closure.spec.ts)
- [sessionBatch.logic.ts](../../../apps/web/src/store/sessionBatch.logic.ts)

<a id="p1-45"></a>

## P1-45　切换主机可能改变批量操作的目标

**本地验证**　两台主机相同会话 ID，切换即撤销旧选择和后续分发。A 重新选择确认后才继续，B 操作数为零。确认期间改名触发版本冲突。

- 验收要求　主机 A 选择后切换同 ID 的 B 再提交。仅对已固定且再确认的 A 执行，B 操作数为 0。

- [82-host-continuity.spec.ts](../../../e2e/fullstack/82-host-continuity.spec.ts)
- [20-session-groups.spec.ts](../../../e2e/fullstack/20-session-groups.spec.ts)
- [sessionBatch.ts](../../../apps/web/src/store/sessionBatch.ts)

<a id="p1-46"></a>

## P1-46　排队时选定的接收方可能与实际投递不一致

**本地验证**　排队、修改、引导与中断先校验客户端提交的接收者及配对，主机绑定权限、工作树和分支后再投递。变更后暂停待确认。旧客户端可省略提交前的接收者，保留主机绑定校验。

- 验收要求　排队后改变 Agent、账户、模型或数据许可。保留原目标并要求确认，授权前新旧目标均未收到消息。

- [t04_queue_atomic_claim_cas_drift_block_archive_guard_and_racing_candidates_alias](../../../apps/proverd/src/rpc_tests.rs#L3832)
- [36-queue-authorization.spec.ts](../../../e2e/fullstack/36-queue-authorization.spec.ts)
- [78-checkout-bindings.spec.ts](../../../e2e/fullstack/78-checkout-bindings.spec.ts)
- [96-dispatch-scope.spec.ts](../../../e2e/fullstack/96-dispatch-scope.spec.ts)

<a id="p1-47"></a>

## P1-47　断线重试可能再次发起普通消息

**本地验证**　新建、追加和中断模拟持久化后丢失回包。重连只查原命令，恢复同一个会话或轮次。

- 验收要求　首次发送和普通追加各在持久化后丢回复。重连查询同一命令，各只生成一次会话或轮次，无重复计费动作。

- [t01_command_idempotency_original_turn_replay_conflict_and_subject_isolated_lookup](../../../apps/proverd/src/rpc_tests.rs#L3010)
- [73-submission-recovery.spec.ts](../../../e2e/fullstack/73-submission-recovery.spec.ts)
- [submission.rs](../../../apps/proverd/src/rpc/submission.rs)
- [121-command-identity.spec.ts](../../../e2e/fullstack/121-command-identity.spec.ts)

<a id="p1-48"></a>

## P1-48　手机发送中仍可点击撤回

**本地验证**　发送与撤回按同一请求编号竞争主机原子回执，绑定原配对及目标。仅能停止原轮次。旧版无接收者的记录只能核对、复制、移除本机副本。

- 验收要求　手机在等待受理时点击撤回。按主机原子结果标明已发送、撤回或待核实，不能仅从本地删除。

- [84-withdraw-race.spec.ts](../../../e2e/fullstack/84-withdraw-race.spec.ts)
- [t04_withdrawal_competes_with_admission_only_for_the_original_caller_and_session](../../../apps/proverd/src/rpc_tests.rs#L4337)
- [offlineQueue.ts](../../../apps/web/src/store/offlineQueue.ts)

<a id="p1-49"></a>

## P1-49　暂存的消息和附件可能恢复到另一台主机的会话

**本地验证**　按主机、会话和编辑窗口分开。正在编辑时不能接管。迟到回包或写盘失败保留本地原稿，接收方变化时必须确认，确认本身不会发送。

- 验收要求　在 A 暂存含本地附件的草稿，切到同名 B。列表不泄露且不能直接按 ID 取回。回 A 可恢复。

- [24-draft-stash.spec.ts](../../../e2e/fullstack/24-draft-stash.spec.ts)
- [25-continuity.spec.ts](../../../e2e/fullstack/25-continuity.spec.ts)
- [38-snapshot-races.spec.ts](../../../e2e/fullstack/38-snapshot-races.spec.ts)
- [74-window-drafts.spec.ts](../../../e2e/fullstack/74-window-drafts.spec.ts)
- [76-rover-workspace.spec.ts](../../../e2e/fullstack/76-rover-workspace.spec.ts)
- [89-storage-recovery.spec.ts](../../../e2e/fullstack/89-storage-recovery.spec.ts)
- [threadDrafts.test.ts](../../../apps/web/src/store/threadDrafts.test.ts)
- [draftTarget.logic.test.ts](../../../apps/web/src/store/draftTarget.logic.test.ts)

<a id="p1-50"></a>

## P1-50　暂存列表已满时，取回最早的草稿可能让它消失

**本地验证**　20 条满架时取回最早一条，原稿原子换入。恢复失败保留两份原文，快速重开能定位原暂存区。

- 验收要求　填满 20 条并在输入框保留另一份草稿，恢复最早一条。交换原子完成，失败时两份原文均保留。

- [24-draft-stash.spec.ts](../../../e2e/fullstack/24-draft-stash.spec.ts)
- [74-window-drafts.spec.ts](../../../e2e/fullstack/74-window-drafts.spec.ts)
- [89-storage-recovery.spec.ts](../../../e2e/fullstack/89-storage-recovery.spec.ts)
- [promptStash.test.ts](../../../apps/web/src/store/promptStash.test.ts)

<a id="p1-51"></a>

## P1-51　关闭终端标签会结束运行中的进程

**本地验证**　关闭标签只解绑观察者，可重新连接同一个进程。明确停止和自然退出分别测试，失败退出保留诊断。

- 验收要求　关闭标签后测试子进程仍有相同 PID，重连可读。显式终止后进程退出，空闲非固定标签自动关闭。

- [22-terminal-control.spec.ts](../../../e2e/fullstack/22-terminal-control.spec.ts)
- [46-terminal-keys.spec.ts](../../../e2e/fullstack/46-terminal-keys.spec.ts)
- [54-terminal-lifetime.spec.ts](../../../e2e/fullstack/54-terminal-lifetime.spec.ts)

<a id="p1-52"></a>

## P1-52　自动恢复终端可能改变远端显示

**本地验证**　观察模式不能输入或调整尺寸，主动接管后旧控制者的输入立即失效。手机虚拟键条使用同一控制权。

- 验收要求　电脑持有终端，手机恢复阅读。未接管前尺寸、输入和所有者不变，主动接管后旧持有者写入立即被拒。

- [22-terminal-control.spec.ts](../../../e2e/fullstack/22-terminal-control.spec.ts)
- [46-terminal-keys.spec.ts](../../../e2e/fullstack/46-terminal-keys.spec.ts)

<a id="p1-53"></a>

## P1-53　浏览器页面卸载可能停止引擎中的工作

**本地验证**　关闭标签和切换连接保留会话，显式停止释放。另测引擎意外退出回收浏览器、配置锁、非法目录及安全重开。

- 验收要求　切换标签、切会话和卸载页面不停止活动浏览器工作。显式停止只影响对应实例。

- [23-browser-session.spec.ts](../../../e2e/fullstack/23-browser-session.spec.ts)
- [engine-automation.mjs](../../../scripts/engine-automation.mjs)
- [verify-automation-v2.mjs](../../../scripts/verify-automation-v2.mjs)
- [profiles_use_exact_portable_names_and_lock_before_cleanup](../../../apps/engine/src/browser.rs#L2037)
- [browser_profiles_never_follow_links_or_chmod_existing_directories](../../../apps/engine/src/browser.rs#L2077)

<a id="p1-54"></a>

## P1-54　浏览器控制连接异常断开后，重连可能受阻

**本地验证**　视图控制权按连接绑定。断开可接续，旧连接的迟到释放不能关掉新视图。

- 验收要求　模拟控制连接异常关闭。旧租约到期或显式释放后可重新接管，晚到的释放不影响新持有者。

- [23-browser-session.spec.ts](../../../e2e/fullstack/23-browser-session.spec.ts)
- [engine-automation.mjs](../../../scripts/engine-automation.mjs)

<a id="p1-55"></a>

## P1-55　取不到数据时会误报健康

**本地验证**　按来源、身份和有效期显示真实额度。无数据、离线或过期显示未知，倒计时归零不推测余量。

- 验收要求　额度接口部分失败、为空、过期及主机离线分别展示来源和时效。不得显示充足、已耗尽或健康。

- [16-interaction-lifecycle.spec.ts](../../../e2e/fullstack/16-interaction-lifecycle.spec.ts)
- [47-usage-ledger.spec.ts](../../../e2e/fullstack/47-usage-ledger.spec.ts)
- [82-host-continuity.spec.ts](../../../e2e/fullstack/82-host-continuity.spec.ts)
- [only_actual_subscription_windows_and_unexpired_observations](../../../crates/rover-agent/src/observed_quota.rs#L285)

<a id="p1-56"></a>

## P1-56　旧工作进程可能把未知工作标记为完成

**本地验证**　消费者只领取认识的主题，未知记录不确认。回执与变更同步提交。

- 验收要求　让旧消费者和升级后的消费者都可见测试库。未知类型保留待取或隔离，持久化失败时没有成功回执。修复后仅一次生效。

- [p1_56_topic_whitelist_leaves_unknown_topics_untouched_and_supports_uncertain_state](../../../crates/rover-store/src/cqrs.rs#L1664)
- [idempotent_command_receipts_and_outbox_lease_reclaim_dead_letter](../../../crates/rover-store/src/cqrs.rs#L1512)

<a id="p1-57"></a>

## P1-57　过期租约的迟到结果可能确认新一轮工作

**本地验证**　过期持有者无法提交成功或失败结果，重新领取后仅当前租约可完成。

- 验收要求　使用可控时钟让 A 领取后过期，被 B 重新领取。A 的成功和失败均不能改 B 的状态，B 未领前 A 也不能确认 pending。

- [p1_57_counterexample_stale_worker_cannot_complete_pending_or_fail_reclaimed_lease](../../../crates/rover-store/src/cqrs.rs#L1609)

<a id="p1-58"></a>

## P1-58　追加迁移不会自动继承旧备份条件

**本地验证**　强制备份失败后数据库不前移。备份恢复后核对表、行、事件、游标，未来版本只读恢复。

- 验收要求　临时库升级到新序号前强制备份失败，不得开始需要备份的迁移。正常路径在副本恢复并对比队列、会话、游标和插件命名空间。

- [p1_58_migration_is_idempotent_when_run_twice](../../../crates/rover-store/src/migrations.rs#L1503)
- [p1_58_backup_failure_aborts_migration_and_leaves_db_untouched](../../../crates/rover-store/src/migrations.rs#L1570)
- [p1_58_future_migration_v17_triggers_backup_and_records_metadata](../../../crates/rover-store/src/migrations.rs#L1669)
- [p1_58_opening_newer_schema_version_fails_closed_and_supports_read_only_recovery](../../../crates/rover-store/src/migrations.rs#L1766)
- [p1_58_backup_restores_tables_rows_events_cursors_and_failed_migration_rolls_back](../../../crates/rover-store/src/migrations.rs#L1825)
- [legacy_memory_identity_and_ambiguous_automation_survive_upgrade](../../../crates/rover-store/src/migrations.rs#L1389)

<a id="p1-59"></a>

## P1-59　私有事件和全局连续游标需要一起设计

**本地验证**　私有事件不暴露内容，已扫描游标能跨越空页。迟到连接回包不推进新连接，长断线有快照补偿。

- 验收要求　授权 A、未授权 B 同时在线，A 的两个可见事件之间加入私有事件。B 不见内容也不反复重连。清空缓存模拟长断线后，重建快照不会略过新待办。

- [P1-59: skips filtered private events in live push and replay using scannedThrough without false gap reconnect loops](../../../apps/web/test/ws-recovery.test.ts#L305)
- [P1-59: paginates >500 events across all-private pages, falls back to snapshot past 5000 budget, and rebuilds on authEpoch change](../../../apps/web/test/ws-recovery.test.ts#L395)
- [P1-59: drops stale push events and stale RPC responses from old connectionEpoch](../../../apps/web/test/ws-recovery.test.ts#L555)
- [P1-59 (WsRoverTransport): handles filtered private live/replay events with scannedThrough without gap-closing socket](../../../apps/web/test/ws-recovery.test.ts#L640)
- [live_eventbus_and_replay_filter_private_events_consistently_with_scanned_through_and_auth_epoch](../../../crates/rover-net/src/server.rs#L2236)
- [01-auth-and-reconnect.spec.ts](../../../e2e/fullstack/01-auth-and-reconnect.spec.ts)
- [38-snapshot-races.spec.ts](../../../e2e/fullstack/38-snapshot-races.spec.ts)

<a id="p1-60"></a>

## P1-60　部分协商文本解析缺少字符边界检查

**本地验证**　多段协商、非 ASCII、格式错误与下一次正常连接均覆盖。失败不降低证书钉扎要求。

- 验收要求　测试正常多段、大小写兼容、非 ASCII 和格式异常文本。错误返回协议失败，无 panic、无降级，下一次合法连接仍能建立。

- [sdp_fingerprint_verification_handles_utf8_boundaries_case_multisection_and_recovery](../../../crates/rover-net/src/p2p.rs#L805)
- [handle_offer_rejects_malformed_non_ascii_sdp_without_panic_and_recovers](../../../crates/rover-net/src/p2p.rs#L869)

<a id="p1-61"></a>

## P1-61　开发兼容传输会把令牌放入 URL

**本地验证**　测试预览的鉴权与精确回环地址绑定，网页令牌不进入 WebSocket URL。原生连接失败不自动转预览，旧式原生客户端兼容路径另行说明。

- 验收要求　本地模拟探测失败、错误页、配对与重连。发布模式无查询令牌、无自动回退，测试输出、历史、错误、截图无测试标记。

- [P1-61: loopback browser E2E mode captures token and strips ?token= from URL history immediately](../../../apps/web/test/ws-recovery.test.ts#L178)
- [P1-61: non-loopback URL token is rejected, stripped from history, never persisted, and never echoed](../../../apps/web/test/ws-recovery.test.ts#L191)
- [P1-61: Tauri native mode refuses URL-token fallback and keeps credentials strictly in native transport](../../../apps/web/test/ws-recovery.test.ts#L228)
- [P1-61: browser IPC loss or a stale remote entry cannot start a loopback preview](../../../apps/web/test/ws-recovery.test.ts#L280)
- [P1-61: scrubSecrets redacts raw, URL-encoded, query-param, and Bearer tokens](../../../apps/web/test/ws-recovery.test.ts#L292)
- [P1-61: a dev credential cannot follow another loopback port after a partial write or two tabs switching hosts](../../../apps/web/test/ws-recovery.test.ts#L879)
- [P1-61: invalid persisted preview credentials stop retries without echoing their contents](../../../apps/web/test/ws-recovery.test.ts#L898)
- [P1-61: remove all token variants from history and reject ambiguous loopback links](../../../apps/web/test/ws-recovery.test.ts#L914)
- [P1-61: disconnect cancels outstanding preview credential lookups and delayed endpoint selection](../../../apps/web/test/ws-recovery.test.ts#L923)
- [00-fixture-isolation.spec.ts](../../../e2e/fullstack/00-fixture-isolation.spec.ts)
- [01-auth-and-reconnect.spec.ts](../../../e2e/fullstack/01-auth-and-reconnect.spec.ts)

<a id="p1-62"></a>

## P1-62　按首段解析工具 ID 与 BI 声明不兼容

**本地验证**　完整工具 ID 解析到同一服务，未知名称不回退。用受校验的 stdio 替身和虚拟时钟验证 55 秒声明，53 秒完成、56 秒超时，各只有一次调用。

- 验收要求　UI 与 Agent 对同一注册工具得到同一目标服务、方法和超时策略。未知前缀不回退。声明允许的长步骤以虚拟时钟验证，不重复执行。

- [registered_bi_tool_uses_the_same_55_second_deadline_and_method_without_retry](../../../crates/rover-platform/src/service/deadline_tests.rs#L9)
- [registry_schema_validation_and_bi_harness_isolation](../../../crates/rover-platform/src/service.rs#L1135)
- [verified_service_pool_isolation_crash_recovery_timeout_and_mcp](../../../crates/rover-platform/src/service.rs#L1283)
- [39-agent-permissions.spec.ts](../../../e2e/fullstack/39-agent-permissions.spec.ts)
- [board.spec.ts](../../../e2e/bi/board.spec.ts)

<a id="p1-63"></a>

## P1-63　多张图表引用与单选区调用形状不一致

**本地验证**　多图引用保持插入顺序，调用必须指定冻结目标，歧义、版本变化和不在范围内的图表均拒绝。

- 验收要求　按 A、正文、B 顺序插入。只有 B 被选作本次目标时服务仅接收 B。歧义或旧版本拒绝写入，不能丢 A 或自动取末项。

- [two_boards_require_an_explicit_frozen_target](../../../crates/rover-agent/src/manager/extensions.rs#L1173)
- [board.spec.ts](../../../e2e/bi/board.spec.ts)

<a id="p1-64"></a>

## P1-64　已有任务查询和任务写入的前后端字段未对齐

**本地验证**　任务查询别名、项目、所有者、状态、版本和允许字段独立验证，分组不产生任务权限。

- 验收要求　用两项目和三个状态测试两个别名的过滤、序列化、回读。缺少归属的对象在限定查询中不得出现。正常加载角色列表仍保持，未知写入字段不可静默丢失。

- [20-session-groups.spec.ts](../../../e2e/fullstack/20-session-groups.spec.ts)

<a id="p1-65"></a>

## P1-65　待审批可能被归类为限流

**本地验证**　限流提醒要求本轮直接证据。审批表不可读时实际重启前端，项目和会话独立加载，保留待办未刷新提醒。恢复后原请求只处理一次，不新增审批。

- 验收要求　有真实待审批和没有限流信号时，让权限读取失败。界面显示待刷新，不能显示 429。读取恢复后原请求仍可准确回答，不能新增第二条。

- [needs_you_requires_direct_current_turn_quota_evidence](../../../crates/rover-agent/src/hardening_tests.rs#L508)
- [16-interaction-lifecycle.spec.ts](../../../e2e/fullstack/16-interaction-lifecycle.spec.ts)
- [38-snapshot-races.spec.ts](../../../e2e/fullstack/38-snapshot-races.spec.ts)
- [97-pending-refresh.spec.ts](../../../e2e/fullstack/97-pending-refresh.spec.ts)

<a id="p2-01"></a>

## P2-01　待处理计数与未读提醒含义不一致

**本地验证**　跨端待办统一按实际待处理项计数，支持静音、来源回跳和远端状态。桌面托盘与 Android 验证 8→7→0，回答回执携带版本避免延迟通知破坏后续归档。

- 验收要求　超过折叠上限的待办在三端显示相同总量，静音改变通知，查看改变未读，处理才减少待办。

- [75-sidebar-inbox.spec.ts](../../../e2e/fullstack/75-sidebar-inbox.spec.ts)
- [82-host-continuity.spec.ts](../../../e2e/fullstack/82-host-continuity.spec.ts)
- [native_shell.py](../../../e2e/desktop/native_shell.py)
- [smoke-android.py](../../../scripts/smoke-android.py)

<a id="p2-02"></a>

## P2-02　进度与正文的层次

**本地验证**　过程与答复分层，手动展开跨流刷新和历史返回保留。错误、审批与等待有独立入口。

- 验收要求　用户手动展开的已完成活动在流更新后仍展开，收起不被抢回，错误及待办保持可见。

- [56-activity-order.spec.ts](../../../e2e/fullstack/56-activity-order.spec.ts)
- [57-codex-activity.spec.ts](../../../e2e/fullstack/57-codex-activity.spec.ts)
- [58-reading-return.spec.ts](../../../e2e/fullstack/58-reading-return.spec.ts)

<a id="p2-03"></a>

## P2-03　处理待办后返回可能丢失阅读位置

**本地验证**　跳转再返回恢复历史消息锚点和选区。阅读中新增消息只增加未读。

- 验收要求　滚动到历史消息并选择草稿文字，跳去另一条待办后返回。恢复事件锚点和选区，新消息只增未读。

- [58-reading-return.spec.ts](../../../e2e/fullstack/58-reading-return.spec.ts)
- [75-sidebar-inbox.spec.ts](../../../e2e/fullstack/75-sidebar-inbox.spec.ts)
- [120-timeline-lifetime.spec.ts](../../../e2e/fullstack/120-timeline-lifetime.spec.ts)
- [activityRuns.logic.test.ts](../../../apps/web/src/components/canvas/activityRuns.logic.test.ts)
- [timeline.jsx](../../../e2e/perf/timeline.jsx)

<a id="p2-04"></a>

## P2-04　同一项目内缺少选取其他会话的入口

**本地验证**　同项目与跨项目可搜索会话，标明来源，选择后仍在原接收会话编辑。

- 验收要求　同项目与跨项目存在同名会话。@ 菜单可区分主机和项目，选会话不切换投递对象。

- [17-composer-references.spec.ts](../../../e2e/fullstack/17-composer-references.spec.ts)
- [72-host-references.spec.ts](../../../e2e/fullstack/72-host-references.spec.ts)

<a id="p2-05"></a>

## P2-05　设置和实际操作分散

**本地验证**　菜单与真实快捷键共用配置，编辑、禁用、重置及刷新后行为一致。

- 验收要求　设置修改、解绑、重置后，菜单提示、命令面板和真实按键同时生效，重启仍一致。

- [43-workbench-shortcuts.spec.ts](../../../e2e/fullstack/43-workbench-shortcuts.spec.ts)
- [44-picker-keys.spec.ts](../../../e2e/fullstack/44-picker-keys.spec.ts)
- [45-binding-editor.spec.ts](../../../e2e/fullstack/45-binding-editor.spec.ts)
- [46-terminal-keys.spec.ts](../../../e2e/fullstack/46-terminal-keys.spec.ts)

<a id="p2-06"></a>

## P2-06　还原草稿时可能把普通文字标成技能

**本地验证**　技能按真实引用恢复，普通环境变量和金额保持文本，引用顺序不移动。技能与 MCP 的删除、版本和主机范围单独校验。

- 验收要求　纯文本 $PATH、$100 与真实技能并存。暂存、恢复、重编辑后仅原有技能保留类型与顺序。

- [17-composer-references.spec.ts](../../../e2e/fullstack/17-composer-references.spec.ts)
- [24-draft-stash.spec.ts](../../../e2e/fullstack/24-draft-stash.spec.ts)
- [91-skill-state.spec.ts](../../../e2e/fullstack/91-skill-state.spec.ts)
- [92-mcp-settings.spec.ts](../../../e2e/fullstack/92-mcp-settings.spec.ts)

<a id="p2-07"></a>

## P2-07　旧请求的回执可能指向新的轮次

**本地验证**　重放返回首次受理的轮次，与新轮次无关。相同请求标识携带不同正文会被拒绝。

- 验收要求　请求 R 对应轮次 1，已到轮次 3 时重放 R。回执仍指向 1，使用相同 ID 和不同正文返回冲突。

- [t01_command_idempotency_original_turn_replay_conflict_and_subject_isolated_lookup](../../../apps/proverd/src/rpc_tests.rs#L3010)
- [73-submission-recovery.spec.ts](../../../e2e/fullstack/73-submission-recovery.spec.ts)
- [submission.rs](../../../apps/proverd/src/rpc/submission.rs)
- [121-command-identity.spec.ts](../../../e2e/fullstack/121-command-identity.spec.ts)

<a id="p2-08"></a>

## P2-08　SQL 编辑稿没有逐个文档区分

**本地验证**　SQL 草稿按项目、文档、版本和窗口区分。并发编辑分支单独保留，恢复时不执行查询。

- 验收要求　在两个文档和不同项目的同名 SQL 页写不同草稿。重开分别恢复，保存一页不改变另一页。

- [board.spec.ts](../../../e2e/bi/board.spec.ts)
- [74-window-drafts.spec.ts](../../../e2e/fullstack/74-window-drafts.spec.ts)

<a id="p2-09"></a>

## P2-09　倒计时归零后仍会每秒刷新

**本地验证**　只为可见倒计时设定时器。休眠后合并刷新，不因归零持续轮询或推测额度。

- 验收要求　假时钟到达重置点后秒级定时器停止，合并为一次刷新，切后台或卸载不留活动定时器。

- [quotaClock.logic.test.ts](../../../apps/web/src/components/workspaces/quotaClock.logic.test.ts)
- [47-usage-ledger.spec.ts](../../../e2e/fullstack/47-usage-ledger.spec.ts)
