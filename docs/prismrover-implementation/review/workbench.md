# 从一条需求到一次交付

[验收结论](README.md) · [实测场景](acceptance.md) · [快捷键映射](shortcuts.csv) · [工具清单](../../agent-tools.md)

以下为本轮可运行界面的截图。桌面和小屏布局来自 Playwright，标注 Android 的图片来自隔离模拟器。项目、模型、额度和图表数据是测试数据。图中的英文、中文及混合输入分别覆盖界面语言与内容语言。原始对照项目只读，具体参考位置见 [21 组源码对照](../09-baselines.md)。

## 1　工作区随会话切换

左栏把项目、分组和需要答复的事项放在一起。项目行的写字笔打开草稿。按 `Mod+N`、点侧栏新建、点项目行或从命令面板新建，都会等草稿就绪后再聚焦。此时切换目标或把焦点移走，先前的请求失效。没有提示词时不产生一次推理。暂时不知道放在哪个项目的草稿可稍后分配，目标已存在草稿时保留两份。

当前会话是用户正在写入的对象。分组没有自己的对话历史、权限或默认接收人。普通会话之间互不自动读取。委派产生的子项仍有发起会话。通过会话内数量或右上角总览打开子项，右栏查看进度，答复回到发起会话。提问、审批和普通草稿分别保留。图中有两条未决事项，正在查看第一条。

![工作区左侧的待办、中央会话及右侧文件树](images/overview.png)

- [工作区总览](../../../e2e/fullstack/41-workspace-overview.spec.ts) · [委派转达](../../../e2e/fullstack/42-agent-forwarding.spec.ts) · [审批状态恢复](../../../e2e/fullstack/104-decision-recovery.spec.ts)
- [无项目草稿](../../../e2e/fullstack/116-unassigned-drafts.spec.ts) · [标记完成及撤销](../../../e2e/fullstack/117-session-marks.spec.ts) · [延迟草稿锁](../../../e2e/fullstack/119-starter-focus.spec.ts)

## 2　输入、模型与引用

`@` 选择文件或会话，`/` 打开助手指令，`$` 选择技能，`:` 展开可编辑内容，`!` 执行工作台动作。`#` 加数字匹配项目中的 PR，`#` 加空格可继续写 Markdown。自定义绑定、输入法组字、终端和富文本选区优先于不适用的全局动作。可上手操作的入口见[助手指南](../../agents.md)。

切换模型时，悬停只展开候选。图中浏览的是 Analysis，仍在使用带勾的 Primary。思考强度以适配器能力为准。窄窗口优先显示模型名，打开菜单可核实完整来源。上下文占用与账号剩余额度分别展示，额度没有可靠来源时不推算余额。

![候选与已选模型相互独立](images/model-browsing.png)

| 小屏上的模型名 | 只读引用范围 |
| --- | --- |
| <img src="images/short-model.png" width="285" alt="隐藏配置前缀后完整显示短模型名"> | <img src="images/cross-host-390.png" width="346" alt="跨主机只选择一条答复"> |

跨会话按需读取限制在显式选择的范围内。跨主机或无法按需读取时使用快照。用户可以检查文本、方向和接收方，选择不会把来源工作区的执行权限带过去。另一窗口切换了模型时，系统保留原稿，请求你先确认新接收方。

![草稿发往不同模型时等待确认](images/draft-destination.png)

- [模型选择和预设](../../../e2e/fullstack/44-picker-keys.spec.ts) · [窄屏与触控](../../../e2e/fullstack/98-workbench-size.spec.ts) · [额度记录](../../../e2e/fullstack/47-usage-ledger.spec.ts)
- [跨主机引用](../../../e2e/fullstack/72-host-references.spec.ts) · [多窗口草稿](../../../e2e/fullstack/74-window-drafts.spec.ts) · [撤销和发送竞争](../../../e2e/fullstack/84-withdraw-race.spec.ts)

## 3　区分执行活动、答复和产物

进度、公开的推理摘要、命令、文件、MCP 与最终答复分层显示。原生终端单独承载 PTY。图中有失败工具、成功工具和助手返回的实际计划，用户可以展开一项核对。没有计划事件就不生成计划内容。聊天叙述、压缩提示、终端重绘和交接模板不会生成计划页。

