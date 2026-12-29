# 实施任务

本地验证 28 · 部分验证 2

[验收说明](README.md) · [表格](tasks.csv) · [原始标准](../tasks.csv)

编号沿用实施手册。每项列出可复核的测试或实现入口。全栈 E 编号指向同编号的测试文件。原始列中的位置对应评审前快照，下面的代码链接对应本次工作区。

<a id="t00"></a>

## T00　锁定实施基线并建立反例

**本地验证**　留存初始工作区和参考项目状态。在临时主机下复现问题，隔离前置条件不满足即停止。

- 交付条件　基线表、每条风险的复现层和原件摘要。若现有脚本会碰真实环境则隔离后再运行，无法隔离时标阻塞。
- 关联场景　[V00](acceptance.md#v00)

- [00-fixture-isolation.spec.ts](../../../e2e/fullstack/00-fixture-isolation.spec.ts)
- [native-isolation.test.mjs](../../../scripts/native-isolation.test.mjs)
- [check-invariants.test.mjs](../../../scripts/check-invariants.test.mjs)

<a id="t01"></a>

## T01　把受理、投递与完成分开

**本地验证**　创建与首发各自绑定主体和回执。提交标识冲突不派发，丢回包可查原轮次。未知或结果不明的操作不自动重放。损坏或冲突的命令编号不会降级为无回执执行。

- 交付条件　杀在持久化前后、受理后丢响应、晚完成、双领取、未知类型五组证据。旧回执不能指向最新一轮。
- 关联场景　[V01](acceptance.md#v01)、[V02](acceptance.md#v02)

- [thread_create_and_receipt_are_atomic_on_failure_and_concurrent_replay](../../../crates/rover-store/src/queries.rs#L2308)
- [t01_command_idempotency_original_turn_replay_conflict_and_subject_isolated_lookup](../../../apps/proverd/src/rpc_tests.rs#L3010)
- [t01_scoped_command_receipts_enforce_subject_isolation_replay_and_conflict](../../../crates/rover-store/src/cqrs.rs#L1717)
- [p1_56_topic_whitelist_leaves_unknown_topics_untouched_and_supports_uncertain_state](../../../crates/rover-store/src/cqrs.rs#L1664)
- [p1_57_counterexample_stale_worker_cannot_complete_pending_or_fail_reclaimed_lease](../../../crates/rover-store/src/cqrs.rs#L1609)
- [73-submission-recovery.spec.ts](../../../e2e/fullstack/73-submission-recovery.spec.ts)
- [84-withdraw-race.spec.ts](../../../e2e/fullstack/84-withdraw-race.spec.ts)
- [submission.rs](../../../apps/proverd/src/rpc/submission.rs)
- [121-command-identity.spec.ts](../../../e2e/fullstack/121-command-identity.spec.ts)

<a id="t02"></a>

## T02　冻结运行版本并修复人工决定

**本地验证**　冻结执行定义，决定绑定版本、步骤、请求和尝试次数。重启沿用该版本。必须有匹配的完成证据才能推进。

- 交付条件　运行 v1 等待期间重排 v2，双设备竞答、重启、过期、取消和旧回包均不推进错误节点。
- 关联场景　[V03](acceptance.md#v03)、[V04](acceptance.md#v04)

- [p0_09_and_p1_38_workflow_signal_strict_bool_and_agent_step_waits_for_completion](../../../apps/proverd/src/rpc_tests.rs#L3216)
- [p0_10_resumed_run_executes_frozen_v1_snapshot_even_after_v2_mutation_or_delete](../../../crates/rover-orchestrator/src/workflows.rs#L814)
- [p0_11_signal_cas_single_winner_idempotent_replay_and_expired_rejection](../../../crates/rover-orchestrator/src/workflows.rs#L896)
- [19-workflows.spec.ts](../../../e2e/fullstack/19-workflows.spec.ts)
- [stale_or_partial_workflow_journals_do_not_repeat_side_effects](../../../crates/rover-orchestrator/src/workflows.rs#L1052)
- [100-workflow-inbox.spec.ts](../../../e2e/fullstack/100-workflow-inbox.spec.ts)
- [ecosystem_rpc.rs](../../../apps/proverd/src/ecosystem_rpc.rs)

<a id="t03"></a>

## T03　让每次触发都有准确目标

**本地验证**　目标同时核对主机、项目、会话和检出目录。主机管理长期授权，控制设备可查看并暂停或停止。检查错过、重复和失效时点。不支持的预算和模糊的触发规则直接拒绝。

- 交付条件　被删目标、创建失败、休眠、替换助手、重复事件均有逐条结果。无回退到首项，未选项目无写入。
- 关联场景　[V05](acceptance.md#v05)

- [t03_automation_target_binding_roundtrip_tree_isolation_and_missed_schedule_catchup](../../../apps/proverd/src/rpc_tests.rs#L3400)
- [t03_local_events_advance_before_dispatch_and_utc_catchup_is_durable](../../../apps/proverd/src/rpc_tests.rs#L4271)
- [failed_schedule_write_cannot_consume_a_slot_or_issue_a_receipt](../../../crates/rover-store/src/lifecycle.rs#L281)
- [60-automation-authority.spec.ts](../../../e2e/fullstack/60-automation-authority.spec.ts)
- [61-triggers.spec.ts](../../../e2e/fullstack/61-triggers.spec.ts)
- [69-schedule-receipts.spec.ts](../../../e2e/fullstack/69-schedule-receipts.spec.ts)
- [78-checkout-bindings.spec.ts](../../../e2e/fullstack/78-checkout-bindings.spec.ts)
- [90-trigger-validation.spec.ts](../../../e2e/fullstack/90-trigger-validation.spec.ts)

<a id="t04"></a>

## T04　统一各接收者的可撤回队列

**本地验证**　按接收者分开排队和撤回。证据变化要求复核。未知受理状态只查回执，原轮未确认停止前不派发替代消息。

- 交付条件　双设备撤回和领取并发只会有一个结果。离线重试、失败重编、收件方变化、多个子项等待审批均不串投。
- 关联场景　[V06](acceptance.md#v06)、[V07](acceptance.md#v07)

- [t04_queue_atomic_claim_cas_drift_block_archive_guard_and_racing_candidates_alias](../../../apps/proverd/src/rpc_tests.rs#L3832)
- [t04_withdrawal_competes_with_admission_only_for_the_original_caller_and_session](../../../apps/proverd/src/rpc_tests.rs#L4337)
- [transactional_queue_claim_recovers_after_failed_bubble_without_sticking_or_resending](../../../crates/rover-store/src/queue.rs#L382)
- [interrupt_timeout_never_accepts_a_replacement_even_after_late_teardown](../../../crates/rover-agent/src/manager/queued/interrupt_tests.rs#L96)
- [36-queue-authorization.spec.ts](../../../e2e/fullstack/36-queue-authorization.spec.ts)
- [37-steering.spec.ts](../../../e2e/fullstack/37-steering.spec.ts)
- [42-agent-forwarding.spec.ts](../../../e2e/fullstack/42-agent-forwarding.spec.ts)
- [78-checkout-bindings.spec.ts](../../../e2e/fullstack/78-checkout-bindings.spec.ts)
- [84-withdraw-race.spec.ts](../../../e2e/fullstack/84-withdraw-race.spec.ts)
- [96-dispatch-scope.spec.ts](../../../e2e/fullstack/96-dispatch-scope.spec.ts)

<a id="t05"></a>

## T05　收回浏览器上下文和工具调用的隐式权限

**本地验证**　显式引用网页和会话。解析后再核验发起人与接收方的范围、版本、参数和回执。委派受父级权限约束，配置损坏不恢复已撤销的工具。

- 交付条件　跨会话标记未误发，撤权后重放、扩参和越范围引用调用数为零。子 Agent 无法越过发起方能力。
- 关联场景　[V08](acceptance.md#v08)、[V09](acceptance.md#v09)

- [t05_no_ambient_browser_context_tool_registry_enforcement_policy_ceiling_and_host_verified_refs](../../../apps/proverd/src/rpc_tests.rs#L3619)
- [17-composer-references.spec.ts](../../../e2e/fullstack/17-composer-references.spec.ts)
- [23-browser-session.spec.ts](../../../e2e/fullstack/23-browser-session.spec.ts)
- [39-agent-permissions.spec.ts](../../../e2e/fullstack/39-agent-permissions.spec.ts)
- [42-agent-forwarding.spec.ts](../../../e2e/fullstack/42-agent-forwarding.spec.ts)
- [72-host-references.spec.ts](../../../e2e/fullstack/72-host-references.spec.ts)
- [91-skill-state.spec.ts](../../../e2e/fullstack/91-skill-state.spec.ts)
- [92-mcp-settings.spec.ts](../../../e2e/fullstack/92-mcp-settings.spec.ts)
- [93-delegation-limits.spec.ts](../../../e2e/fullstack/93-delegation-limits.spec.ts)
- [extension_snapshot_matches_only_the_ordered_explicit_references](../../../apps/proverd/src/rpc/references.rs#L92)
- [111-memory-disclosure.spec.ts](../../../e2e/fullstack/111-memory-disclosure.spec.ts)
- [112-vault-freshness.spec.ts](../../../e2e/fullstack/112-vault-freshness.spec.ts)

<a id="t06"></a>

## T06　先堵住破坏性写入和自动清理

**本地验证**　写入和清理前重新验证身份及占用，分离选择、写入与清理。写完首个文件后终止测试进程，再加载并恢复原稿。

- 交付条件　多工作树、同实际路径、未合并分支、暂存与未暂存并存。检查用户文件、HEAD、索引和共享目录，不能只断言返回成功。
- 关联场景　[V10](acceptance.md#v10)、[V11](acceptance.md#v11)

- [p0_03_racing_adopt_rpc_defaults_cleanup_false_and_preserves_dirty_and_running_losers](../../../apps/proverd/src/rpc_tests.rs#L2136)
- [p0_03_remove_worktree_restores_shared_links_and_watcher_when_forced_remove_fails](../../../crates/rover-git/src/hardening_tests.rs#L854)
- [p0_05_checkpoint_aborts_on_shared_dir_exclusion_failure_and_residual_leak](../../../crates/rover-git/src/hardening_tests.rs#L569)
- [p0_06_checkpoint_preview_and_rollback_rpc_enforces_revision_preserves_index_and_forks](../../../apps/proverd/src/rpc_tests.rs#L2775)
- [p0_06_rollback_preview_backup_failure_preserves_real_index_untracked_and_shared_dirs](../../../crates/rover-git/src/hardening_tests.rs#L668)
- [p0_13_checkout_guard_fails_closed_on_missing_target_blocked_thread_and_unmapped_paths](../../../apps/proverd/src/rpc_tests.rs#L1902)
- [29-delivery.spec.ts](../../../e2e/fullstack/29-delivery.spec.ts)
- [55-cleanup.spec.ts](../../../e2e/fullstack/55-cleanup.spec.ts)
- [78-checkout-bindings.spec.ts](../../../e2e/fullstack/78-checkout-bindings.spec.ts)
- [restore_recognizes_prepared_batch_after_crash_and_never_replays_it](../../../crates/rover-git/src/delivery/delivery_tests.rs#L318)

<a id="t07"></a>

## T07　验证迁移与稳定数据标识

**本地验证**　升级前备份，迁移幂等。未知新版本阻止降级写入，导入和游标原子提交。BI 服务用契约替身验证，不读取旧 Studio 数据。主机独占外部历史查询、重建索引和导入。

- 交付条件　测试迁移两次、执行中断、备份失败、替换服务包、移动目录、回退只读。历史有内容但不能导入时不新建空项目或会话。
- 关联场景　[V12](acceptance.md#v12)

- [p1_58_migration_is_idempotent_when_run_twice](../../../crates/rover-store/src/migrations.rs#L1503)
- [p1_58_backup_failure_aborts_migration_and_leaves_db_untouched](../../../crates/rover-store/src/migrations.rs#L1570)
- [p1_58_future_migration_v17_triggers_backup_and_records_metadata](../../../crates/rover-store/src/migrations.rs#L1669)
- [p1_58_opening_newer_schema_version_fails_closed_and_supports_read_only_recovery](../../../crates/rover-store/src/migrations.rs#L1766)
- [p1_58_backup_restores_tables_rows_events_cursors_and_failed_migration_rolls_back](../../../crates/rover-store/src/migrations.rs#L1825)
- [p0_07_binary_upgrade_relocation_and_rollback_preserve_stable_plugin_data](../../../crates/rover-platform/src/service.rs#L1451)
- [p0_07_legacy_migration_dataset_isolation_dual_app_and_newer_binding_guard](../../../crates/rover-platform/src/service.rs#L1736)
- [P1-27: rejects unsupported conversation history import with zero thread.create RPC calls](../../../apps/web/src/platform/runtime.test.ts#L300)
- [P1-27: rejects empty conversation history with zero RPC calls](../../../apps/web/src/platform/runtime.test.ts#L327)
- [P1-27: verifies imported event count and order on hosts advertising structured history import](../../../apps/web/src/platform/runtime.test.ts#L338)
- [P1-27: fails closed when host-side import persists empty, truncated, or reordered events](../../../apps/web/src/platform/runtime.test.ts#L379)
- [imported_turns_replay_with_local_cursors_and_rollback_together](../../../crates/rover-store/src/queries/imports.rs#L187)
- [smoke-bi.mjs](../../../scripts/smoke-bi.mjs)
- [114-cli-history.spec.ts](../../../e2e/fullstack/114-cli-history.spec.ts)
- [transcript.rs](../../../crates/rover-agent/src/session_adopt/transcript.rs)
- [cliHistory.logic.test.ts](../../../apps/web/src/components/modals/cliHistory.logic.test.ts)
- [113-history-search.spec.ts](../../../e2e/fullstack/113-history-search.spec.ts)

<a id="t08"></a>

## T08　固定连接身份、授权与回放边界

**本地验证**　连接身份与授权过滤按代次隔离。验证指纹失败、角色变更、丢包补页、输入法和跨主机晚到事件。

- 交付条件　重连、旧回包、跨主机同号、角色变更、长断线、多语种输入、错误指纹和不合规来源全部有正反例，敏感值不出原生边界。
- 关联场景　[V13](acceptance.md#v13)、[V14](acceptance.md#v14)

- [paired_view_and_control_roles_enforce_three_way_access_matrix_end_to_end](../../../apps/proverd/src/rpc_tests.rs#L222)
- [native_pinned_wss_accepts_only_original_identity](../../../apps/native/src-tauri/src/transport.rs#L997)
- [P1-59: skips filtered private events in live push and replay using scannedThrough without false gap reconnect loops](../../../apps/web/test/ws-recovery.test.ts#L305)
- [P1-59: paginates >500 events across all-private pages, falls back to snapshot past 5000 budget, and rebuilds on authEpoch change](../../../apps/web/test/ws-recovery.test.ts#L395)
- [P1-59: drops stale push events and stale RPC responses from old connectionEpoch](../../../apps/web/test/ws-recovery.test.ts#L555)
- [P1-59 (WsRoverTransport): handles filtered private live/replay events with scannedThrough without gap-closing socket](../../../apps/web/test/ws-recovery.test.ts#L640)
- [01-auth-and-reconnect.spec.ts](../../../e2e/fullstack/01-auth-and-reconnect.spec.ts)
- [38-snapshot-races.spec.ts](../../../e2e/fullstack/38-snapshot-races.spec.ts)
- [82-host-continuity.spec.ts](../../../e2e/fullstack/82-host-continuity.spec.ts)
- [smoke-rtc.py](../../../scripts/smoke-rtc.py)

<a id="t10"></a>

## T10　独立会话与跨主机分组

**本地验证**　会话与会话组分开。PR、工单与周期任务按确切来源自动归组，手动移动和移出优先。同名会话的历史、授权及接续目标互不影响。

- 交付条件　同组不同主机不共享模型上下文。离线改组、改名、手工调整、恢复、回收和返回锚点均无错位。
- 关联场景　[V15](acceptance.md#v15)、[V16](acceptance.md#v16)

- [05-documents-revision-and-browser.spec.ts](../../../e2e/fullstack/05-documents-revision-and-browser.spec.ts)
- [20-session-groups.spec.ts](../../../e2e/fullstack/20-session-groups.spec.ts)
- [35-lifecycle.spec.ts](../../../e2e/fullstack/35-lifecycle.spec.ts)
- [63-connectors.spec.ts](../../../e2e/fullstack/63-connectors.spec.ts)
- [69-schedule-receipts.spec.ts](../../../e2e/fullstack/69-schedule-receipts.spec.ts)
- [78-checkout-bindings.spec.ts](../../../e2e/fullstack/78-checkout-bindings.spec.ts)
- [82-host-continuity.spec.ts](../../../e2e/fullstack/82-host-continuity.spec.ts)
- [only_canonical_explicit_source_ids_are_grouped](../../../crates/rover-store/src/groups/sources.rs#L226)
- [independent_histories_host_guards_and_late_writes](../../../crates/rover-store/src/groups.rs#L341)
- [105-host-start.spec.ts](../../../e2e/fullstack/105-host-start.spec.ts)
- [110-context-navigation.spec.ts](../../../e2e/fullstack/110-context-navigation.spec.ts)
- [112-vault-freshness.spec.ts](../../../e2e/fullstack/112-vault-freshness.spec.ts)
- [113-history-search.spec.ts](../../../e2e/fullstack/113-history-search.spec.ts)
- [114-cli-history.spec.ts](../../../e2e/fullstack/114-cli-history.spec.ts)

<a id="t11"></a>

## T11　统一 Needs You 与底部草稿

**本地验证**　待处理请求按来源区分，独立答题与普通草稿。子项只读，主输入区按发起会话回答。手机撤回以主机回执为准，审批或问题列表失效时允许重试。大字号与 125%／200% 浏览器缩放下，滚动选项时保留回复区和普通草稿。单次决定按配对主体和原轮次提交，回执、历史与续答队列共用事务。超时或权限版本发生变化时拒绝。

- 交付条件　四个请求交错到达，另一设备先回答。当前草稿不覆盖，过期操作不改下一项。隐藏后可回到准确问题。
- 关联场景　[V03](acceptance.md#v03)、[V17](acceptance.md#v17)

- [10-scroll-needsyou-sidebar.spec.ts](../../../e2e/fullstack/10-scroll-needsyou-sidebar.spec.ts)
- [16-interaction-lifecycle.spec.ts](../../../e2e/fullstack/16-interaction-lifecycle.spec.ts)
- [40-native-lineage.spec.ts](../../../e2e/fullstack/40-native-lineage.spec.ts)
- [75-sidebar-inbox.spec.ts](../../../e2e/fullstack/75-sidebar-inbox.spec.ts)
- [84-withdraw-race.spec.ts](../../../e2e/fullstack/84-withdraw-race.spec.ts)
- [97-pending-refresh.spec.ts](../../../e2e/fullstack/97-pending-refresh.spec.ts)
- [needsYou.logic.test.ts](../../../apps/web/src/components/canvas/needsYou.logic.test.ts)
- [101-workbench-zoom.spec.ts](../../../e2e/fullstack/101-workbench-zoom.spec.ts)
- [102-api-question.spec.ts](../../../e2e/fullstack/102-api-question.spec.ts)
- [103-decision-history.spec.ts](../../../e2e/fullstack/103-decision-history.spec.ts)
- [104-decision-recovery.spec.ts](../../../e2e/fullstack/104-decision-recovery.spec.ts)
- [106-approval-scope.spec.ts](../../../e2e/fullstack/106-approval-scope.spec.ts)
- [107-approval-navigation.spec.ts](../../../e2e/fullstack/107-approval-navigation.spec.ts)
- [108-decision-receipts.spec.ts](../../../e2e/fullstack/108-decision-receipts.spec.ts)
- [decision_visibility.rs](../../../crates/rover-net/src/decision_visibility.rs)
- [decisions.rs](../../../apps/proverd/src/rpc/decisions.rs)
- [decisionRecovery.logic.test.ts](../../../apps/web/src/store/decisionRecovery.logic.test.ts)

<a id="t12"></a>

## T12　把委派与分叉分开

**本地验证**　独立分叉与子任务分别处理。跟踪发起会话、批次、轮次、接收者和文件范围。断线和翻页后仍归入原轮，支持定向转达，子任务活动期间保护祖先会话。

- 交付条件　并发成功、等待、失败、未知、嵌套、晚到和重试不串轮次。新一批不覆盖上一批的结果，停止不影响手动分叉。
- 关联场景　[V18](acceptance.md#v18)

- [delegation_batch_requires_evidence_and_preserves_failed_slots](../../../apps/proverd/src/rpc_tests.rs#L1159)
- [delegation_depth_and_descendant_collection_handle_chains_and_cycles](../../../crates/rover-agent/src/delegation.rs#L889)
- [16-interaction-lifecycle.spec.ts](../../../e2e/fullstack/16-interaction-lifecycle.spec.ts)
- [40-native-lineage.spec.ts](../../../e2e/fullstack/40-native-lineage.spec.ts)
- [42-agent-forwarding.spec.ts](../../../e2e/fullstack/42-agent-forwarding.spec.ts)
- [65-session-graph.spec.ts](../../../e2e/fullstack/65-session-graph.spec.ts)
- [81-delegation-recovery.spec.ts](../../../e2e/fullstack/81-delegation-recovery.spec.ts)
- [93-delegation-limits.spec.ts](../../../e2e/fullstack/93-delegation-limits.spec.ts)
- [94-delegation-replay.spec.ts](../../../e2e/fullstack/94-delegation-replay.spec.ts)

<a id="t13"></a>

## T13　输入、模型、引用与快捷键共用动作注册表

**本地验证**　指令目录按当前主机、工作树和接收者隔离。工具与命令在光标处插入。验证文件撤销恢复、模型菜单、中文输入、混合引用顺序与终端按键。全局及项目技能热更新，目录、文档与 API、MCP 两类运行清单逐项核对。补测编辑器、差异视图与聊天查找的焦点归属、未分配草稿和侧栏撤销。

- 交付条件　中英文混排、命令中插、拖放顺序、列表退格、按键优先级、未知标记降级、旧快捷键保留均有断言。
- 关联场景　[V19](acceptance.md#v19)、[V20](acceptance.md#v20)

- [06-workbench-composer-and-browser-use.spec.ts](../../../e2e/fullstack/06-workbench-composer-and-browser-use.spec.ts)
- [07-agents-catalog-and-grill-me.spec.ts](../../../e2e/fullstack/07-agents-catalog-and-grill-me.spec.ts)
- [17-composer-references.spec.ts](../../../e2e/fullstack/17-composer-references.spec.ts)
- [18-mcp-panels.spec.ts](../../../e2e/fullstack/18-mcp-panels.spec.ts)
- [42-agent-forwarding.spec.ts](../../../e2e/fullstack/42-agent-forwarding.spec.ts)
- [43-workbench-shortcuts.spec.ts](../../../e2e/fullstack/43-workbench-shortcuts.spec.ts)
- [44-picker-keys.spec.ts](../../../e2e/fullstack/44-picker-keys.spec.ts)
- [45-binding-editor.spec.ts](../../../e2e/fullstack/45-binding-editor.spec.ts)
- [46-terminal-keys.spec.ts](../../../e2e/fullstack/46-terminal-keys.spec.ts)
- [80-parallel-composer.spec.ts](../../../e2e/fullstack/80-parallel-composer.spec.ts)
- [98-workbench-size.spec.ts](../../../e2e/fullstack/98-workbench-size.spec.ts)
- [commandCatalog.logic.test.ts](../../../apps/web/src/store/commandCatalog.logic.test.ts)
- [board.spec.ts](../../../e2e/bi/board.spec.ts)
- [101-workbench-zoom.spec.ts](../../../e2e/fullstack/101-workbench-zoom.spec.ts)
- [109-tool-catalog.spec.ts](../../../e2e/fullstack/109-tool-catalog.spec.ts)
- [82-host-continuity.spec.ts](../../../e2e/fullstack/82-host-continuity.spec.ts)
- [mcp_server.rs](../../../crates/rover-agent/src/mcp_server.rs)
- [115-project-search.spec.ts](../../../e2e/fullstack/115-project-search.spec.ts)
- [116-unassigned-drafts.spec.ts](../../../e2e/fullstack/116-unassigned-drafts.spec.ts)
- [117-session-marks.spec.ts](../../../e2e/fullstack/117-session-marks.spec.ts)
- [118-patch-search.spec.ts](../../../e2e/fullstack/118-patch-search.spec.ts)
- [shortcuts.csv](../../../docs/prismrover-implementation/review/shortcuts.csv)
- [projectNavigator.logic.test.ts](../../../apps/web/src/components/modals/projectNavigator.logic.test.ts)
- [sidebarUndo.logic.test.ts](../../../apps/web/src/store/sidebarUndo.logic.test.ts)
- [119-starter-focus.spec.ts](../../../e2e/fullstack/119-starter-focus.spec.ts)
- [starter.ts](../../../apps/web/src/shortcuts/starter.ts)

<a id="t14"></a>

## T14　时间线、上下文与真实额度

**本地验证**　分开显示正文、进展与工具。历史分页后照顾读者锚点。额度绑定具体账号，上下文压缩保留较新的完整轮次，不出借其他端点和预算。复用工具索引并按触点取消滚动。

- 交付条件　跨轮相同调用 ID、超长历史、状态恢复、无额度、过期与重置不重复。聊天区无 PTY 控制序列或隐藏转交提示。
- 关联场景　[V21](acceptance.md#v21)、[V22](acceptance.md#v22)

- [03-agent-stream-approval-checkpoint.spec.ts](../../../e2e/fullstack/03-agent-stream-approval-checkpoint.spec.ts)
- [38-snapshot-races.spec.ts](../../../e2e/fullstack/38-snapshot-races.spec.ts)
- [47-usage-ledger.spec.ts](../../../e2e/fullstack/47-usage-ledger.spec.ts)
- [56-activity-order.spec.ts](../../../e2e/fullstack/56-activity-order.spec.ts)
- [57-codex-activity.spec.ts](../../../e2e/fullstack/57-codex-activity.spec.ts)
- [58-reading-return.spec.ts](../../../e2e/fullstack/58-reading-return.spec.ts)
- [82-host-continuity.spec.ts](../../../e2e/fullstack/82-host-continuity.spec.ts)
- [83-api-context.spec.ts](../../../e2e/fullstack/83-api-context.spec.ts)
- [85-handoff.spec.ts](../../../e2e/fullstack/85-handoff.spec.ts)
- [87-question-blocks.spec.ts](../../../e2e/fullstack/87-question-blocks.spec.ts)
- [120-timeline-lifetime.spec.ts](../../../e2e/fullstack/120-timeline-lifetime.spec.ts)
- [activityRuns.logic.test.ts](../../../apps/web/src/components/canvas/activityRuns.logic.test.ts)
- [timeline.jsx](../../../e2e/perf/timeline.jsx)

<a id="t15"></a>

## T15　标签与底层运行生命周期解耦

**本地验证**　文件、审查与真实产物按对象打开。终端、端口和浏览器运行由主机持有，显示标签和进程生命周期分开。

- 交付条件　跨设备只读重连不重置尺寸。切换标签与关窗口不杀进程。显式停止可回收。浏览器断线可恢复原对象。
- 关联场景　[V23](acceptance.md#v23)、[V24](acceptance.md#v24)

- [05-documents-revision-and-browser.spec.ts](../../../e2e/fullstack/05-documents-revision-and-browser.spec.ts)
- [21-inline-review.spec.ts](../../../e2e/fullstack/21-inline-review.spec.ts)
- [22-terminal-control.spec.ts](../../../e2e/fullstack/22-terminal-control.spec.ts)
- [23-browser-session.spec.ts](../../../e2e/fullstack/23-browser-session.spec.ts)
- [32-ssh.spec.ts](../../../e2e/fullstack/32-ssh.spec.ts)
- [33-ports.spec.ts](../../../e2e/fullstack/33-ports.spec.ts)
- [46-terminal-keys.spec.ts](../../../e2e/fullstack/46-terminal-keys.spec.ts)
- [54-terminal-lifetime.spec.ts](../../../e2e/fullstack/54-terminal-lifetime.spec.ts)
- [59-workspace-tabs.spec.ts](../../../e2e/fullstack/59-workspace-tabs.spec.ts)
- [67-diff-window.spec.ts](../../../e2e/fullstack/67-diff-window.spec.ts)
- [88-workbook.spec.ts](../../../e2e/fullstack/88-workbook.spec.ts)

<a id="t16"></a>

## T16　设备授权下的草稿及工作接续

**本地验证**　会话和设备授权分开，多窗口及版本冲突保留源草稿。各窗口保留模型，接收方变化时阻止发送。选定的更改可以接续至独立副本。未上传的文件不随聊天草稿传输。携带文件的迁移包仅测试目标主机确认后写入新工作树，配对端写入未开放。

- 交付条件　A、B 离线改同一稿，C 未授权。可见冲突保留两版，C 获取不到摘要或内容。切换主机、队列满和撤销授权均不丢原稿。
- 关联场景　[V25](acceptance.md#v25)

- [24-draft-stash.spec.ts](../../../e2e/fullstack/24-draft-stash.spec.ts)
- [25-continuity.spec.ts](../../../e2e/fullstack/25-continuity.spec.ts)
- [28-plugins.spec.ts](../../../e2e/fullstack/28-plugins.spec.ts)
- [38-snapshot-races.spec.ts](../../../e2e/fullstack/38-snapshot-races.spec.ts)
- [74-window-drafts.spec.ts](../../../e2e/fullstack/74-window-drafts.spec.ts)
- [76-rover-workspace.spec.ts](../../../e2e/fullstack/76-rover-workspace.spec.ts)
- [89-storage-recovery.spec.ts](../../../e2e/fullstack/89-storage-recovery.spec.ts)
- [documentDrafts.test.ts](../../../apps/web/src/store/documentDrafts.test.ts)
- [windowDrafts.ts](../../../apps/web/src/store/windowDrafts.ts)
- [board.spec.ts](../../../e2e/bi/board.spec.ts)
- [116-unassigned-drafts.spec.ts](../../../e2e/fullstack/116-unassigned-drafts.spec.ts)
- [threadDrafts.test.ts](../../../apps/web/src/store/threadDrafts.test.ts)
- [86-peer-transfer.spec.ts](../../../e2e/fullstack/86-peer-transfer.spec.ts)
- [119-starter-focus.spec.ts](../../../e2e/fullstack/119-starter-focus.spec.ts)
- [starter.ts](../../../apps/web/src/shortcuts/starter.ts)

<a id="t17"></a>

## T17　按会话路由通知并限制敏感内容

**本地验证**　系统提示只携带通用内容和不透明索引。点击重新查询原请求。确认过期、切换及语音识别晚到都不能路由到错误会话。从后台恢复时核对全部在线主机，其他主机的待办只显示来源和类型。

- 交付条件　手机在 A 时收到 B 的请求，通知不得向 A 投递。锁屏、失联、过期、撤权和去重全部覆盖。
- 关联场景　[V26](acceptance.md#v26)

- [26-dictation.spec.ts](../../../e2e/fullstack/26-dictation.spec.ts)
- [27-notices.spec.ts](../../../e2e/fullstack/27-notices.spec.ts)
- [75-sidebar-inbox.spec.ts](../../../e2e/fullstack/75-sidebar-inbox.spec.ts)
- [82-host-continuity.spec.ts](../../../e2e/fullstack/82-host-continuity.spec.ts)
- [only_random_opaque_notice_handles_and_generic_text](../../../apps/native/src-tauri/src/commands.rs#L332)
- [smoke-android.py](../../../scripts/smoke-android.py)
- [103-decision-history.spec.ts](../../../e2e/fullstack/103-decision-history.spec.ts)
- [104-decision-recovery.spec.ts](../../../e2e/fullstack/104-decision-recovery.spec.ts)

<a id="t20"></a>

## T20　交付插件清单、隔离界面和 SDK

**本地验证**　宿主编译内置编辑器，第三方只接收签名的数据包。隔离视图使用固定模板，超时降级为文本。支持本次、项目和全局范围，执行权限由主机保留。

- 交付条件　空白开发环境仅用公开 SDK 构造两个测试包。一个可正常使用，一个因能力或接口错误被拒。停用释放资源且不删数据。
- 关联场景　[V27](acceptance.md#v27)、[V28](acceptance.md#v28)

- [28-plugins.spec.ts](../../../e2e/fullstack/28-plugins.spec.ts)
- [offline.test.mjs](../../../packages/extension-api/offline.test.mjs)
- [bi-release.test.mjs](../../../apps/native/bi-release.test.mjs)
- [signed_fixture_is_data_only_and_every_manifest_field_is_required](../../../crates/rover-platform/src/package.rs#L367)
- [IsolatedPreview.tsx](../../../apps/web/src/components/plugins/IsolatedPreview.tsx)

<a id="t21"></a>

## T21　统一插件代理、授权与服务调用

**本地验证**　工具、工作树、会话、轮次与服务版本绑定。界面、CLI/MCP、委派及工作流核对各自权限。撤销之后的写入不可重试或降级。

- 交付条件　UI、命令、MCP、委派、工作流触发同一工具的执行身份一致。工具更版、服务拒绝、超时和权限撤销不会重复调用或扩权。
- 关联场景　[V08](acceptance.md#v08)、[V29](acceptance.md#v29)

- [registered_bi_tool_uses_the_same_55_second_deadline_and_method_without_retry](../../../crates/rover-platform/src/service/deadline_tests.rs#L9)
- [registry_schema_validation_and_bi_harness_isolation](../../../crates/rover-platform/src/service.rs#L1135)
- [verified_service_pool_isolation_crash_recovery_timeout_and_mcp](../../../crates/rover-platform/src/service.rs#L1283)
- [28-plugins.spec.ts](../../../e2e/fullstack/28-plugins.spec.ts)
- [board.spec.ts](../../../e2e/bi/board.spec.ts)
- [weekly.spec.ts](../../../e2e/bi/weekly.spec.ts)

<a id="t22"></a>

## T22　宿主管理文档版本、草稿分支和引用

**本地验证**　版本和草稿绑定具体工作区。已失效历史保留引用和版本并明确提示，仅用户主动打开当前版。表单、查询、标题、文件修改都覆盖保存中续写或异窗分支。

- 交付条件　切换两个文档和同一文档的两个版本，离线编辑、标签卸载及保存中续写。任何返回都不能覆盖新内容或改用最新版本。
- 关联场景　[V25](acceptance.md#v25)、[V30](acceptance.md#v30)

- [28-plugins.spec.ts](../../../e2e/fullstack/28-plugins.spec.ts)
- [74-window-drafts.spec.ts](../../../e2e/fullstack/74-window-drafts.spec.ts)
- [88-workbook.spec.ts](../../../e2e/fullstack/88-workbook.spec.ts)
- [board.spec.ts](../../../e2e/bi/board.spec.ts)
- [panelWidth.logic.test.ts](../../../apps/web/src/components/layout/panelWidth.logic.test.ts)
- [Selection.tsx](../../../extensions/bi/Selection.tsx)

<a id="t23"></a>

## T23　交付整套与组合采纳

**本地验证**　组合绑定检出目录、分支、HEAD、暂存区、候选及实际验证版本。主机先预览反向差异，再凭一次性确认恢复。未写入的文件不回滚，旧回执保留供手工核对。

- 交付条件　A 改查询、B 加测试、C 保持运行。组合后复验，注入换目标、部分写入和晚编辑，失败无原件损失。
- 关联场景　[V10](acceptance.md#v10)、[V11](acceptance.md#v11)、[V31](acceptance.md#v31)

- [29-delivery.spec.ts](../../../e2e/fullstack/29-delivery.spec.ts)
- [delivery_tests.rs](../../../crates/rover-git/src/delivery/delivery_tests.rs)
- [judge.rs](../../../crates/rover-orchestrator/src/racing/judge.rs)
- [delivery_rpc.rs](../../../apps/proverd/src/delivery_rpc.rs)
- [delivery.logic.test.ts](../../../apps/web/src/components/inspector/delivery.logic.test.ts)
- [hardening_tests.rs](../../../crates/rover-git/src/hardening_tests.rs)

<a id="t30"></a>

## T30　接入 BI 纵向流程

**部分验证**　替身通过临时导入、选区、查询、编辑、保存、拒绝和防覆盖。可选桌面服务须使用经审核的目标平台文件。缺官方发行物与签名，不能确认真实服务可用。

- 交付条件　分开提交替身与真实官方服务证据。单选、多选、跨会话、拒绝、过期、换版本、同名导出均覆盖。缺包如实写阻塞。
- 关联场景　[V29](acceptance.md#v29)、[V32](acceptance.md#v32)、[V33](acceptance.md#v33)

- [board.spec.ts](../../../e2e/bi/board.spec.ts)
- [bi-release.test.mjs](../../../apps/native/bi-release.test.mjs)
- [bi-pins.json](../../../products/prism-rover/bi-pins.json)
- [bi-product.mjs](../../../scripts/bi-product.mjs)

<a id="t31"></a>

## T31　按图表组合并核验依赖

**本地验证**　宿主组合图表时检查传递依赖、数据形状和口径，覆盖拒绝、修正、复验、过期和独立保存。使用 rpc1 替身。

- 交付条件　缺渠道字段时拒绝应用。补齐后切换筛选并核对 88、51、37。指标改变另做决定，原候选不丢失。
- 关联场景　[V34](acceptance.md#v34)

- [board.spec.ts](../../../e2e/bi/board.spec.ts)
- [requires_compatible_definitions_and_transitive_filters](../../../crates/rover-agent/src/manager/extensions/compose.rs#L704)
- [compare_every_row_not_just_sum_or_order](../../../crates/rover-agent/src/manager/extensions/compose.rs#L734)
- [rejects_untrusted_replacements_and_duplicate_targets](../../../crates/rover-agent/src/manager/extensions/compose.rs#L754)

<a id="t32"></a>

## T32　可视化流程和类型检查

**本地验证**　列表和画布写同一份定义，拒绝错型、未知字段、环、内部键及重复信号。预览显示分支、发送指令、数据和接收方，零外部效果。

- 交付条件　无模型图可完成。断边、环、参数错、未授权脚本和未选分支均有可见结果。预览无外部写操作。
- 关联场景　[V35](acceptance.md#v35)

- [19-workflows.spec.ts](../../../e2e/fullstack/19-workflows.spec.ts)
- [30-graph.spec.ts](../../../e2e/fullstack/30-graph.spec.ts)
- [99-workflow-start.spec.ts](../../../e2e/fullstack/99-workflow-start.spec.ts)
- [graph.logic.test.ts](../../../apps/web/src/components/automation/graph.logic.test.ts)
- [workflow.logic.test.ts](../../../apps/web/src/components/automation/workflow.logic.test.ts)
- [rpc_blocks_port_forward_ssrf_unknown_connector_repo_and_unsafe_workflow_shell](../../../apps/proverd/src/rpc_tests.rs#L642)

<a id="t33"></a>

## T33　主机统一调度与恢复

**本地验证**　周期授权和手动请求分离。核对同一时点、跨重启、取消与撤权。手动回执和日志原子提交，分支变更或延迟后重新校验。丢回执只查原请求。

- 交付条件　时钟前后跳变、审批跨重启、连续限流、撤权和普通会话授权隔离有记录。同一时点最多一项有效运行。
- 关联场景　[V02](acceptance.md#v02)、[V04](acceptance.md#v04)、[V05](acceptance.md#v05)、[V36](acceptance.md#v36)

- [31-schedules.spec.ts](../../../e2e/fullstack/31-schedules.spec.ts)
- [53-verification.spec.ts](../../../e2e/fullstack/53-verification.spec.ts)
- [60-automation-authority.spec.ts](../../../e2e/fullstack/60-automation-authority.spec.ts)
- [61-triggers.spec.ts](../../../e2e/fullstack/61-triggers.spec.ts)
- [69-schedule-receipts.spec.ts](../../../e2e/fullstack/69-schedule-receipts.spec.ts)
- [78-checkout-bindings.spec.ts](../../../e2e/fullstack/78-checkout-bindings.spec.ts)
- [99-workflow-start.spec.ts](../../../e2e/fullstack/99-workflow-start.spec.ts)
- [weekly.spec.ts](../../../e2e/bi/weekly.spec.ts)
- [failed_schedule_write_cannot_consume_a_slot_or_issue_a_receipt](../../../crates/rover-store/src/lifecycle.rs#L281)
- [scheduled_receipt_is_durable_and_never_shared_with_manual_execution](../../../crates/rover-orchestrator/src/workflows/graph.rs#L629)
- [trigger_and_journal_are_atomic_and_config_changes_revoke](../../../crates/rover-store/src/schedules.rs#L356)
- [stale_or_partial_workflow_journals_do_not_repeat_side_effects](../../../crates/rover-orchestrator/src/workflows.rs#L1052)

<a id="t34"></a>

## T34　打通无模型周报与异常分析

**本地验证**　本地汇总不调用模型，异常分析和整板导出各需授权。桌面与冷启动 390 像素配对页面同步。Android 模拟器连接隔离主机串联两项确认，能回到未发送草稿。

- 交付条件　四组输入得到确定分支、模型次数、实际字段和文件数。手机处理同一请求时桌面同步，去重成功。
- 关联场景　[V37](acceptance.md#v37)

- [30-graph.spec.ts](../../../e2e/fullstack/30-graph.spec.ts)
- [100-workflow-inbox.spec.ts](../../../e2e/fullstack/100-workflow-inbox.spec.ts)
- [weekly.spec.ts](../../../e2e/bi/weekly.spec.ts)
- [smoke-android.py](../../../scripts/smoke-android.py)
- [workflowInbox.logic.test.ts](../../../apps/web/src/components/automation/workflowInbox.logic.test.ts)

<a id="t40"></a>

## T40　桌面原生与安装烟测

**部分验证**　Linux 测过真实窗口、AppRun、托盘、凭据、配对与引擎。Windows 与 macOS 工作区跨目标 Clippy 通过，仍缺各自安装、原生交互、签名和凭据证据。

- 交付条件　可证明原生 UI、Sidecar、密钥环与指纹行为，安装测试不能代替窗口交互。工作进程与测试窗口都有回收记录。
- 关联场景　[V38](acceptance.md#v38)、[V39](acceptance.md#v39)

- [smoke-deb.sh](../../../scripts/smoke-deb.sh)
- [smoke-appimage.sh](../../../scripts/smoke-appimage.sh)
- [smoke-desktop.py](../../../scripts/smoke-desktop.py)
- [smoke-engine.mjs](../../../scripts/smoke-engine.mjs)
- [native_shell.py](../../../e2e/desktop/native_shell.py)
- [release.yml](../../../.github/workflows/release.yml)
- [HostDevices.tsx](../../../apps/web/src/components/modals/HostDevices.tsx)

<a id="t41"></a>

## T41　Android 模拟器全链路

**本地验证**　Android 16 x86_64 模拟器通过。分开检查本地分发器投递、唤醒后直连鉴权、恢复连接后获取主机详情和审批回执。另测证书不匹配、撤销、轮换、通知关闭与拒绝。

- 交付条件　记录收到唤醒、重新验权、重连取数和确认已生效四个不同事件。无真实 FCM、用户手机或外网参与。
- 关联场景　[V40](acceptance.md#v40)、[V41](acceptance.md#v41)

- [ci-android.sh](../../../scripts/ci-android.sh)
- [smoke-android-vault.sh](../../../scripts/smoke-android-vault.sh)
- [smoke-android.py](../../../scripts/smoke-android.py)
- [android-back-test.py](../../../scripts/android-back-test.py)
- [Distributor.java](../../../e2e/android/Distributor.java)

<a id="t42"></a>

## T42　故障恢复和容量回归

**本地验证**　分开测虚拟列表、双终端、慢连接、服务占用、取消和升级。长测比较两个主机的采样，跨版本核对进程与写入次数。

- 交付条件　比较同一设备、同一测试数据和构建模式的分位数与资源曲线。无失序、重复写入、持续增长或孤儿进程。
- 关联场景　[V14](acceptance.md#v14)、[V42](acceptance.md#v42)、[V43](acceptance.md#v43)

- [cycles.spec.ts](../../../e2e/perf/cycles.spec.ts)
- [power.spec.ts](../../../e2e/perf/power.spec.ts)
- [timeline-stress.mjs](../../../scripts/timeline-stress.mjs)
- [upgrade-engine.mjs](../../../scripts/upgrade-engine.mjs)
- [weekly.spec.ts](../../../e2e/bi/weekly.spec.ts)
- [stalled_virtual_peer_is_closed_and_catches_up_without_blocking_its_sibling](../../../crates/rover-net/src/server.rs#L2098)
- [22-terminal-control.spec.ts](../../../e2e/fullstack/22-terminal-control.spec.ts)
- [38-snapshot-races.spec.ts](../../../e2e/fullstack/38-snapshot-races.spec.ts)
- [82-host-continuity.spec.ts](../../../e2e/fullstack/82-host-continuity.spec.ts)
- [120-timeline-lifetime.spec.ts](../../../e2e/fullstack/120-timeline-lifetime.spec.ts)
- [activityRuns.logic.test.ts](../../../apps/web/src/components/canvas/activityRuns.logic.test.ts)
- [timeline.jsx](../../../e2e/perf/timeline.jsx)
- [performance.md](../../../docs/prismrover-implementation/review/performance.md)
- [cycles.csv](../../../docs/prismrover-implementation/review/cycles.csv)
- [resources.csv](../../../docs/prismrover-implementation/review/resources.csv)

<a id="t43"></a>

## T43　复审并判定各平台能否交付

**本地验证**　验收记录单列本地通过、部分验证和未具备的环境。四端正式发布受阻，不推送制品。

- 交付条件　所有依赖的结果和证据可复查。缺任何关键真实环境证据时禁止以替身、模拟器或单一平台结果替代。
- 关联场景　[V00](acceptance.md#v00)、[V44](acceptance.md#v44)

- [README.md](../../../docs/prismrover-implementation/review/README.md)
- [bi-release.md](../../../docs/prismrover-implementation/review/bi-release.md)
- [ci.yml](../../../.github/workflows/ci.yml)
- [release.yml](../../../.github/workflows/release.yml)
- [verification.md](../../../docs/prismrover-implementation/review/verification.md)
- [checks.csv](../../../docs/prismrover-implementation/review/checks.csv)
