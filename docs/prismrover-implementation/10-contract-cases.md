# 10　接口样例与故障用例

[实施手册](README.md) · [执行清单](06-execution.md) · [验收](07-verification.md) · [评审索引](08-findings.md)

这些示例用同一组虚构的测试标识。**当前线协议**可以与源码字段逐项对照。**提议协议**仅在双方协商支持且主机完成授权后使用。**内部记录**不能成为客户端可控字段。下列内容供 Gemini Neon 转写为隔离夹具，未对任何真实服务发送。

## 1. 先实现稳定的命令身份

<a id="c01"></a>

### C01　已有会话首次点击发送

当前 `packages/protocol/schema.ts:1960–1976` 的 `requestId` 可用作该次业务操作标识。JSON-RPC `id` 用于此次连接的请求配对。允许因网络重试更换后者，前者和原请求内容必须不变。

```json
{
  "jsonrpc": "2.0",
  "id": 41,
  "method": "thread.prompt",
  "params": {
    "requestId": "send-81",
    "expectedNodeId": "host-east",
    "expectedWorktreeId": "wt-sales",
    "threadId": "thread-a",
    "mode": "execute",
    "text": "核对销售趋势，只使用已选择的汇总。"
  }
}
```

对应成功响应的最小示例。这里的 `turn=7` 表示受理轮次，不能用于判断完成。

```json
{"jsonrpc":"2.0","id":41,"result":{"turn":7,"accepted":true}}
```

**提议内部记录。** 规范化目标和消息内容后计算摘要。设备身份、角色和授权代次来自主机。示例中的摘要仅是占位标识，实际使用仓库统一实现。原始正文和凭据不得复制到审计日志。

```json
{
  "commandId":"send-81",
  "subject":"device-b",
  "operation":"thread.prompt",
  "target":{"nodeId":"host-east","repoId":"project-sales","worktreeId":"wt-sales","threadId":"thread-a"},
  "inputDigest":"fixture-digest-81",
  "accepted":{"turn":7,"accepted":true},
  "effectId":"dispatch-81",
  "completion":"running",
  "authorizedAtEpoch":12
}
```

同一主体再次提交返回固定的受理结果。当前会话已到第 9 轮也要返回 7。能否读取操作结果按当前权限复核。新建会话时先绑定本地 draftId 和创建命令，创建成功而首发失败后保留关联，不再另建会话。新增 `command.lookup` 建议按操作键和目标返回获准信息。未找到回执不代表外部执行失败。

<a id="c02"></a>

### C02　队列和撤回

这是主机内部的队列项快照。`text` 只作投影视图，文档节点顺序由 `parts` 给出。落盘须遵循草稿与会话数据策略。

```json
{
  "id":"queue-18",
  "commandId":"enqueue-18",
  "revision":4,
  "state":"queued",
  "queueSeq":18,
  "origin":{"nodeId":"host-east","threadId":"thread-a"},
  "receiver":{"kind":"delegation","delegationId":"d2","attempt":1,"profileId":"model-local","model":"fixture-a"},
  "intent":"queue",
  "parts":[
    {"kind":"text","text":"请检查"},
    {"kind":"file","handle":"f1","revision":"r3"},
    {"kind":"text","text":"和"},
    {"kind":"reference","handle":"ref-a"},
    {"kind":"skill","id":"plan"}
  ],
  "policyEpoch":12
}
```

| 命令或事件 | 当前要求 | 结果 |
|---|---|---|
| 修改或撤回 | 精确目标、itemId、版本 4、未领取 | 成功一方产生版本 5。另一方得到最新状态，原输入可保留为草稿。 |
| 领取 | FIFO 队首、版本 4、接收方可用、无待答阻塞 | 获得排他租约和代次。UI 明确“发送中”，不再提供已撤回假象。 |
| 引用失效 | 原件、权限、接收者任一变化 | 原位置保留阻塞项，提示重新确认范围、移除引用或撤回，不能擅自换收件方。 |
| 主动中断并发送 | 原轮次已停止的真实回执 | 以独立命令发送。缺回执则等待核实。 |
| 归档或移到回收站 | 无活动任务、待决等待者、未投递项及相关租约 | 事务更新会话并禁止抢先领取。未满足则列出可处理的工作，原状态不变。 |

