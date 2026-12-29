# PrismRover 的助手工具

在 **Rover → 上下文中心 → 浏览技能与工具** 中按名字、用途或项目搜索。用「只读模式」查看规划和访谈允许使用的工具，用「主机审批」查看必须回到主机处理的长期授权。点「管理」可进入 Skills 与 MCP 设置。这个页面列出主机能提供的能力，助手每一轮实际收到的清单还取决于适配器、角色、工作区和临时授权。

- 内置 API 执行回合通常公布 **34** 个工具。主机把同一份定义转换给 OpenAI 兼容、Anthropic 和 Gemini API，保留每次调用的关联 ID。单轮最多 12 步、48 次工具调用，单批最多 16 次。额度、策略和取消仍可使回合提前结束。
- `prover mcp` 通过标准输入输出提供 **31** 个基础工具，其中 **29** 个也在 API 目录。Codex、Claude Code 和支持反向 MCP 的 ACP 助手还要实际接入这座桥。Pi RPC 和普通 CLI 自行管理工具。外部助手的文件、Shell 等原生工具不计入这些数字。
- 有效协作会话可再加入 **7** 个 Swarm 工具。符合条件的 API 消息带有按需引用时，主机只在该轮增加 **1** 个读取工具。以上共 **44** 个不同的工具名。
- 托管的外部 MCP 服务、BI 等扩展随当前主机和会话动态变化。模型并非直接拿到所有已安装的服务。连接中断、命令未就绪、旧主机或角色不支持时，以本轮实际公布的工具为准。

## 调用矩阵

「两者」指 API 及 `prover mcp`。「只读」列的「是」只表示进入只读许可名单，仍要满足该行的所有条件。列为「否」的操作只允许在执行回合请求，具体由主机策略裁决。临时授权、桌面控制和主机专属操作还有独立校验。

| 工具 | 接口 | 只读 | 用途和限制 |
| --- | --- | --- | --- |
| `read_file` | API | 是 | 按相对路径和行号读取工作区文本 |
| `list_dir` | API | 是 | 浏览工作区目录 |
| `grep_search` | API | 是 | 在工作区搜索文本 |
| `edit_file` | API | 否 | 新建、替换或写入文本 |
| `run_shell` | API | 否 | 执行终端命令，受执行策略和超时限制 |
| `read_conversation_selection` | API | 是 | 只按本轮用户勾选的片段读取，每次最多 8 条消息，每轮最多 8 次读取 |
| `ask_user_question` | 两者 | 是 | 单独发起结构化提问，跳过或回复都不会授予执行权限 |
| `request_approval` | MCP | 否 | 请求人工审批，不能把普通文本当成批准 |
| `read_diff_comments` | 两者 | 是 | 读取当前会话最近已提交的行级审查意见 |
| `read_repo_memory` | 两者 | 是 | 根据项目及路径筛选已启用记忆 |
| `create_checkpoint` | 两者 | 否 | 在 Git 工作树创建隐藏快照，排除共享目录 |
| `open_preview` | 两者 | 否 | 登记当前工作区的本机预览，默认不向配对设备分享 |
| `browser_read` | 两者 | 是 | 读取用户向当前会话共享的浏览器页面 |
| `browser_use` | 两者 | 否 | 控制共享网页，操作需要当前页面控制授权 |
| `computer_use` | 两者 | 否 | 使用主机明确开放的桌面或窗口能力，按平台和授权限制动作 |
| `rover_workbench_overview` | 两者 | 是 | 普通会话查看本项目，专用 Rover 会话可汇总主机 |
| `rover_list_context` | 两者 | 是 | 普通会话读取本项目已启用记忆，专用 Rover 会话可读取主机上下文中心 |
| `rover_search_threads` | 两者 | 是 | 按范围查找可见会话，不因组织分组扩大读取范围 |
| `rover_save_memory` | 两者 | 否 | 仅专用 Rover 会话可按用户明确要求保存全局记忆，更新需要原版本 |
| `rover_create_schedule` | 两者 | 否 | 为选定项目创建 UTC 定时触发器，必须由主机批准 |
| `rover_upsert_bot` | 两者 | 否 | 仅专用 Rover 会话可创建或修改助手，必须由主机批准 |
| `rover_dispatch_worker` | 两者 | 否 | 将任务派到明确选定的项目，普通会话绑定本项目 |
| `rover_skill_list` | 两者 | 是 | 查看启用的托管技能 |
| `rover_skill_read` | 两者 | 是 | 读取托管技能内容和已验证的附属文件 |
| `rover_skill_install` | 两者 | 否 | 仅项目内、受限的内联新增 |
| `rover_skill_remove` | 两者 | 否 | 仅删除允许由助手移除的项目技能 |
| `rover_mcp_list` | 两者 | 是 | 查看本作用域可用服务的公开元数据 |
| `rover_mcp_install` | 两者 | 否 | 提交停用的项目服务提案，主机检查后启用 |
| `rover_mcp_remove` | 两者 | 否 | 移除允许由助手撤回的项目服务提案 |
| `rover_mcp_call` | 两者 | 否 | 调用已向模型发布的工具，重新校验参数、来源、策略和服务版本 |
| `agent_list_available` | 两者 | 是 | 查询可委派的助手 |
| `agent_invoke` | 两者 | 否 | 发起委派，确定工作区、角色与任务 |
| `agent_send_message` | 两者 | 否 | 向授权的子 Agent 补充信息 |
| `agent_status` | 两者 | 是 | 查看委派进展和结果摘要 |
| `agent_wait` | 两者 | 是 | 等待子任务，等待超时不等同于取消 |
| `agent_cancel` | 两者 | 否 | 取消指定委派和对应下级任务 |
| `spawn_worktree_worker` | MCP | 否 | 为并行任务派发工作树助手 |
| `swarm_board_read` | 两者 | 是 | 协作成员读取看板 |
| `swarm_board_post` | 两者 | 否 | 协作成员发布消息 |
| `swarm_task_list` | 两者 | 是 | 查看协作任务 |
| `swarm_task_claim` | 两者 | 否 | 领取协作任务 |
| `swarm_task_update` | 两者 | 否 | 更新协作任务状态 |
| `swarm_spawn_member` | 两者 | 否 | 在许可范围新增协作成员 |
| `swarm_request_merge` | 两者 | 否 | 发起成果合并请求，等待确认 |

