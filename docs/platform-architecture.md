# PrismRover Platform 架构审查与迁移边界

> 本文保留早期独立产品的历史记录。当前以 [PrismRover 插件开发指南](extension-development.md) 和 [BI 官方服务验收](prismrover-implementation/review/bi-release.md) 为准。

## 基线

2026-12-20 在实施前获取两端的 origin/main。PrismRover 为 51636bd，BI Harness 为 ce18344。两个仓库均位于 main，无本地改动。PrismDesign 参考版本 fef4f67，产品依赖继续使用已校验的 1.1.0 正式归档。新任务将 BI 产品改造提前到本次交付，保留原有数据格式、专业功能及升级回退路径。

## 复用决策

| 领域 | 当前实现和问题 | 维护位置 |
| --- | --- | --- |
| 会话、模型、审批、恢复 | Rover 的 Go Manager、SQLite 事件和设备权限已支持多端。BI 的 bih-agent 还有 compactor、任务队列、审批和模型配置。并行发送将造成重复执行 | 新产品入口使用 proverd 和工作台。保留旧产品读取既有会话，不能直接混用凭据与模型历史 |
| 项目和文件 | repo.add 自动扩大到 Git 根，worktree.list 执行 Git 统计。文件、终端、对话都引用 worktreeId。BI 文档有自己的私有缓存 | 保留旧 ID 和 RPC，项目作为根目录登记，Workspace 作为运行范围。文件夹无 Git 元数据，文件 IO 继续使用现有路径校验 |
| 工具、Skills、MCP | api_tools.go 有固定清单，Codex 支持动态工具，其他 CLI 依赖原生 MCP。bih-mcp、bih-agent/runner.rs 维护 BI 工具与参数 | 通用层维护发现、权限、上下文、超时与分发。专业操作由 BI Rust 服务实现，禁止通过适配层放开 SQL、文件或进程权限 |
| 业务上下文 | BI Studio 的 canvasStore、卡片选区、筛选条件、revision 与 subtree_revision 比仅从当前标签推断目标可靠 | 通用消息携带冻结的范围与版本。业务服务校验真实版本。排队、重试、跨文档操作不读取新的焦点 |
| 文档和视图 | Rover 的 DocumentStage 管理标签和草稿，内置编辑器按类型分支。BI 需要 BIHX ZIP、文档级 DuckDB、视图、图表、离线资源 | 宿主管理标签与导航，扩展维护专业状态。bih-page/documents.rs、manager.rs 和 bih-db/guard.rs 是数据格式及业务安全的权威实现 |
| 原生与分发 | 两套 Tauri 应用各自维护构建与服务。Rover 支持守护进程切换、远程权限和 Android | 通过独立产品配置选择编译期扩展与服务。专业服务仅在主机执行，移动设备不能启动本地服务或绕过主机授权 |

## 依赖顺序与风险

1. 先让 folder 与 git 共存，扩展工作空间必须受同样的路径边界约束。旧库向前添加字段，不重新分配 ID。连接远端时以主机、工作空间、会话共同标识上下文。
2. 定义编译期 Extension API，先验证内置功能，再接入专业消费者。宿主选择扩展，业务目录不能安装插件或指定服务二进制。第一方组件共享 React 与主题，错误边界只负责可用性，权限在主机端执行。
3. 将服务生命周期与动态工具接入同一运行时。危险动作逐次审批，服务失联不能自动重放写请求。BI 服务只处理领域请求，不再建立第二个模型会话。
4. 产品清单决定品牌、功能、存储和安装身份。平台制品锁定版本与摘要。不能以隐藏按钮替代服务端能力检查。
5. 验证 BIHX 生成、定向修改、冲突、保存、重新打开，以及旧产品回归。保留原始 BI 文档与项目，不在用户数据上运行破坏性迁移。