<a id="c03"></a>

### C03　审批、回答和自动化等待

`packages/protocol/schema.ts:2070–2078,2114–2121,2468–2474` 已区分问题、权限、工作流决定。提议保留原方法，增加精确绑定字段。示例是协商后的 `workflow.signal`。接受此形状前必须在同一变更更新三处契约和实际处理器。

```json
{
  "jsonrpc":"2.0","id":53,"method":"workflow.signal",
  "params":{
    "runId":"run-17","stepId":"export","attempt":1,
    "requestId":"approval-26","expectedRevision":2,
    "commandId":"decide-111","approved":false
  }
}
```

审批决定只接受明确的布尔值。`false` 是明确拒绝。问答使用选项 ID、文本和题号，跳过不能当成批准。不能从“当前第一条待办”反推目标。服务端读已冻结的 `runId + stepId + attempt + requestId + revision`、授权、输入摘要和有效期，一次事务内条件变更。相同命令返回原结果，另一条命令抢答显示已处理，不能重放到下一步。

**客户端相容性。** 旧 `workflow.signal` 只含运行号时无法证明用户确认的是哪一次等待。对新等待返回明确的升级提示，不从最新一步补齐。不要先在服务端忽略新字段，再让新客户端误判旧服务已提供保护。

## 2. 接续与引用

<a id="c04"></a>

### C04　只读范围与收件人

下方是提议的 `reference.grant` 参数，建立在已显示范围、用户已选择和来源主机可证明权限的条件下。收件人可能属于另一主机。示例的来源与收件人不同，需完成双方验证和数据外发确认，不能用一个主机的配对代替另一个。

```json
{
  "commandId":"grant-32",
  "source":{"nodeId":"host-west","threadId":"thread-z","revision":14},
  "selection":{"mode":"selected","eventIds":[201,204],"maxBytes":8192},
  "destination":{"nodeId":"host-east","threadId":"thread-a","intentId":"send-81","profileId":"model-local","model":"fixture-a"},
  "access":"read",
  "delivery":"onDemand",
  "fallback":"previewSnapshot"
}
```

来源主机返回限时引用句柄，不返回可复制的全局访问密钥。`intentId` 在真实轮次受理后原子绑定该轮。多次读取累计计量，限制总字节和次数。按需不受支持时改为同范围快照。范围、接收者、时效或来源变化导致原确认无效，草稿保留。无支持的安全通道时只保留待确认引用，不经协调服务发送正文。

<a id="c05"></a>

### C05　双设备编辑与过滤回放

提议的 `draft.put` 参数不允许调用方指定其他作者。身份来自连接。`baseRevision` 是最后同步的稿件版本，`localRevision` 用于匹配本机尚未确认的编辑。

```json
{
  "commandId":"draft-b-8",
  "threadId":"thread-a",
  "draftId":"draft-sales",
  "branch":"branch-b",
  "baseRevision":17,
  "localRevision":8,
  "parts":[{"kind":"text","text":"把退款单独列出"},{"kind":"attachmentPending","id":"attach-2"}]
}
```

- A 和 B 同从 17 开始，A 先提交到 18。B 要求覆盖 17 时返回冲突并让 B 保留独立版本。用户可查看差异，另存、合并或选择保留。没有明确选择不能静默覆盖。
- C 未授权，无法列举私人稿。B 调整布局不影响 A。附件未单独传输时只有占位。撤权后旧分支不能继续写。
- 事件 101、103 对 C 可见，102 仅对 A 可见。提议在 `sync.replay` 有权限过滤的版本中返回 `events=[101,103]` 对应的完整可见事件、`scannedThrough=103`、当前授权代次和继续分页标记。客户端先原子应用可见集合，再提交 103。旧连接实时事件间断时补拉可见页，不能自行猜测缺失事件不可见。
- 若授权策略连全局序号也不能展示，则使用主机签发的不透明授权游标，失效时强制重新建受权快照。不得为了保持连续性向无权端发送占位正文。

## 3. 插件与 BI 适配器

<a id="c06"></a>

### C06　第三方声明式包的建议最小清单

此示例是一个离线测试插件。安装包外层还要有宿主认可的来源、文件清单和完整性验证，写一个 publisher 字符串不能获得官方权限。`engines.rover` 示例约束宿主提供的插件 API，不能拿应用包版本代替。实施时以当前已声明的 API 兼容范围为准。