![独立的执行活动、真实计划、压缩标记与最终答复](images/codex-activity.png)

搜索取决于焦点。在聊天、差异文件、终端中分别定位。项目搜索从命中行打开文本，无需先进入编辑状态。外部 Codex、Claude Code 历史只有主机可查，先确认原工作区与目标再决定续接或复制。已导入的副本按普通会话授权。

![在项目内查内容并定位到编辑器](images/project-search.png)

| 主机查历史 | 选择继续原会话或导入副本 |
| --- | --- |
| ![历史与记忆检索](images/history-search.png) | ![按工作区确认可用的导入方式](images/import-history.png) |

- [结构化执行活动](../../../e2e/fullstack/57-codex-activity.spec.ts) · [返回阅读位置](../../../e2e/fullstack/58-reading-return.spec.ts) · [标签页](../../../e2e/fullstack/59-workspace-tabs.spec.ts)
- [历史导入](../../../e2e/fullstack/114-cli-history.spec.ts) · [项目搜索](../../../e2e/fullstack/115-project-search.spec.ts) · [差异内搜索](../../../e2e/fullstack/118-patch-search.spec.ts)

## 4　审查和交付

并行方案从一致的基线出发。可选整套、文件或变更片段，先验证组合，再应用到目标。检出目录、HEAD、索引、候选版本或验证状态变化时需要重看。写入、提交、推送和清理是独立决定。恢复时先展示反向差异，保留未触及的文件和原有暂存区。

![对照候选和已写入内容，先预览再恢复](images/restore-preview.png)

- [组合采纳与过期](../../../e2e/fullstack/29-delivery.spec.ts) · [代码片段审查](../../../e2e/fullstack/64-hunk-review.spec.ts) · [提交前复核](../../../e2e/fullstack/66-reviewed-commit.spec.ts)

## 5　按能力启用插件

工具目录按当前连接、工作区和助手能力解释可用性。对模型公布工具、准许当前调用、获准发送数据、写入磁盘各有单独检查。管理 MCP、Skills 与插件，仍遵守主机和项目作用域。

![按接口和权限筛选工作台内置工具](images/tool-directory.png)

下图是 BI 官方插件的契约验收环境。图表、技能、文件、图片在输入框中按原顺序交错排列。看板提供按图表组合，核对关联字段、口径、筛选和结果后保留为草稿。另存、模型分析、分享与整板导出需要各自的操作依据。实际发布还需要[官方服务包和签名](bi-release.md)。

![图表标签和附件按照行文顺序交给助手](images/mixed-chart-draft.png)

![对两张图表逐项验证后暂存](images/bi-verified.png)

- [插件生命周期](../../../e2e/fullstack/28-plugins.spec.ts) · [角色和工具](../../../e2e/fullstack/109-tool-catalog.spec.ts) · [BI 业务往返](../../../e2e/bi/board.spec.ts)

## 6　工作流跨端确认

先在主机创建流程。列表与画布编辑同一份定义。预览只展示可能经过的步骤、接收者及数据范围。下图汇总销售数据，超过阈值时经过审查再分析，最后回到同一个结束节点。

![周报工作流的条件、审查、汇合和路径预览](images/workflow-graph.png)

| 390 像素宽的模型发送确认 | Android 模拟器上的流程审批 |
| --- | --- |
| <img src="images/workflow-release.png" width="310" alt="发送前核对接收者和数据字段"> | <img src="images/mobile-workflow.png" width="310" alt="实际 Android 应用中的待办与返回原会话"> |

批准一步只推进对应的一次等待。锁屏通知不承载内容，点击后直连主机重新鉴权。若原会话已不可访问，不能从缓存继续答复。

- [工作流起点](../../../e2e/fullstack/99-workflow-start.spec.ts) · [多主机待办](../../../e2e/fullstack/100-workflow-inbox.spec.ts) · [授权变化](../../../e2e/fullstack/106-approval-scope.spec.ts) · [Android 交互脚本](../../../scripts/smoke-android.py)
