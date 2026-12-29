# Extension API 1.5.0

[公开类型](../packages/extension-api/index.ts)是工作台和第一方扩展的契约。注册、依赖与生命周期由 [ExtensionHost](../packages/extension-host/index.ts) 管理。此接口只开放给与产品一同编译、审核的内置模块。第三方使用宿主渲染的 [数据插件 SDK](../packages/extension-api/README.md)。扩展与宿主共用 React、PrismDesign 和 DOM，错误边界不具备安全隔离能力。

## 启动与销毁

每个模块默认导出一个 `Extension`。manifest 提供唯一分层 id、name、三段 version、engines.rover、activationEvents。可指定 requires、surfaces 和 commands。版本使用精确值或同主版本下的最低版本，例如 `^1.0.0`。命名空间不允许重叠。声明不支持当前设备的模块会被跳过。

通过 onStartup、onCommand:demo.open 或 onFileType:report 激活。依赖先激活，缺失、循环、重复后缀、重复贡献或越界命名会导致失败。activate 同步注册，返回清理函数。注册中途失败、停用和卸载均逆序回收，依赖方优先停用。diagnostics() 返回版本、激活状态和错误。每个视图有独立 React 错误边界，异步事件错误应由扩展处理。

| 注册方法 | 约定 |
| --- | --- |
| commands.register | 在 manifest 声明同名命令以进入命令面板，可用 Mod+Shift+D 形式的快捷键 |
| views.register | 传入唯一 id、location、component 和可选 when(frame)。条件计算失败时隐藏 |
| documents.registerEditor | 一个或多个小写后缀，组件通过 editor 获取当前标签与保存生命周期 |
| context.register | 只处理用户在当前消息保留的同名引用，按正文顺序返回快照 |
| cleanup | 登记监听器、订阅、缓存等的释放函数 |

普通插槽包括 activity、sidebar、home、settings、status、chat 和 composer。专业文档还提供 toolbar、editor、inspector、bottom 和 contextMenu。chat 接收工具事件。宿主负责页面结构和导航。快捷键以宿主已处理事件和输入法组合状态为先。

## 范围与文档

Frame 描述 workspace、threadId、path、readOnly、language 和 surface。工作空间由 hostId 与工作空间 id 共同定位，projectId 指向根项目。Git 有主工作区和多个链接工作树，普通目录和专业空间拥有独立的主工作区。远端属性与目录类型分开。网关继续使用 worktreeId，已有客户端可以继续访问原来的项目。

Workbench 提供 open、browser、command、notify、call 和轻量 state。state 隔离到当前产品、主机、工作区与扩展，适合视图设置，禁止存入凭据。异步操作要处理切换工作区、失败和用户取消。call 的 AbortSignal 在前端检查操作有效性，不能保证已发出的写入回滚。

多窗口编辑同一表单时，可用 `await api.state.claimWriter?.(key)` 申请当前产品、工作区和扩展内的草稿写入权。返回 `null` 时为当前窗口保存独立副本。关闭视图、切换文档或组件已卸载时调用 `lease?.release?.()`。旧宿主或不支持 Web Locks 的环境可能没有释放函数。写入前始终用 `api.state.get(key)` 比较上次保存的快照，发现变化时另存副本。该锁只协调当前设备上的草稿，不能替代服务端文档版本校验。

editor.change(draft) 标记未保存，change() 清除。仅存储恢复必需的引用，实际复杂草稿由业务引擎持久化。onSave 接受另存目标，抛错时保留草稿。save 走宿主保存流程，onChange 监听文件及同源窗口通知。关闭未保存标签需要确认，discard 可执行带版本校验的放弃操作。保存端必须再次验证文档版本。当前复用宿主窗口和标签，不开放任意原生窗口权限。内置文件类型继续使用原有渲染器，可按后缀逐步迁移，避免一次替换 PDF、图片或表格的缓存和写回逻辑。

## 1.5 行内引用

调用可选的 `Workbench.reference(key, label, value)` 在当前光标处插入引用。宿主仅收集用户发送时仍保留的对象。提供器应返回单个原值或仅有 `references` 字段的对象，后者包含有序的原值数组。兼容的数组字段名还有 `items` 和 `selected`。不能替换为最新选中项、附加数据或省略选中项。保留引用时返回 `undefined` 会使校验失败。未选择的上下文不随消息自动发送。JSON 上限为 16 KiB。

```ts
ctx.context.register("demo.selection", (_frame, refs) => ({
  references: [...refs],
}))
```

旧主机若缺少 `reference`，应禁用此功能并提示升级。发送或排队前还要核对会话、工作区、角色与业务版本。切换助手或失去权限后，提示用户重新选择。

## 编辑器与展示窗口

- `compose(text, file?)` 将文字或附件加入当前会话的草稿。发送仍由用户决定。工作区、会话或编辑器状态变化会使请求失败。
- `present(title, html, read)` 返回关闭函数。产品提供受信任的独立 HTML，展示页在沙箱内以 MessageChannel 传递请求。主窗口用随机频道转发给 read。消费方必须逐项校验请求，固定文档范围并拒绝所有写入。视图销毁时关闭展示窗口。
- 产品清单的 `viewAssets` 以模块名为键，值为 HTML 文件名到单文件构建产物的映射。只使用受审查的固定构建产物。打包脚本将静态脚本摘要加入产品 CSP，不向展示页授予任意 IPC。原生端仅接受主窗口的应用命令。

## 模型工具

[Rust 注册表](../crates/rover-platform/src/lib.rs) 从受审产品装载服务与工具。`Host::execute_with_identity` 核对工具定义、调用方与参数，再进入审批及执行。UI、模型与工作流分别声明可调用的工具。工作区配置和业务响应无权添加可执行程序。接口描述包括 parameters、permission、service、method、risk、agent、ui、write 和 timeoutSec。大结果需要分页或返回相对资源路径。见[权限与消息边界](permission-model.md)。

内置 API 运行时每步生成工具清单，执行前再次核对。专业 Agent 使用所声明的工具、提示、Skills 和上下文提供者。既有编码工具继续由原沙箱实现并按产品能力过滤。MCP 接入使用预声明的 stdio 工具映射。外部 CLI 和 ACP 保留其原生模型、MCP 与审批机制，未声明支持时拒绝专业快照，不会自动注入私人上下文。