```json
{
  "manifestVersion":1,
  "id":"fixture.summary",
  "publisher":"fixture",
  "version":"1.0.0",
  "engines":{"rover":">=1.5.0 <2.0.0"},
  "surfaces":["desktop"],
  "activationEvents":["command:fixture.summary.open"],
  "requires":[],
  "permissions":[],
  "contributes":{
    "commands":[{"id":"fixture.summary.open","title":"查看摘要模板","view":"fixture.summary.page"}],
    "views":[{"id":"fixture.summary.page","kind":"declarative","asset":"views/summary.json"}]
  },
  "assets":["views/summary.json"],
  "services":[],
  "dataSchema":1
}
```

- 文件存在且内容为符合宿主模式的固定字段表单，允许打开。未声明数据访问时只能显示包内静态样本。相同 ID 来自其他来源不得接管已有安装或数据。
- 负例为声明未允许的原生服务、命令 ID 重复、权限扩张、无效版本或内容不一致。失败后服务调用为零，旧版本保持可用。
- 隔离交互测试另用 `kind=isolated`。第一条消息协商 API、实例、来源、消息序号及能力。每次调用带请求号，实例失效时终止请求并解绑通道。声明式版本不能直接升级成高权限环境。

<a id="c07"></a>

### C07　BI 注册表与服务启动

**当前字段的选摘。** `../BiHarness/platform/product.py:43–61,75–83,99–123,271–279` 定义服务和工具。以下是用于断言的投影，不能当作完整可安装的清单。`workflow` 是宿主拟加的维度，缺省拒绝。包路径、摘要、参数定义、平台条件与审批说明须从已核验包加载。

```json
{
  "service":{"id":"bi.engine","protocol":"rpc1","binary":"bih-workbench"},
  "tools":[
    {"id":"bi.query","service":"bi.engine","method":"query","permission":"bi.sql.execute","ui":true,"agent":true,"timeoutSec":55},
    {"id":"bi.selected","service":"bi.engine","method":"selected","permission":"bi.data.read","ui":false,"agent":true,"timeoutSec":55},
    {"id":"bi.patch","service":"bi.engine","method":"patch","permission":"bi.dashboard.modify","ui":false,"agent":true,"timeoutSec":55}
  ]
}
```

**启动样例。** 临时夹具替换 `<fixture-root>` 和 `<fixture-data>` 为本轮的规范化隔离目录。后者必须是该服务的当前工作目录。服务包从已核验安装位置启动，不能直接运行相邻仓库的开发构建。

```json
{
  "jsonrpc":"2.0","id":1,"method":"initialize",
  "params":{"version":1,"root":"<fixture-root>","dataDir":"<fixture-data>","workspace":"wt-sales"}
}
```

```json
{"jsonrpc":"2.0","id":1,"result":{"version":1}}
```

握手失败立即释放该实例。stdio 每行一个完整 JSON-RPC 对象。示例为方便阅读已格式化，夹具发送前压为单行。不得向 stdout 混入日志。按 `crates/rover-platform/src/service.rs:215–239,369–386` 的 rpc1 约定发 `args、context、thread`，不能把它误作 MCP 的 `tools/call`。服务的请求和结果校验见 `../BiHarness/rust/crates/bih-server/src/workbench.rs:64–91,341–375`。

<a id="c08"></a>

### C08　选择两张图表，修改其中一张

**输入文档。** 下面是建议的文档节点片段。`r7` 是示例版本。实际保存和读取只允许使用服务返回的版本字符串，不能在客户端自行加一。

```json
{
  "parts":[
    {"kind":"text","text":"请对照"},
    {"kind":"reference","handle":"chart-a","label":"产品排行"},
    {"kind":"text","text":"，只把"},
    {"kind":"reference","handle":"chart-b","label":"销售趋势"},
    {"kind":"text","text":"改名为月度销售趋势"}
  ],
  "targetHandle":"chart-b"
}
```

**经过宿主审批后的内部调用。** 主机核对句柄、项目、文档、会话、版本、筛选条件和许可后，才为单次调用生成单个 `bi.selection`。历史真实调用 ID 与模型输出的工具名均不能单独证明身份。未明确选中、同名歧义、跨主机失效、历史选区失效或子卡片只能重新选取。多个读取按各自范围逐项授权，不自动转换为批量写入。

