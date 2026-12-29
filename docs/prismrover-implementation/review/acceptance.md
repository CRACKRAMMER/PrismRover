# 验收场景

本地验证 43 · 外部依赖 1 · 部分验证 1

[验收说明](README.md) · [表格](acceptance.csv) · [原始标准](../acceptance.csv)

编号沿用实施手册。每项列出可复核的测试或实现入口。全栈 E 编号指向同编号的测试文件。原始列中的位置对应评审前快照，下面的代码链接对应本次工作区。

<a id="v00"></a>

## V00　环境预检

**本地验证**　缺失指定构建或不可用目录在拉起前失败。只接受启动进程的运行标识，授权不出现在命令行。

- 操作　检查当前提交与未完成改动，建立隔离 HOME、临时项目、样例账号、工具链快照和临时端口。模拟无可用隔离目录。
- 通过条件　正向只访问测试根，反向在启动前退出。记录原始工作区及参考工程的基线差异。

- [00-fixture-isolation.spec.ts](../../../e2e/fullstack/00-fixture-isolation.spec.ts)
- [native-isolation.test.mjs](../../../scripts/native-isolation.test.mjs)

<a id="v01"></a>

## V01　受理幂等

**本地验证**　首发及追加分别丢弃创建或投递回执，重连与重试仍只有一次真实轮次。改正文或主体不能冒用回执。另逐项验证空值、错类型、标识冲突、来源伪造及不支持的计划模式。

- 操作　新线程首发和已有会话追加各执行两次相同命令。故意丢失首次响应，换连接后重放。再以同一标识改变正文或账号。
- 通过条件　仅一个新会话、一次真实轮次，返回首次回执。改正文返回冲突，其他主体无权取回原结果。