## 哪些工具在聊天时可用

1. **普通 API**。主机装配工作区与内置工具，再按回合策略过滤。只读回合会排除写入、命令、派发、动态扩展和任意外部服务调用。持有会话片段读取授权时，读取工具可用于规划。
2. **反向 MCP**。`tools/list` 中的主机工具会按只读策略过滤。只读桥不附加动态列表，包括动态协作工具。正常执行时额外的 `mcp__…` 名称来自已发布的 MCP 服务。`readOnlyHint` 仅作展示，不能跳过主机执行许可。只提供专业角色扩展的 `role-mcp` 桥不公布通用内置工具。
3. **模板和技能**。`$` 插入技能引用，`:` 将支持展开的技能或扩展模板变成可编辑的正文。技能是给助手看的说明，服务调用需要另行授权。置顶或隐藏菜单项只改变当前设备的展示。
4. **插件**。声明式 SDK 包可贡献提示词和停用的流程草稿。可信产品模块还可以提供专业工具。工具在 UI、模型、流程三个入口分别登记。BI 的看板操作需要相应服务和可信发布记录，聊天授权不会自动转给工作流。
5. **多设备**。配对设备不能管理本机凭据或自行持久化权限。控制设备可处理普通单次审批。主机专属审批应在原主机处理。回答问题、切换助手、选中同一分组或打开旧记录都不会自动增加权限。

## 维护与验收

- [工具定义合并](../crates/rover-agent/src/tool_catalog.rs)使用 [API 运行时](../crates/rover-agent/src/sandbox_tools.rs)、[引用读取](../crates/rover-agent/src/providers.rs)及 [MCP 服务](../crates/rover-agent/src/mcp_server.rs)的实际定义。`rover.contextHub` 返回工具名称、用途、接口、作用域、只读许可和主机审批提示。后端始终独立执行授权。
- [目录与技能回归](../e2e/fullstack/109-tool-catalog.spec.ts)校验普通请求、动态条件、过滤、窄屏、同名项目技能、菜单热更新和路径边界。[跨主机回归](../e2e/fullstack/82-host-continuity.spec.ts)故意延迟原主机响应，确认切换后目录不串用。
- 继续阅读[权限模型](permission-model.md)、[助手接入](agents.md)、[插件契约](extension-api.md)和 [BI 交付条件](prismrover-implementation/review/bi-release.md)。