```json
{
  "jsonrpc":"2.0","id":7,"method":"patch",
  "params":{
    "thread":"thread-a",
    "args":{"title":"月度销售趋势"},
    "context":{
      "workspaceId":"wt-sales",
      "threadId":"thread-a",
      "values":{
        "bi.selection":{
          "path":"sales.bihx",
          "documentId":"board-9",
          "revision":"r7",
          "widgetId":"trend",
          "filters":{}
        }
      }
    }
  }
}
```

```json
{"jsonrpc":"2.0","id":7,"result":{"resource":"sales.bihx","widget":"trend","dirty":true}}
```

`dirty=true` 仅说明有待保存修改。宿主重新获取目标文档与当前版本，展示差异。用户确认保存后，使用 `bi.save` 的 `path、documentId、revision`，仅另存时提供 `saveAs`。`save` 属于单独授权的宿主界面路径，不能因为 Agent 可调用 `patch` 就把 `save` 也交给它。若实际文档已变化，提供比较和另存。不得由另一路调用悄悄覆盖。依据见 `../BiHarness/platform/product.py:91–98`、`../BiHarness/rust/crates/bih-server/src/workbench.rs:254–266,283–335`。

<a id="c09"></a>

### C09　无模型本地汇总

以下请求只用于已登记的本地汇总能力。接入旧包时必须由受信适配器验证可用于无会话运行，给该定义单独授权。原生定义为 Agent 专用或服务要求真实会话的工具不能使用这个样例绕开。

```json
{
  "jsonrpc":"2.0","id":8,"method":"query",
  "params":{
    "thread":"",
    "context":null,
    "args":{"sql":"SELECT channel, SUM(amount) AS sales FROM fixture_sales GROUP BY channel ORDER BY channel","offset":0,"limit":20}
  }
}
```

测试环境预先建立两行虚构输入。本期 online 为 51，store 为 37，单位均为万元。上期另表保存 60 与 40。合计从 100 到 88，线上少 9 万，门店少 3 万，分别占总降幅的 75% 和 25%。语句必须经既有只读查询校验和资源策略，显示服务实际返回的列类型与行数，按渠道校验合计，再生成有版本的本地摘要。查询分页限制见 `../BiHarness/rust/crates/bih-server/src/workbench.rs:220–231`。模型调用计数应为零。原生服务对大结果的拒绝不能被自动拆页绕过总预算。

## 4. 自动化、审查与故障

<a id="c10"></a>

### C10　销售周报的图定义片段

下表式 JSON 是新定义的示范数据。金额以相同单位归一化后做精确比较。选择 `drop > 0.10` 时可用 `(previous - current) × 100 > previous × 10` 和精确数值类型判定，先要求上期大于零。不能用显示时四舍五入后的百分比作分支。

```json
{
  "definitionId":"weekly-sales",
  "version":3,
  "enabled":false,
  "source":"project",
  "projectBinding":{"nodeId":"host-east","repoId":"project-sales","worktreeId":"wt-sales"},
  "trigger":{"kind":"weekly","weekday":"MO","localTime":"09:00","zone":"Asia/Shanghai","missed":"skip"},
  "capabilities":["local.aggregate","local.draft","agent.review"],
  "budget":{"maxRuntimeSec":1800,"maxTurns":12,"maxConcurrency":1,"maxAttempts":1},
  "nodes":[
    {"stepId":"read","kind":"plugin_tool","tool":"bi.query","binding":"approved-summary-v1"},
    {"stepId":"draft","kind":"local_artifact","input":"read.summary"},
    {"stepId":"check","kind":"condition","metric":"drop","operator":"gt","threshold":0.10},
    {"stepId":"confirm","kind":"human_signal","action":"send_aggregate"},
    {"stepId":"explain","kind":"agent_prompt","mode":"session","profileId":"model-local","model":"fixture-a","columns":["channel","sales"]},
    {"stepId":"finish","kind":"join","policy":"selectedBranches"}
  ],
  "edges":[
    {"from":"read","to":"draft"},
    {"from":"draft","to":"check"},
    {"from":"check","on":"true","to":"confirm"},
    {"from":"check","on":"false","to":"finish"},
    {"from":"check","on":"missing","to":"finish"},
    {"from":"confirm","on":"denied","to":"finish"},
    {"from":"confirm","on":"approved","to":"explain"},
    {"from":"explain","on":"succeeded","to":"finish"}
  ]
}
```