- [t01_command_idempotency_original_turn_replay_conflict_and_subject_isolated_lookup](../../../apps/proverd/src/rpc_tests.rs#L3010)
- [t01_scoped_command_receipts_enforce_subject_isolation_replay_and_conflict](../../../crates/rover-store/src/cqrs.rs#L1717)
- [thread_create_and_receipt_are_atomic_on_failure_and_concurrent_replay](../../../crates/rover-store/src/queries.rs#L2308)
- [73-submission-recovery.spec.ts](../../../e2e/fullstack/73-submission-recovery.spec.ts)
- [84-withdraw-race.spec.ts](../../../e2e/fullstack/84-withdraw-race.spec.ts)
- [submission.rs](../../../apps/proverd/src/rpc/submission.rs)
- [121-command-identity.spec.ts](../../../e2e/fullstack/121-command-identity.spec.ts)

<a id="v02"></a>

## V02　租约和未知工作

**本地验证**　覆盖事务失败、租约回收、晚完成与未知主题。领取后重启保留待核实状态，不能按新动作执行第二次。

- 操作　注入持久化失败、未知主题、领取后崩溃、租约到期、旧版本晚完成。另测外部动作已完成但回执未落盘。
- 通过条件　旧工作者不能确认新租约或未知项。无法证明外部动作结果时进入核实，副作用计数不增加。

- [idempotent_command_receipts_and_outbox_lease_reclaim_dead_letter](../../../crates/rover-store/src/cqrs.rs#L1512)
- [p1_56_topic_whitelist_leaves_unknown_topics_untouched_and_supports_uncertain_state](../../../crates/rover-store/src/cqrs.rs#L1664)
- [p1_57_counterexample_stale_worker_cannot_complete_pending_or_fail_reclaimed_lease](../../../crates/rover-store/src/cqrs.rs#L1609)
- [restart_after_a_claim_never_redelivers_and_preserves_the_receipt](../../../crates/rover-orchestrator/src/automations/schedules.rs#L303)
- [transactional_queue_claim_recovers_after_failed_bubble_without_sticking_or_resending](../../../crates/rover-store/src/queue.rs#L382)
- [git_operation_does_not_repeat_corrupt_or_uncertain_journal_entries](../../../crates/rover-git/src/hardening_tests.rs#L1074)

<a id="v03"></a>

## V03　互斥答复

**本地验证**　同一决定并发处理只有一个结果。迟到、错误类型、已过期和授权变化均不能唤醒其他等待者。旧授权回执在撤销后重新授权仍不可读。

- 操作　对 R1 并发提交相反决定，同时创建 R2。再提交缺值、错误类型、过期、已撤销和旧授权请求。
- 通过条件　最多一个有效决定，只唤醒对应等待者一次。其他设备显示真实回执，R2 未变化。

- [p0_11_signal_cas_single_winner_idempotent_replay_and_expired_rejection](../../../crates/rover-orchestrator/src/workflows.rs#L896)
- [p0_09_and_p1_38_workflow_signal_strict_bool_and_agent_step_waits_for_completion](../../../apps/proverd/src/rpc_tests.rs#L3216)
- [restart_denies_orphans_and_preserves_single_use_and_resolved_decisions](../../../crates/rover-store/src/queries.rs#L2347)
- [16-interaction-lifecycle.spec.ts](../../../e2e/fullstack/16-interaction-lifecycle.spec.ts)
- [19-workflows.spec.ts](../../../e2e/fullstack/19-workflows.spec.ts)
- [39-agent-permissions.spec.ts](../../../e2e/fullstack/39-agent-permissions.spec.ts)
- [decisionRecovery.logic.test.ts](../../../apps/web/src/store/decisionRecovery.logic.test.ts)
- [104-decision-recovery.spec.ts](../../../e2e/fullstack/104-decision-recovery.spec.ts)
- [108-decision-receipts.spec.ts](../../../e2e/fullstack/108-decision-receipts.spec.ts)
- [100-workflow-inbox.spec.ts](../../../e2e/fullstack/100-workflow-inbox.spec.ts)
- [ecosystem_rpc.rs](../../../apps/proverd/src/ecosystem_rpc.rs)

<a id="v04"></a>

## V04　冻结运行

**本地验证**　挂起时保存或删除新版不改变运行快照。撤销、依赖失效、验证输入变化或只有模型受理回执均不能推进到成功。

- 操作　v1 等待时保存 v2 并重启。另测模型已受理未结束、模型失败、取消后迟到的成功以及插件版本缺失。
- 通过条件　只推进 v1 匹配节点。失败、取消和未知结果不进入成功路径。缺依赖处于阻塞。

- [p0_10_resumed_run_executes_frozen_v1_snapshot_even_after_v2_mutation_or_delete](../../../crates/rover-orchestrator/src/workflows.rs#L814)
- [stale_or_partial_workflow_journals_do_not_repeat_side_effects](../../../crates/rover-orchestrator/src/workflows.rs#L1052)
- [durable_workflow_suspends_on_human_signal_and_resumes_without_reexecuting_steps](../../../crates/rover-orchestrator/src/workflows.rs#L685)
- [19-workflows.spec.ts](../../../e2e/fullstack/19-workflows.spec.ts)
- [95-workflow-artifacts.spec.ts](../../../e2e/fullstack/95-workflow-artifacts.spec.ts)
- [weekly.spec.ts](../../../e2e/bi/weekly.spec.ts)

<a id="v05"></a>

## V05　计划绑定

**本地验证**　三种会话目标均有验证。失效目标不改投。错过默认跳过，选择补跑时仅执行最近一个。定时与手动回执分离。

- 操作　分别选择新会话、原会话、隔离工作树。让目标离线、被删或建树失败，模拟错过三个时点和重复时点。
- 通过条件　不改投其他主机。默认跳过，显式补跑仅最近一次。相同时点只出现一个目标运行。

- [t03_automation_target_binding_roundtrip_tree_isolation_and_missed_schedule_catchup](../../../apps/proverd/src/rpc_tests.rs#L3400)
- [t03_local_events_advance_before_dispatch_and_utc_catchup_is_durable](../../../apps/proverd/src/rpc_tests.rs#L4271)
- [failed_schedule_write_cannot_consume_a_slot_or_issue_a_receipt](../../../crates/rover-store/src/lifecycle.rs#L281)
- [scheduled_receipt_is_durable_and_never_shared_with_manual_execution](../../../crates/rover-orchestrator/src/workflows/graph.rs#L629)
- [31-schedules.spec.ts](../../../e2e/fullstack/31-schedules.spec.ts)
- [61-triggers.spec.ts](../../../e2e/fullstack/61-triggers.spec.ts)
- [69-schedule-receipts.spec.ts](../../../e2e/fullstack/69-schedule-receipts.spec.ts)
- [78-checkout-bindings.spec.ts](../../../e2e/fullstack/78-checkout-bindings.spec.ts)

<a id="v06"></a>

## V06　队列与保护

**本地验证**　竞争撤回、编辑和领取核对同一版本。等待者不阻塞其他接收人，归档和回收均不能丢弃未投递消息。

- 操作　A 等审批，B 可用。领取与撤回并发，另做编辑后重连、附件失效、清除草稿、回收与归档。
- 通过条件　同一版本只完成一个互斥动作。A 不能阻塞 B。未投递项必须执行或成功撤回，未核实项不能靠归档丢弃。

- [t04_queue_atomic_claim_cas_drift_block_archive_guard_and_racing_candidates_alias](../../../apps/proverd/src/rpc_tests.rs#L3832)
- [t04_withdrawal_competes_with_admission_only_for_the_original_caller_and_session](../../../apps/proverd/src/rpc_tests.rs#L4337)
- [transactional_queue_claim_recovers_after_failed_bubble_without_sticking_or_resending](../../../crates/rover-store/src/queue.rs#L382)
- [35-lifecycle.spec.ts](../../../e2e/fullstack/35-lifecycle.spec.ts)
- [36-queue-authorization.spec.ts](../../../e2e/fullstack/36-queue-authorization.spec.ts)
- [42-agent-forwarding.spec.ts](../../../e2e/fullstack/42-agent-forwarding.spec.ts)
- [84-withdraw-race.spec.ts](../../../e2e/fullstack/84-withdraw-race.spec.ts)

<a id="v07"></a>

## V07　引导与中断

**本地验证**　本地适配器分别模拟原生成功、无能力、错轮、超时与断流。中断只作用于指定轮次，不可执行的替换请求不停止原任务，慢退出未确认不重发。

- 操作　三种本地适配器分别支持原生引导、不支持引导和超时。中断操作模拟取消慢、失败与没有结果。
- 通过条件　引导成功绑定当前轮次。无能力明确改排队。没有原轮确认停止就不再发。原文及引用可恢复。

- [steering_commits_one_message_with_the_queue_and_cannot_release_a_newer_claim](../../../crates/rover-store/src/queue.rs#L316)
- [interrupt_timeout_never_accepts_a_replacement_even_after_late_teardown](../../../crates/rover-agent/src/manager/queued/interrupt_tests.rs#L96)
- [36-queue-authorization.spec.ts](../../../e2e/fullstack/36-queue-authorization.spec.ts)
- [37-steering.spec.ts](../../../e2e/fullstack/37-steering.spec.ts)
- [84-withdraw-race.spec.ts](../../../e2e/fullstack/84-withdraw-race.spec.ts)
- [96-dispatch-scope.spec.ts](../../../e2e/fullstack/96-dispatch-scope.spec.ts)

<a id="v08"></a>

## V08　权限收敛

**本地验证**　复核能力上限、选择范围、工具版本及母会话限制。错误作用域、参数变化或过期预览不能继续调用。

- 操作　相同工具经多个入口提交。收窄父权限，改变资源根、工具版本、设备角色或参数。尝试使用已过期的选择。
- 通过条件　所有入口相同判断。禁止动作对应的实际工具调用计数为零。没有审批绕行，审计只含获准摘要。

- [t05_no_ambient_browser_context_tool_registry_enforcement_policy_ceiling_and_host_verified_refs](../../../apps/proverd/src/rpc_tests.rs#L3619)
- [verification_checks_respect_policy_and_bind_approval_to_preview](../../../crates/rover-agent/src/manager.rs#L5182)
- [12-security-skills-delegation-swarm.spec.ts](../../../e2e/fullstack/12-security-skills-delegation-swarm.spec.ts)
- [39-agent-permissions.spec.ts](../../../e2e/fullstack/39-agent-permissions.spec.ts)
- [42-agent-forwarding.spec.ts](../../../e2e/fullstack/42-agent-forwarding.spec.ts)
- [53-verification.spec.ts](../../../e2e/fullstack/53-verification.spec.ts)
- [68-file-sandbox.spec.ts](../../../e2e/fullstack/68-file-sandbox.spec.ts)

<a id="v09"></a>

## V09　上下文与引用

**本地验证**　无引用时不注入网页与对话。按需读取受选区、会话和次数限制，快照在发送前显示边界。撤权、换模型及重放不能扩大范围。禁用或格式损坏的项目记忆不会进入模型请求，路径作用域按目录边界匹配。同名记忆按来源隔离，删除、修改或停用后不再返回旧摘录。

- 操作　A 有活动网页与两段历史，B 无引用。再给 B 明确引用一段并选择不同模型。测按需、快照、来源撤权和授权过期。
- 通过条件　首次请求中无 A 的任何标记。明确引用的请求只含获准范围，不支持按需时先展示快照边界，不能擅自扩大。

- [t05_no_ambient_browser_context_tool_registry_enforcement_policy_ceiling_and_host_verified_refs](../../../apps/proverd/src/rpc_tests.rs#L3619)
- [isolated_actor_grants_and_frozen_snapshot_expire_without_agent_calls](../../../crates/rover-net/src/engine_bridge_tests.rs#L50)
- [snapshots_expire_and_hiding_a_chat_revokes_even_after_restore](../../../crates/rover-store/src/chart_shares.rs#L264)
- [17-composer-references.spec.ts](../../../e2e/fullstack/17-composer-references.spec.ts)
- [23-browser-session.spec.ts](../../../e2e/fullstack/23-browser-session.spec.ts)
- [72-host-references.spec.ts](../../../e2e/fullstack/72-host-references.spec.ts)
- [111-memory-disclosure.spec.ts](../../../e2e/fullstack/111-memory-disclosure.spec.ts)
- [112-vault-freshness.spec.ts](../../../e2e/fullstack/112-vault-freshness.spec.ts)

<a id="v10"></a>

## V10　工作区互斥与快照

**本地验证**　在包含暂存、未跟踪、忽略和共享内容的临时 Git 仓库验证。检查起点、索引、共享文件及普通 Git 历史，分支和路径漂移禁止写入。

- 操作　临时 Git 仓库包含部分暂存、未跟踪、忽略、共享及链接目录。多工作树与进行中写操作并发，触发解析失败和备份失败。
- 通过条件　不完整查找拒绝写。所有副本起点相同，未勾选路径不被带入。普通日志没有检查点，原索引和共享文件不变。

- [p0_05_checkpoint_aborts_on_shared_dir_exclusion_failure_and_residual_leak](../../../crates/rover-git/src/hardening_tests.rs#L569)
- [p0_06_checkpoint_preview_and_rollback_rpc_enforces_revision_preserves_index_and_forks](../../../apps/proverd/src/rpc_tests.rs#L2775)
- [p0_06_rollback_preview_backup_failure_preserves_real_index_untracked_and_shared_dirs](../../../crates/rover-git/src/hardening_tests.rs#L668)
- [two_branches_keep_user_index_and_common_dirty_baseline](../../../crates/rover-git/src/delivery/delivery_tests.rs#L51)
- [p0_13_checkout_guard_fails_closed_on_missing_target_blocked_thread_and_unmapped_paths](../../../apps/proverd/src/rpc_tests.rs#L1902)
- [29-delivery.spec.ts](../../../e2e/fullstack/29-delivery.spec.ts)
- [55-cleanup.spec.ts](../../../e2e/fullstack/55-cleanup.spec.ts)
- [78-checkout-bindings.spec.ts](../../../e2e/fullstack/78-checkout-bindings.spec.ts)
- [hardening_tests.rs](../../../crates/rover-git/src/hardening_tests.rs)
- [judge.rs](../../../crates/rover-orchestrator/src/racing/judge.rs)

<a id="v11"></a>

## V11　恢复与清理

**本地验证**　在真实写入第一个文件后让独立测试进程退出。重启识别写入和未写入文件，原件可恢复，重复恢复被拒绝。另验手改、无关暂存和运行中副本。

- 操作　目标含后续手改及无关暂存，A 选中、B 未提交、C 运行。预览后改目标。另在磁盘写入中途停止进程。
- 通过条件　过期预览不能应用。第三方新改动保留。只应用时无提交、删除、推送或停止，重启可识别部分完成。

- [restore_recognizes_prepared_batch_after_crash_and_never_replays_it](../../../crates/rover-git/src/delivery/delivery_tests.rs#L318)
- [two_branches_keep_user_index_and_common_dirty_baseline](../../../crates/rover-git/src/delivery/delivery_tests.rs#L51)
- [p0_03_racing_adopt_rpc_defaults_cleanup_false_and_preserves_dirty_and_running_losers](../../../apps/proverd/src/rpc_tests.rs#L2136)
- [p0_03_remove_worktree_restores_shared_links_and_watcher_when_forced_remove_fails](../../../crates/rover-git/src/hardening_tests.rs#L854)
- [29-delivery.spec.ts](../../../e2e/fullstack/29-delivery.spec.ts)
- [55-cleanup.spec.ts](../../../e2e/fullstack/55-cleanup.spec.ts)

<a id="v12"></a>

## V12　升级与存储

**本地验证**　验证迁移两次、备份失败、恢复和事件一致性。替换插件版本及移动目录后保留独立数据，不支持的历史不能创建空会话。CLI 历史导入按源版本、工作区与模式校验。验证长对话截取、原样缩进、重复续接和小屏操作。两种配对角色均可搜到已导入副本，不能检索主机外部历史。

- 操作　临时旧库分别执行首次升级、重复迁移、备份失败、中断恢复、目录迁移和服务回退。输入不支持的历史导入。
- 通过条件　比较事件顺序、待办、外键、列摘要和最新游标。原件仍可找回。无静默空库、空会话和旧 BI 数据读写。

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
- [114-cli-history.spec.ts](../../../e2e/fullstack/114-cli-history.spec.ts)
- [transcript.rs](../../../crates/rover-agent/src/session_adopt/transcript.rs)
- [cliHistory.logic.test.ts](../../../apps/web/src/components/modals/cliHistory.logic.test.ts)
- [113-history-search.spec.ts](../../../e2e/fullstack/113-history-search.spec.ts)

<a id="v13"></a>

## V13　身份与传输

**本地验证**　本机、钉扎 WSS 和回环 RTC。协议不兼容、身份冲突、错误指纹、来源、配对失效和撤权均不再承载业务。涵盖手动连接与三类方法。双端只启用回环候选，分片往返后撤权断开。

- 操作　两组临时身份进行本地 RPC、WSS 和 RTC 测试。覆盖来源、错误身份、证书变化、配对过期、失效设备和不支持的协商。
- 通过条件　错误连接不进入 ready，不承载业务流。配对只读、控制和主机专属方法严格分离。无 URL 长期凭据与不安全回退。

- [paired_view_and_control_roles_enforce_three_way_access_matrix_end_to_end](../../../apps/proverd/src/rpc_tests.rs#L222)
- [native_pinned_wss_accepts_only_original_identity](../../../apps/native/src-tauri/src/transport.rs#L997)
- [e2e_webrtc_p2p_chunked_control_and_mid_session_revoke_disconnect](../../../crates/rover-net/src/p2p.rs#L510)
- [origin_policy_matches_complete_local_authority](../../../crates/rover-net/src/server.rs#L2494)
- [01-auth-and-reconnect.spec.ts](../../../e2e/fullstack/01-auth-and-reconnect.spec.ts)
- [smoke-rtc.py](../../../scripts/smoke-rtc.py)
- [ws-recovery.test.ts](../../../apps/web/test/ws-recovery.test.ts)

<a id="v14"></a>

## V14　重连和回放

**本地验证**　跨页超过 500 条，超过 5000 条转授权快照。覆盖私有页、乱序、授权变化、旧代次、同名会话和迟到结果。

- 操作　每台主机独立游标。模拟断线、丢响应、旧代次复现、乱序、不同授权范围、首批 500 条以上以及超过 5000 条的补发。
- 通过条件　正常补页或重建受权快照。无漏待办、回执再执行、无限重连、旧主机覆盖或隐私越界。

- [P1-59: skips filtered private events in live push and replay using scannedThrough without false gap reconnect loops](../../../apps/web/test/ws-recovery.test.ts#L305)
- [P1-59: paginates >500 events across all-private pages, falls back to snapshot past 5000 budget, and rebuilds on authEpoch change](../../../apps/web/test/ws-recovery.test.ts#L395)
- [P1-59: drops stale push events and stale RPC responses from old connectionEpoch](../../../apps/web/test/ws-recovery.test.ts#L555)
- [P1-59 (WsRoverTransport): handles filtered private live/replay events with scannedThrough without gap-closing socket](../../../apps/web/test/ws-recovery.test.ts#L640)
- [concurrent_durable_events_are_in_cursor_order_and_replayable](../../../crates/rover-net/src/eventbus.rs#L311)
- [byte_limited_replay_skips_only_filtered_rows](../../../crates/rover-store/src/queries.rs#L2390)
- [live_eventbus_and_replay_filter_private_events_consistently_with_scanned_through_and_auth_epoch](../../../crates/rover-net/src/server.rs#L2236)
- [38-snapshot-races.spec.ts](../../../e2e/fullstack/38-snapshot-races.spec.ts)
- [82-host-continuity.spec.ts](../../../e2e/fullstack/82-host-continuity.spec.ts)
- [syncRecovery.logic.test.ts](../../../apps/web/src/transport/syncRecovery.logic.test.ts)
- [103-decision-history.spec.ts](../../../e2e/fullstack/103-decision-history.spec.ts)
- [104-decision-recovery.spec.ts](../../../e2e/fullstack/104-decision-recovery.spec.ts)
- [105-host-start.spec.ts](../../../e2e/fullstack/105-host-start.spec.ts)

<a id="v15"></a>

## V15　会话与来源分组

**本地验证**　双主机真实连接、同名标识、网络恢复、版本冲突和批量收据。分组只含组织信息，旧任务别名和任意链接不会误判成同一工单。迁移新会话时排除授权、机密和主机路径。

- 操作　两主机同名会话，PR 来源自动归组后用户移组。离线同时编辑冲突成员，再切换项目并执行批量动作。
- 通过条件　手动优先，独立上下文。逐项同步并保留冲突，不能因前台改变而写错主机。

- [20-session-groups.spec.ts](../../../e2e/fullstack/20-session-groups.spec.ts)
- [63-connectors.spec.ts](../../../e2e/fullstack/63-connectors.spec.ts)
- [69-schedule-receipts.spec.ts](../../../e2e/fullstack/69-schedule-receipts.spec.ts)
- [82-host-continuity.spec.ts](../../../e2e/fullstack/82-host-continuity.spec.ts)
- [groupDirectory.test.ts](../../../apps/web/src/store/groupDirectory.test.ts)
- [groups.logic.test.ts](../../../apps/web/src/store/groups.logic.test.ts)
- [86-peer-transfer.spec.ts](../../../e2e/fullstack/86-peer-transfer.spec.ts)

<a id="v16"></a>

## V16　导航与回收站

**本地验证**　无模型重启主机直接打开文件，不创建会话。恢复锚点或原会话不可用时不替投。永久、7、30、90 天到期前和到期日检查保护与重启。冷启动两台主机同时响应，已选会话不被迟到的连接抢占。切换 Rover 工作区按需加载，当前列表排除归档和回收站。复查历史检索、回收站遮蔽、跨窗口导入、索引失效与多语言键盘。

- 操作　重启恢复项目，无模型先打开文件。切换待办后回到原滚动锚点，原会话归档。测试永久、7、30、90 天边界。
- 通过条件　打开项目创建会话数为零。无邻近会话替代。受保护工作不会被清理，默认永久保留。

- [01-auth-and-reconnect.spec.ts](../../../e2e/fullstack/01-auth-and-reconnect.spec.ts)
- [05-documents-revision-and-browser.spec.ts](../../../e2e/fullstack/05-documents-revision-and-browser.spec.ts)
- [11-p1-p2-workbench-closure.spec.ts](../../../e2e/fullstack/11-p1-p2-workbench-closure.spec.ts)
- [35-lifecycle.spec.ts](../../../e2e/fullstack/35-lifecycle.spec.ts)
- [58-reading-return.spec.ts](../../../e2e/fullstack/58-reading-return.spec.ts)
- [82-host-continuity.spec.ts](../../../e2e/fullstack/82-host-continuity.spec.ts)
- [retention_starts_forever_checks_again_after_restart_and_protects_restore](../../../crates/rover-orchestrator/src/automations/retention.rs#L151)
- [exact_retention_boundary_for_all_intervals](../../../crates/rover-orchestrator/src/automations/retention.rs#L219)
- [105-host-start.spec.ts](../../../e2e/fullstack/105-host-start.spec.ts)
- [110-context-navigation.spec.ts](../../../e2e/fullstack/110-context-navigation.spec.ts)
- [112-vault-freshness.spec.ts](../../../e2e/fullstack/112-vault-freshness.spec.ts)
- [113-history-search.spec.ts](../../../e2e/fullstack/113-history-search.spec.ts)
- [114-cli-history.spec.ts](../../../e2e/fullstack/114-cli-history.spec.ts)

<a id="v17"></a>

## V17　Needs You

**本地验证**　八个请求交错切换，保留不同草稿与未读数。检查原生问题、文本访谈、跳过、停止、折叠、选择、读写能力和端点降级。三种 API 协议通过公用问答接口处理选项、自填与跳过。验证拒绝、跳过、超时、回执丢失和数据库写入失败。刷新后显示当次处理结果，不重复执行。控制设备限当次审批，只读设备接收摘要。横幅与总览按请求定位，返回时保留草稿。回包、推送和历史读取同时失败时，凭本次操作的提交回执恢复单条历史，无需重发。

- 操作　四个请求陆续到达。第一个正在输入，切换再返回，另测结构化与文本 Grill-Me、收起、跳过、停止。
- 通过条件　一次仅一张展开卡，答题与普通稿独立。空输入缩为一行，有附件或预编辑立即展开。问题终态与实际唤醒一致。

- [07-agents-catalog-and-grill-me.spec.ts](../../../e2e/fullstack/07-agents-catalog-and-grill-me.spec.ts)
- [10-scroll-needsyou-sidebar.spec.ts](../../../e2e/fullstack/10-scroll-needsyou-sidebar.spec.ts)
- [16-interaction-lifecycle.spec.ts](../../../e2e/fullstack/16-interaction-lifecycle.spec.ts)
- [40-native-lineage.spec.ts](../../../e2e/fullstack/40-native-lineage.spec.ts)
- [75-sidebar-inbox.spec.ts](../../../e2e/fullstack/75-sidebar-inbox.spec.ts)
- [102-api-question.spec.ts](../../../e2e/fullstack/102-api-question.spec.ts)
- [103-decision-history.spec.ts](../../../e2e/fullstack/103-decision-history.spec.ts)
- [104-decision-recovery.spec.ts](../../../e2e/fullstack/104-decision-recovery.spec.ts)
- [106-approval-scope.spec.ts](../../../e2e/fullstack/106-approval-scope.spec.ts)
- [107-approval-navigation.spec.ts](../../../e2e/fullstack/107-approval-navigation.spec.ts)
- [108-decision-receipts.spec.ts](../../../e2e/fullstack/108-decision-receipts.spec.ts)
- [decision_visibility.rs](../../../crates/rover-net/src/decision_visibility.rs)
- [decisions.rs](../../../apps/proverd/src/rpc/decisions.rs)
- [decisionRecovery.logic.test.ts](../../../apps/web/src/store/decisionRecovery.logic.test.ts)

<a id="v18"></a>

## V18　委派与分叉

**本地验证**　四路委派覆盖完成、待审批、超时、不可用。模拟原生嵌套、无增量与取消。子详情只读，后到响应不得抢占标签或串到下一批。

- 操作　同批四个子项分别成功、等待、失败、失联。另有手工分叉、原生助手子项及下一批次。尝试手动指定转达。
- 通过条件　按原批次统计并即时报告关键问题。详情只读，转达只经发起者。取消不连带普通分叉，未知能力不展示可写入口。

- [16-interaction-lifecycle.spec.ts](../../../e2e/fullstack/16-interaction-lifecycle.spec.ts)
- [40-native-lineage.spec.ts](../../../e2e/fullstack/40-native-lineage.spec.ts)
- [42-agent-forwarding.spec.ts](../../../e2e/fullstack/42-agent-forwarding.spec.ts)
- [65-session-graph.spec.ts](../../../e2e/fullstack/65-session-graph.spec.ts)
- [81-delegation-recovery.spec.ts](../../../e2e/fullstack/81-delegation-recovery.spec.ts)
- [102-api-question.spec.ts](../../../e2e/fullstack/102-api-question.spec.ts)

<a id="v19"></a>

## V19　文档流输入

**本地验证**　一条中文消息包含 Grill-Me、Skill、两张图表、文本文件和 PNG。拖动后核对真实请求分段、剪贴板、重编、重载和恢复旧稿。BI 使用隔离替身。

- 操作　中文句中插入 /grill-me、Skill、普通文件、两张图表与图片。拖动顺序后复制、重编、恢复。测试独立符号、路径、货币、Markdown、IME。
- 通过条件　输入菜单独立，选择动作不发送，提交后顺序与受控模型实际接收一致。空列表退格不变回加号。

- [06-workbench-composer-and-browser-use.spec.ts](../../../e2e/fullstack/06-workbench-composer-and-browser-use.spec.ts)
- [07-agents-catalog-and-grill-me.spec.ts](../../../e2e/fullstack/07-agents-catalog-and-grill-me.spec.ts)
- [17-composer-references.spec.ts](../../../e2e/fullstack/17-composer-references.spec.ts)
- [42-agent-forwarding.spec.ts](../../../e2e/fullstack/42-agent-forwarding.spec.ts)
- [43-workbench-shortcuts.spec.ts](../../../e2e/fullstack/43-workbench-shortcuts.spec.ts)
- [PromptExtras.test.ts](../../../apps/web/src/components/canvas/PromptExtras.test.ts)
- [promptInput.logic.test.ts](../../../apps/web/src/components/canvas/promptInput.logic.test.ts)
- [board.spec.ts](../../../e2e/bi/board.spec.ts)
- [101-workbench-zoom.spec.ts](../../../e2e/fullstack/101-workbench-zoom.spec.ts)
- [109-tool-catalog.spec.ts](../../../e2e/fullstack/109-tool-catalog.spec.ts)
- [82-host-continuity.spec.ts](../../../e2e/fullstack/82-host-continuity.spec.ts)
- [mcp_server.rs](../../../crates/rover-agent/src/mcp_server.rs)

<a id="v20"></a>

## V20　键盘、菜单和模型

**本地验证**　快捷键按修饰符和活动控件精确匹配。检查终端、模型选择、搜索、返回和修改绑定时的冲突处理。补测短模型名与配置名前缀的间距。对照 T3 Code 的 102 个命令及 3 个扩展命令，分别核对平台、组合键和焦点。实际操作覆盖项目搜索、未分配草稿、完成标记撤销，以及单栏和双栏差异内查找。人为延迟草稿锁，验证新建入口在编辑器就绪后获得焦点，用户移开时不抢回。

- 操作　表驱动加载第 09 章动作映射。测终端、编辑器、命令面板、模型菜单与系统快捷键冲突。在长列表间悬停、退回、取消。
- 通过条件　一次按键仅有一处消费，同时保留输入法与系统保留键。勾选只跟已提交值，窄屏无重叠。自定义 ID 在设置维护。

- [43-workbench-shortcuts.spec.ts](../../../e2e/fullstack/43-workbench-shortcuts.spec.ts)
- [44-picker-keys.spec.ts](../../../e2e/fullstack/44-picker-keys.spec.ts)
- [45-binding-editor.spec.ts](../../../e2e/fullstack/45-binding-editor.spec.ts)
- [46-terminal-keys.spec.ts](../../../e2e/fullstack/46-terminal-keys.spec.ts)
- [keymap.logic.test.ts](../../../apps/web/src/shortcuts/keymap.logic.test.ts)
- [101-workbench-zoom.spec.ts](../../../e2e/fullstack/101-workbench-zoom.spec.ts)
- [115-project-search.spec.ts](../../../e2e/fullstack/115-project-search.spec.ts)
- [116-unassigned-drafts.spec.ts](../../../e2e/fullstack/116-unassigned-drafts.spec.ts)
- [117-session-marks.spec.ts](../../../e2e/fullstack/117-session-marks.spec.ts)
- [118-patch-search.spec.ts](../../../e2e/fullstack/118-patch-search.spec.ts)
- [shortcuts.csv](../../../docs/prismrover-implementation/review/shortcuts.csv)
- [projectNavigator.logic.test.ts](../../../apps/web/src/components/modals/projectNavigator.logic.test.ts)
- [sidebarUndo.logic.test.ts](../../../apps/web/src/store/sidebarUndo.logic.test.ts)
- [119-starter-focus.spec.ts](../../../e2e/fullstack/119-starter-focus.spec.ts)
- [starter.ts](../../../apps/web/src/shortcuts/starter.ts)

<a id="v21"></a>

## V21　活动和正文

**本地验证**　逐字节拆分多字节字符。流式表格、代码和问题标记分别验证。重复工具 ID、晚到快照、终端回显和嵌套提问示例均有覆盖。损坏控制块不能生成计划或等待者。

- 操作　拆分 Unicode、代码块、表格和工具开始结束事件，同名 callId 跨轮使用。夹入旧终端回显、交接文本和不完整控制块。
- 通过条件　正文按顺序实时渲染，工具状态就地更新，后台提示不变成答复或计划。失败可展开，用户手动折叠不被重置。

- [03-agent-stream-approval-checkpoint.spec.ts](../../../e2e/fullstack/03-agent-stream-approval-checkpoint.spec.ts)
- [38-snapshot-races.spec.ts](../../../e2e/fullstack/38-snapshot-races.spec.ts)
- [56-activity-order.spec.ts](../../../e2e/fullstack/56-activity-order.spec.ts)
- [57-codex-activity.spec.ts](../../../e2e/fullstack/57-codex-activity.spec.ts)
- [58-reading-return.spec.ts](../../../e2e/fullstack/58-reading-return.spec.ts)
- [87-question-blocks.spec.ts](../../../e2e/fullstack/87-question-blocks.spec.ts)
- [only_complete_top_level_interviews_can_block_the_chat](../../../crates/rover-agent/src/sandbox_tools/questions.rs#L202)
- [never_install_ambiguous_waiters_or_accept_part_of_a_batch](../../../crates/rover-agent/src/sandbox_tools/questions.rs#L230)
- [questionBlocks.logic.test.ts](../../../apps/web/src/components/canvas/questionBlocks.logic.test.ts)
- [102-api-question.spec.ts](../../../e2e/fullstack/102-api-question.spec.ts)

<a id="v22"></a>

## V22　额度与长历史

**本地验证**　只显示当前身份的有效余量。验证未知、过期、计时、限流、跨主机迟到、历史分页、二次压缩、交接和预算耗尽。

- 操作　同账号提供两档已知余量、未知上限、失效记录、倒计时归零与 429 事件。再切换账号并生成超过 200 个事件的历史。
- 通过条件　只取当前账号可比较且有效的最低余量。未知、过期、失败有明确说明。压缩摘要和最近完整轮次不遗漏，无零秒刷新风暴。

- [16-interaction-lifecycle.spec.ts](../../../e2e/fullstack/16-interaction-lifecycle.spec.ts)
- [31-schedules.spec.ts](../../../e2e/fullstack/31-schedules.spec.ts)
- [47-usage-ledger.spec.ts](../../../e2e/fullstack/47-usage-ledger.spec.ts)
- [82-host-continuity.spec.ts](../../../e2e/fullstack/82-host-continuity.spec.ts)
- [83-api-context.spec.ts](../../../e2e/fullstack/83-api-context.spec.ts)
- [85-handoff.spec.ts](../../../e2e/fullstack/85-handoff.spec.ts)
- [quota.logic.test.ts](../../../apps/web/src/components/ui/quota.logic.test.ts)
- [quotaClock.logic.test.ts](../../../apps/web/src/components/workspaces/quotaClock.logic.test.ts)
- [usage_analytics_entries_and_summarize_title_enforce_three_way_access_and_utility_config](../../../apps/proverd/src/rpc_tests.rs#L1616)

<a id="v23"></a>

## V23　终端控制权

**本地验证**　真实双终端控制、观察、拒绝输入和调整尺寸、接管、退出、断连重开。测试 SSH 测试服务器的指纹、交互与 EOF 清理。

- 操作　两个终端用本地回显程序记录各自输入，A 控制，B 观察、接管再降级。切标签、断线和重新打开。
- 通过条件　观察不写、不改尺寸。旧控制代次不再生效。关闭视图不停止进程，显式终止后未固定标签自动退出。

- [22-terminal-control.spec.ts](../../../e2e/fullstack/22-terminal-control.spec.ts)
- [32-ssh.spec.ts](../../../e2e/fullstack/32-ssh.spec.ts)
- [46-terminal-keys.spec.ts](../../../e2e/fullstack/46-terminal-keys.spec.ts)
- [54-terminal-lifetime.spec.ts](../../../e2e/fullstack/54-terminal-lifetime.spec.ts)

<a id="v24"></a>

## V24　工具页与引擎

**本地验证**　从每轮变动进入文件审查。代码、CSV、Excel、浏览器、端口与真实计划按资源复用。XLSX 公式锁定，压缩后超限或损坏只能下载或另存，关闭预览与停止运行分开。

- 操作　从改动卡打开具体文件，切换代码、CSV、Excel、浏览器、端口和计划。重开同对象，卸载视图，停止独立浏览器工作。
- 通过条件　重复打开聚焦已开页。关闭最后一项收起右栏。计划只来自真实产物。卸载和停止效果独立。

- [05-documents-revision-and-browser.spec.ts](../../../e2e/fullstack/05-documents-revision-and-browser.spec.ts)
- [16-interaction-lifecycle.spec.ts](../../../e2e/fullstack/16-interaction-lifecycle.spec.ts)
- [21-inline-review.spec.ts](../../../e2e/fullstack/21-inline-review.spec.ts)
- [23-browser-session.spec.ts](../../../e2e/fullstack/23-browser-session.spec.ts)
- [33-ports.spec.ts](../../../e2e/fullstack/33-ports.spec.ts)
- [59-workspace-tabs.spec.ts](../../../e2e/fullstack/59-workspace-tabs.spec.ts)
- [64-hunk-review.spec.ts](../../../e2e/fullstack/64-hunk-review.spec.ts)
- [67-diff-window.spec.ts](../../../e2e/fullstack/67-diff-window.spec.ts)
- [88-workbook.spec.ts](../../../e2e/fullstack/88-workbook.spec.ts)
- [workbookBudget.logic.test.ts](../../../apps/web/src/components/documents/workbookBudget.logic.test.ts)

<a id="v25"></a>

## V25　跨端草稿

**本地验证**　授权、未授权、撤权、编辑变化与容量用尽。多窗口各自保留草稿和接收方，另一台设备更改模型须重新确认。验证工作表单元格和 BI 契约服务，使用临时数据。还覆盖无项目草稿和两个窗口同时撰写首条消息。

- 操作　A 授权 B，未授权 C。多端修改同一聊天草稿或 BI 表单，附件未传，离线撤权。草稿暂存达到容量边界。
- 通过条件　无权设备不见私有数据，附件仅有占位。冲突保留双份，本机原作未丢。授权撤销后不能继续同步旧许可。

- [24-draft-stash.spec.ts](../../../e2e/fullstack/24-draft-stash.spec.ts)
- [25-continuity.spec.ts](../../../e2e/fullstack/25-continuity.spec.ts)
- [38-snapshot-races.spec.ts](../../../e2e/fullstack/38-snapshot-races.spec.ts)
- [74-window-drafts.spec.ts](../../../e2e/fullstack/74-window-drafts.spec.ts)
- [76-rover-workspace.spec.ts](../../../e2e/fullstack/76-rover-workspace.spec.ts)
- [89-storage-recovery.spec.ts](../../../e2e/fullstack/89-storage-recovery.spec.ts)
- [board.spec.ts](../../../e2e/bi/board.spec.ts)
- [116-unassigned-drafts.spec.ts](../../../e2e/fullstack/116-unassigned-drafts.spec.ts)
- [threadDrafts.test.ts](../../../apps/web/src/store/threadDrafts.test.ts)
- [119-starter-focus.spec.ts](../../../e2e/fullstack/119-starter-focus.spec.ts)
- [starter.ts](../../../apps/web/src/shortcuts/starter.ts)

<a id="v26"></a>

## V26　提醒、返回与语音

**本地验证**　双主机请求跳转及草稿往返，桌面和模拟器通知、禁用权限、失效处理和确定性测试转写。锁定状态与消息重发另见 V41。

- 操作　主机 A 有活动草稿，主机 B 产生相同编号请求。前台、锁屏、通知关闭和离线下分别打开。使用测试转写内容。
- 通过条件　系统通知无问题正文、命令和路径。操作回到原请求，语音先入目标草稿，返回原页面恢复位置。

- [26-dictation.spec.ts](../../../e2e/fullstack/26-dictation.spec.ts)
- [27-notices.spec.ts](../../../e2e/fullstack/27-notices.spec.ts)
- [75-sidebar-inbox.spec.ts](../../../e2e/fullstack/75-sidebar-inbox.spec.ts)
- [82-host-continuity.spec.ts](../../../e2e/fullstack/82-host-continuity.spec.ts)
- [only_random_opaque_notice_handles_and_generic_text](../../../apps/native/src-tauri/src/commands.rs#L332)
- [push.test.ts](../../../apps/web/test/push.test.ts)
- [smoke-android.py](../../../scripts/smoke-android.py)

<a id="v27"></a>

## V27　插件分发

**本地验证**　使用临时密钥离线构造。验证签名、API、路径、发布者、重复贡献、未知权限和停用，拒绝第三方原生代码。

- 操作　离线安装声明式包和隔离界面包，加入不可识别权限、重复贡献、兼容性错误、损坏包、越界路径、来源失效等负例。
- 通过条件　只有通过校验的版本可激活。第三方原生服务被拒。停用停止新请求，不删除数据。宿主进程仍可用。

- [28-plugins.spec.ts](../../../e2e/fullstack/28-plugins.spec.ts)
- [signed_fixture_is_data_only_and_every_manifest_field_is_required](../../../crates/rover-platform/src/package.rs#L367)
- [a_signature_cannot_grant_native_execution_upgrade_privileges_or_ambiguous_assets](../../../crates/rover-platform/src/package.rs#L386)
- [offline.test.mjs](../../../packages/extension-api/offline.test.mjs)
- [bi-release.test.mjs](../../../apps/native/bi-release.test.mjs)

<a id="v28"></a>

## V28　插件更新

**本地验证**　租约存续时拒绝替换，显式关闭后新包默认停用。旧草稿按摘要和窗口隔离。未知格式原样保留并阻止写入。第三方模板仅复制到未发布工作流草稿，不形成隐式执行绑定。

- 操作　更新时有未保存表单、活动执行和绑定自动化。切换版本失败，再尝试旧版读取新格式。
- 通过条件　活动版本有租约时保留，扩权须重审。恢复老版本不覆盖新数据。不兼容时只读或转恢复页。

- [28-plugins.spec.ts](../../../e2e/fullstack/28-plugins.spec.ts)
- [p0_07_binary_upgrade_relocation_and_rollback_preserve_stable_plugin_data](../../../crates/rover-platform/src/service.rs#L1451)
- [p0_07_legacy_migration_dataset_isolation_dual_app_and_newer_binding_guard](../../../crates/rover-platform/src/service.rs#L1736)
- [persistent.test.ts](../../../apps/web/src/store/persistent.test.ts)
- [plugin.logic.test.ts](../../../apps/web/src/components/plugins/plugin.logic.test.ts)

<a id="v29"></a>

## V29　工具路由与取消

**本地验证**　验证完整 ID 的服务解析、协议字段、审批期间替换、崩溃、超时、撤销、版本留存与独立服务清理。虚拟时钟验证声明的执行时限。反向 MCP 拒绝畸形和超长消息。

- 操作　完整工具 ID 指向多段服务名。模拟超时、审批后替换服务、撤销执行、缺字段和服务退出。对比各入口的调用记录。
- 通过条件　同一服务、方法、冻结上下文与授权上限。失败可解释且不重复执行。关闭服务不牵连其他插件或会话。

- [registered_bi_tool_uses_the_same_55_second_deadline_and_method_without_retry](../../../crates/rover-platform/src/service/deadline_tests.rs#L9)
- [verified_service_pool_isolation_crash_recovery_timeout_and_mcp](../../../crates/rover-platform/src/service.rs#L1283)
- [registry_schema_validation_and_bi_harness_isolation](../../../crates/rover-platform/src/service.rs#L1135)
- [board.spec.ts](../../../e2e/bi/board.spec.ts)
- [weekly.spec.ts](../../../e2e/bi/weekly.spec.ts)
- [109-tool-catalog.spec.ts](../../../e2e/fullstack/109-tool-catalog.spec.ts)
- [82-host-continuity.spec.ts](../../../e2e/fullstack/82-host-continuity.spec.ts)
- [mcp_server.rs](../../../crates/rover-agent/src/mcp_server.rs)

<a id="v30"></a>

## V30　文档分支

**本地验证**　同名看板用文档 ID 区分，SQL 两窗口竞争写入与延迟通知都保留独立草稿，恢复成新页且不自动执行。核对保存途中续写、历史失效、宽屏锁定与另一设备独立。

- 操作　两张同名看板、两个 SQL 页各自未保存。保存 A 途中再编辑，打开历史链接并锁定布局，切换到另一设备。
- 通过条件　旧回执不能清新稿，历史不跳最新版。布局只在本机变化。崩溃恢复可选取原稿。

- [board.spec.ts](../../../e2e/bi/board.spec.ts)
- [bi-drafts.logic.test.ts](../../../apps/web/src/platform/bi-drafts.logic.test.ts)
- [runtime.test.ts](../../../apps/web/src/platform/runtime.test.ts)
- [panelWidth.logic.test.ts](../../../apps/web/src/components/layout/panelWidth.logic.test.ts)
- [74-window-drafts.spec.ts](../../../e2e/fullstack/74-window-drafts.spec.ts)

<a id="v31"></a>

## V31　组合采纳

**本地验证**　验证片段组合、独立第三会话、同一提交的另一分支、后续暂存、拒绝远程恢复与重放。临时目录中强制中断多文件写入，重启后预览只包含已写部分。

- 操作　A 只改实现，B 增加测试，两个候选各含不需要的变化。按片段组合，修改选择、换目标、引入冲突，指定新分支。
- 通过条件　组合副本只含所选增量，验证跟随组合版本。冲突不能应用。评分缺失不等于零，原候选可继续查看。

- [29-delivery.spec.ts](../../../e2e/fullstack/29-delivery.spec.ts)
- [delivery_tests.rs](../../../crates/rover-git/src/delivery/delivery_tests.rs)
- [preview_expires_and_requires_the_same_host_generation](../../../apps/proverd/src/delivery_rpc.rs#L549)

<a id="v32"></a>

## V32　BI 受控调用

**本地验证**　整板打开仅限本机界面或获授权工作流。模型不能挑任意路径。可按明确选区读取或改标题，两个引用须指定其中一个。查询与数据送出分别审批。

- 操作　模拟助手请求打开、查询、选择和修改标题，分别测无选区、过期选区、两个引用、只读设备和拒绝写入。
- 通过条件　仅准确且有效的单个授权目标送入指定工具。多引用的文档顺序保留。错误不扩大到整个项目。

- [board.spec.ts](../../../e2e/bi/board.spec.ts)
- [model_queries_require_the_same_read_scope_as_the_editor](../../../crates/rover-agent/src/manager/extensions.rs#L1282)
- [two_boards_require_an_explicit_frozen_target](../../../crates/rover-agent/src/manager/extensions.rs#L1173)

<a id="v33"></a>

## V33　BI 官方服务

**外部依赖**　缺少经认可的 Windows、macOS 和 Linux BI 服务包、发布者及各平台签名记录。离线替身覆盖导入、版本、草稿与静态导出，签名验证用不可执行测试字节。三平台正式验收均未签收。

- 操作　在三种桌面系统分别用可信版本加载临时 CSV、创建或打开看板、编辑、审查、保存、关闭重开、导出、升级再恢复。
- 通过条件　服务与包的版本和平台可追溯。拒绝导出无文件。批准导出仅一个新 HTML，不能覆盖同名。缺真实包记受阻。

- [board.spec.ts](../../../e2e/bi/board.spec.ts)
- [bi-release.test.mjs](../../../apps/native/bi-release.test.mjs)
- [bi-pins.json](../../../products/prism-rover/bi-pins.json)
- [bi-product.mjs](../../../scripts/bi-product.mjs)

<a id="v34"></a>

## V34　BI 组合

**本地验证**　缺少 channel_id 时定位拒绝。补齐后核对 88、51、37 并检验每行。口径变化单独授权，目标变化使旧预览失效。

- 操作　公共基线 v7，A 的趋势加 B 的筛选。先缺 channel_id，再补映射，改口径，最后让目标推进一版。
- 通过条件　缺失字段定位准确，不能应用。补齐后验证全量 88、线上 51 和门店 37。口径变化另确认，过期预览失效。

- [board.spec.ts](../../../e2e/bi/board.spec.ts)
- [requires_compatible_definitions_and_transitive_filters](../../../crates/rover-agent/src/manager/extensions/compose.rs#L704)
- [compare_every_row_not_just_sum_or_order](../../../crates/rover-agent/src/manager/extensions/compose.rs#L734)

<a id="v35"></a>

## V35　定义与试运行

**本地验证**　列表和画布保留同一草稿。拒绝重复信号、类型错误、保留字段、环与越权命令。交互预览无模型调用。检查整金额边界与预览失效。

- 操作　用列表和画布表达同一流程。加入丢失字段、循环、类型不符、互斥选择及无权限脚本。
- 通过条件　两种视图产生同一版本内容。非法定义不发布，试跑不写文件、不调用模型，不会等待未选分支。

- [19-workflows.spec.ts](../../../e2e/fullstack/19-workflows.spec.ts)
- [30-graph.spec.ts](../../../e2e/fullstack/30-graph.spec.ts)
- [graph.logic.test.ts](../../../apps/web/src/components/automation/graph.logic.test.ts)
- [workflow.logic.test.ts](../../../apps/web/src/components/automation/workflow.logic.test.ts)
- [rpc_blocks_port_forward_ssrf_unknown_connector_repo_and_unsafe_workflow_shell](../../../apps/proverd/src/rpc_tests.rs#L642)

<a id="v36"></a>

## V36　自动化限额与授权

**本地验证**　重启后的 429 冷却、时区、编辑撤权、并发触发、超时和审批隔离。丢回执不重发，步骤事务失败无残留。等待限流或审批时切换分支均停止。

- 操作　触发并发、超时、429、时区切换、步骤重排和用户暂停。周期授权后变更接收者，再模拟服务已做写入但客户端超时。
- 通过条件　并发、重试、时间、轮次均受限。变更后暂停待确认，单次聊天授权不复用。写结果未知时先核实。

- [31-schedules.spec.ts](../../../e2e/fullstack/31-schedules.spec.ts)
- [53-verification.spec.ts](../../../e2e/fullstack/53-verification.spec.ts)
- [60-automation-authority.spec.ts](../../../e2e/fullstack/60-automation-authority.spec.ts)
- [61-triggers.spec.ts](../../../e2e/fullstack/61-triggers.spec.ts)
- [69-schedule-receipts.spec.ts](../../../e2e/fullstack/69-schedule-receipts.spec.ts)
- [78-checkout-bindings.spec.ts](../../../e2e/fullstack/78-checkout-bindings.spec.ts)
- [90-trigger-validation.spec.ts](../../../e2e/fullstack/90-trigger-validation.spec.ts)
- [95-workflow-artifacts.spec.ts](../../../e2e/fullstack/95-workflow-artifacts.spec.ts)
- [99-workflow-start.spec.ts](../../../e2e/fullstack/99-workflow-start.spec.ts)
- [weekly.spec.ts](../../../e2e/bi/weekly.spec.ts)
- [scheduled_receipt_is_durable_and_never_shared_with_manual_execution](../../../crates/rover-orchestrator/src/workflows/graph.rs#L629)
- [stale_or_partial_workflow_journals_do_not_repeat_side_effects](../../../crates/rover-orchestrator/src/workflows.rs#L1052)

<a id="v37"></a>

## V37　周报全链路

**本地验证**　预览和主机调度分别使用 100→97、100→90、0→88、100→88。前三种零模型调用，第四种一次，核对指令、channel 和 sales。导出另问，拒绝无产物，重复及异常回执不二次写入。BI 服务与模型使用离线替身。

- 操作　使用 100→97、100→90、100→88、0→88 四组输入。对超过阈值的一组测试拒绝、允许、重复批准和导出中断。
- 通过条件　本地正常与临界样例模型零调用。异常仅允许后一次受限调用，缺基线提示。重连不重复导出或确认下一条。

- [30-graph.spec.ts](../../../e2e/fullstack/30-graph.spec.ts)
- [weekly.spec.ts](../../../e2e/bi/weekly.spec.ts)
- [100-workflow-inbox.spec.ts](../../../e2e/fullstack/100-workflow-inbox.spec.ts)
- [smoke-android.py](../../../scripts/smoke-android.py)

<a id="v38"></a>

## V38　Linux 原生链路

**本地验证**　Linux 真实 WebKitGTK 验证实例复用、私有 Secret Service 跨窗口读写与失联、正确和错误 WSS 指纹、对端身份与退出清理。RTC 走独立回环测试。覆盖配对入口首次可用、解码邀请、重新连接和撤权。

- 操作　真实窗口启动、并发启动、重复打开、存储读写删除、正确与错误证书、无密钥服务、离线和驱动退出。
- 通过条件　封装的 proverd 只启动一次，身份检查和安全存储独立出证据。错误拒绝，后台工作保留。

- [native_shell.py](../../../e2e/desktop/native_shell.py)
- [smoke-desktop.py](../../../scripts/smoke-desktop.py)
- [smoke-rtc.py](../../../scripts/smoke-rtc.py)
- [native-isolation.test.mjs](../../../scripts/native-isolation.test.mjs)
- [smoke-deb.sh](../../../scripts/smoke-deb.sh)
- [smoke-appimage.sh](../../../scripts/smoke-appimage.sh)
- [native_pinned_wss_accepts_only_original_identity](../../../apps/native/src-tauri/src/transport.rs#L997)
- [HostDevices.tsx](../../../apps/web/src/components/modals/HostDevices.tsx)

<a id="v39"></a>

## V39　托盘与跨平台安装

**部分验证**　Linux 在私有总线验证 GTK 托盘动作、无托盘时的关闭保护、KWin 下的最大化与恢复。Windows NSIS、两个架构的 DMG 未在对应系统运行，签名、实际菜单与交互尚未确认。

- 操作　Linux 有无托盘服务两组，Windows 安装和 macOS 两架构挂载后分别打开。验证菜单、最大化、关闭、恢复与退出。
- 通过条件　隐藏后的窗口一定可找回，活动工作被保护。安装、处理原生菜单和签名状态独立记录，不用网页截图冒充。

- [native_shell.py](../../../e2e/desktop/native_shell.py)
- [smoke-appimage.sh](../../../scripts/smoke-appimage.sh)
- [smoke-deb.sh](../../../scripts/smoke-deb.sh)
- [release.yml](../../../.github/workflows/release.yml)

<a id="v40"></a>

## V40　手机工作台

**本地验证**　已安装 APK 连接隔离主机。抽屉、软键盘、重编、访谈、待办、文件审查、BI 展示、双终端与旋转分两条路线验证。模型与 BI 数据为本地测试输入。

- 操作　APK 配对本地主机。抽屉、输入、普通对话、/grill-me 跳过再问、吸顶审批、文件审查、BI 筛选、两个终端和旋转。
- 通过条件　抽屉与软键盘不遮挡操作。回显字节只到目标终端，拒绝或降级后立即失去控制，聊天与审查状态一致。

- [android-back-test.py](../../../scripts/android-back-test.py)
- [smoke-android.py](../../../scripts/smoke-android.py)
- [offline_chat.py](../../../e2e/android/offline_chat.py)
- [22-terminal-control.spec.ts](../../../e2e/fullstack/22-terminal-control.spec.ts)
- [54-terminal-lifetime.spec.ts](../../../e2e/fullstack/54-terminal-lifetime.spec.ts)
- [70-shared-chart.spec.ts](../../../e2e/fullstack/70-shared-chart.spec.ts)
- [71-mobile-drawer.spec.ts](../../../e2e/fullstack/71-mobile-drawer.spec.ts)
- [98-workbench-size.spec.ts](../../../e2e/fullstack/98-workbench-size.spec.ts)

<a id="v41"></a>

## V41　盲唤醒

**本地验证**　错误证书不能创建配对。重复提醒只出现一次，离线或撤销后不显示新请求详情。权限关闭时手动进入可拒绝，已处理事件重放与注销后无新提醒。

- 操作　本地测试分发器发两次同一提醒。另测权限关闭、应用后台、进程重建、主机离线、撤权、错误指纹和注销。
- 通过条件　提醒去重。业务详情只能由重新认证后的直连返回。无效请求不产生新决定。失败后可手动重试，无真实推送服务依赖。

- [smoke-android.py](../../../scripts/smoke-android.py)
- [smoke-android-vault.sh](../../../scripts/smoke-android-vault.sh)
- [Distributor.java](../../../e2e/android/Distributor.java)
- [27-notices.spec.ts](../../../e2e/fullstack/27-notices.spec.ts)

<a id="v42"></a>

## V42　压力和长会话

**本地验证**　真实 Chromium 与临时主机分项记录延迟、锚点、资源变化、断流和终端隔离。独立验证浏览器辅助进程和主机句柄回收。同一页面额外装卸大对话六次。单独验证拖动中断、异指释放与离开会话后的监听器，搜索使用已配对的工具结果。

- 操作　使用相同硬件和冻结数据进行 1 万事件加载、连续增量、滚动、双终端、一条慢连接和重复切标签。记录资源使用与交互延迟。
- 通过条件　用户阅读锚点不漂移。慢客户端不拖住快客户端。稳定后订阅、句柄、内存、进程数无持续增长。

- [timeline-stress.mjs](../../../scripts/timeline-stress.mjs)
- [cycles.spec.ts](../../../e2e/perf/cycles.spec.ts)
- [power.spec.ts](../../../e2e/perf/power.spec.ts)
- [engine-automation.mjs](../../../scripts/engine-automation.mjs)
- [stalled_virtual_peer_is_closed_and_catches_up_without_blocking_its_sibling](../../../crates/rover-net/src/server.rs#L2098)
- [22-terminal-control.spec.ts](../../../e2e/fullstack/22-terminal-control.spec.ts)
- [54-terminal-lifetime.spec.ts](../../../e2e/fullstack/54-terminal-lifetime.spec.ts)
- [58-reading-return.spec.ts](../../../e2e/fullstack/58-reading-return.spec.ts)
- [120-timeline-lifetime.spec.ts](../../../e2e/fullstack/120-timeline-lifetime.spec.ts)
- [activityRuns.logic.test.ts](../../../apps/web/src/components/canvas/activityRuns.logic.test.ts)
- [timeline.jsx](../../../e2e/perf/timeline.jsx)
- [performance.md](../../../docs/prismrover-implementation/review/performance.md)
- [cycles.csv](../../../docs/prismrover-implementation/review/cycles.csv)
- [resources.csv](../../../docs/prismrover-implementation/review/resources.csv)

<a id="v43"></a>

## V43　升级排空

**本地验证**　三组升级验证同时等待的候选进程、交互终端、未决问题和审批。另用两构建号验证待核实导出不重放，升级后文件字节及调用次数不变，人工核实完成。

- 操作　旧主机有运行任务、PTY、审批和待核实导出。新版本启动、抢占失败、用户重开、旧工作自然完成后再切换。
- 通过条件　同一时刻一个写入者，任务不中断、不重复，失败时继续原服务或明确只读阻塞。测试资源最终释放。

- [upgrade-engine.mjs](../../../scripts/upgrade-engine.mjs)
- [weekly.spec.ts](../../../e2e/bi/weekly.spec.ts)
- [proverd.ts](../../../e2e/fixtures/proverd.ts)
- [upgrade_handshake_uses_only_an_authorization_header](../../../apps/proverd/src/upgrade.rs#L332)
- [legacy_blocked_requires_live_waiter_checks_and_unknown_activity_fails_closed](../../../apps/proverd/src/upgrade.rs#L385)

<a id="v44"></a>

## V44　发布前复核

**本地验证**　复核范围、测试命令、制品和不可签收项。结论为暂不放行四端正式版。

- 操作　逐项核对协议、授权、迁移、平台可用性、安装包清单、复现与反例、已修复和未验证项。
- 通过条件　禁止目录无新增改动。构建与测试对同一校验版本，受阻项明确标记。仅给出是否可放行的结论，无自动发布。

- [README.md](../../../docs/prismrover-implementation/review/README.md)
- [bi-release.md](../../../docs/prismrover-implementation/review/bi-release.md)
- [ci.yml](../../../.github/workflows/ci.yml)
- [release.yml](../../../.github/workflows/release.yml)
- [verification.md](../../../docs/prismrover-implementation/review/verification.md)
- [checks.csv](../../../docs/prismrover-implementation/review/checks.csv)