- `approved-summary-v1` 必须绑定到真实包版本、已审核的有界查询、输出转换与上期数据源。未绑定时无法启用。列表如上只表示允许的内容申请，执行前仍要按第 05 章补足步骤超时、数据范围和全部有效预算。
- 不配置模型也可以启用只含读取与本地草稿的版本。完整版本缺模型时保留本地结果，异常分支显示缺绑定。`missing` 的终态为缺少可比数据，`denied` 为已拒绝，仅结束已选路径。两者均不能显示分析成功。
- 片段未启用导出。配置导出时另加有资格的导出动作及当次 `human_signal`。服务若要求真实会话且该运行没有会话，必须保留草稿并提示在有权限的真实会话中继续，不能虚构线程。
- 模型调用本身不能携带运行定义中的其他字段、整个表、审批正文、原始连接和通用访问票据。工具返回内容作为数据处理，不得更改执行策略。

<a id="c11"></a>

### C11　交付预览和应用

`delivery.preview` 应由主机按选中对象生成，示例为待确认投影。

```json
{
  "previewId":"preview-92",
  "revision":3,
  "base":"base-7",
  "sources":[{"id":"candidate-a","revision":8},{"id":"candidate-b","revision":5}],
  "selected":["a:query-implementation","b:regression-test"],
  "combination":"composition-77",
  "target":{"nodeId":"host-east","worktreeId":"wt-sales","revision":"dst-31"},
  "validation":{"state":"passed","combination":"composition-77","targetRevision":"dst-31"},
  "conflicts":[],
  "recoveryReady":true,
  "effects":["applySelectedDelta"]
}
```

```json
{
  "jsonrpc":"2.0","id":62,"method":"delivery.apply",
  "params":{"commandId":"apply-122","previewId":"preview-92","expectedRevision":3,"expectedTargetRevision":"dst-31"}
}
```

应用请求不能自行提供“验证通过”或客户端文件补丁覆盖预览。预览已失效、被消费或无权访问时分别给出受控响应。对同一次命令重试先查原回执，不再次应用。另选目标或更新选择新建预览。提交、推送与清理各自确认。

<a id="c12"></a>

### C12　失败结果的最小语义

保留现有 JSON-RPC 错误体系。参数无效用 `-32602`，其他业务原因放入有版本的 `error.data`，编号在实现时统一登记，不能把工具专用错误码在所有入口盲目透传。

| 建议业务原因 | 给用户的下一步 | 是否可自动重试 |
|---|---|---|
| `command_conflict` | 这次内容和原操作不一致。比较后作为新命令提交。 | 否 |
| `permission_changed` | 刷新授权，保留本人未同步内容。未获准前不展示其他设备结果。 | 仅允许重查状态 |
| `target_unavailable` | 显示原接收方，等待重连或明确改选。 | 只能重连原目标 |
| `revision_conflict` | 打开差异，保留原件及新稿。 | 否 |
| `request_resolved` | 读取这条请求的终态和实际决定。 | 不重新回答 |
| `reference_stale` | 重选来源或移除引用，显示对本次数据范围的影响。 | 可重查元数据，不放大范围 |
| `selection_required` | 列出已获准候选供选择。 | 否 |
| `incompatible_capability` | 显示缺失版本或能力，保留草稿与运行。 | 不改用权限更大的入口 |
| `effect_uncertain` | 显示待核实，按外部引用和结果版本对账。 | 不重放写动作 |
| `budget_exhausted` | 显示触及上限的步骤、冷却或允许恢复的条件。 | 到期后重新校验，不无界轮询 |

### 对照测试

C01–C03 关联 V01–V07，C04–C05 关联 V08、V09、V14、V25，C06–C09 关联 V27–V33，C10–C12 关联 V31、V34–V37、V43。每个 JSON 样例都应进入正向解析测试，并逐一删除必填字段、改变类型、修改目标版本、重放命令和收紧权限。对于只读片段先补成完整测试夹具。错误用例只允许在隔离目标中执行。
