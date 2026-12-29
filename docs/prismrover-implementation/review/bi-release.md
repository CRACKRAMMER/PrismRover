# BI Harness 官方服务验收

[工作区验收记录](README.md) · [V33 原始条件](../07-verification.md#v33) · [插件 SDK](../../../packages/extension-api/README.md)

**放行状态为受阻。** [信任表](../../../products/prism-rover/bi-pins.json) 尚未登记发布者和目标平台。普通 PrismRover 桌面包可以工作，不会加载同目录中来历未知的服务。第三方 `.prplugin` 不得注册本地可执行文件。不能用测试替身、开发者本机安装或旧版 BI Harness 的程序代替受审发行物。

## 谁负责什么

| 组件 | 负责 | 验收边界 |
| --- | --- | --- |
| [PrismRover 宿主](../../../scripts/bi-product.mjs) | 固定 `bi.engine`、`rpc1` 与可调用方法。提供专用角色 `bi.analyst`，普通会话默认不授予 BI 工具 | 服务或模型不能增加命令、参数与权限。工作流只开放 `bi.open` 和 `bi.report` |
| [BI 界面](../../../extensions/bi/) | 看板、图表选择、导入、受限查询、组合审查、草稿与保存 | 图表引用内联，明确选择版本。修改标题只改草稿。用户决定数据可否发往模型 |
| [宿主服务管理](../../../crates/rover-platform/src/service.rs) | 可执行文件核验、项目数据集绑定、进程租约、超时与关闭 | 进程版本可替换。项目与数据集标识不能由进程路径决定 |
| 官方服务供应方 | 各平台原生服务、SQL 解析与只读执行、看板持久化、不可覆盖的报告输出和升级恢复 | 必须另验真实服务的 SQL 语义、数据格式和写入原子性。宿主输入校验仅是第一道检查 |

## 接收与构建

1. 通过独立渠道核对官方发布者和发行证明，审阅各架构最终文件的签名及大小。信任变更由源码审查批准。禁止从待验证目录导入信任根或提交私钥。
2. `publisherSpki` 为 Ed25519 公钥 SPKI DER 的小写十六进制。`targets` 以完整 Rust 目标三元组为键，值为 `version`、`bytes`、`sha256`、`signature`。版本是三段无前缀数字，大小为 1 至 268435456 字节，摘要和独立签名分别为 64 和 128 个小写十六进制字符。每个目标必须单独验证。
3. [验签入口](../../../apps/native/bi-release.mjs) 使用以下六行的 UTF-8 字节，行尾统一为 LF，最后一行也有 LF。尖括号代表占位内容。Windows 文件名含 `.exe`，其余目标使用 `bih-workbench`。

```text
PrismRover/bi.engine/rpc1/1
<target-triple>
<binary-filename>
<version>
<decimal-bytes>
<sha256>
```

4. 用同平台独立构建目录执行下列操作。`PRISM_BI_RELEASE_DIR` 只提供待验文件。未批准的目标会在编译前拒绝。离线安装依赖须预先备齐。使用干净构建目录防止与同一目标正在构建的普通版本冲突。

```sh
node --test apps/native/bi-release.test.mjs
npm --prefix apps/web run build
npm run test:bi
PRISM_BI_RELEASE_DIR="$SERVICE_DIR" npm --prefix apps/native run build:bi
npm --prefix apps/native run verify:bi -- "$TARGET_TRIPLE" "$EXTRACTED_BIN_DIR"
```

5. 在临时目录解开**最终签名与归档后的安装包**，定位与 `proverd` 同级的服务。最后一条命令仅读取，不执行服务。要求文件字节、架构声明、权限及签名一致。macOS 签名、公证或系统封装若改变服务内容，需要供应方提供匹配的最终字节和新签名，重新审核固定值。禁止关闭核验。作为记录保留目标、文件名、版本、长度、摘要、签名检查结果及安装包摘要。

## 放行前的真实环境检查

- 在 Linux、Windows、macOS 的目标架构各自验证，使用一次性 HOME、隔离密钥服务和本地回环。启动普通版确认无 BI 服务，启动选配版确认显式启用后才可用。撤销授权后工具与视图同步失效。
- 使用临时 CSV 导入，核对字段和数据集，读取、编辑、拒绝和批准保存，重启后再次打开。跨项目同名文件不得复用数据集。升级时保留原稿与未核实的导出记录。
- 核验选区、元数据、SQL 分页及字段外发各自的批准范围。检查真实服务的只读执行与限制。核验超时、强退、冲突和重复确认。导出被拒后无文件，允许后仅一个新 HTML，重试不覆盖同名文件。
- 分别记录安装、服务启动、协议握手、文件和数据变化、升级恢复、进程退出结果。任一平台未通过则拦截该平台的 BI 发行。独立版退役、旧数据删除和自动发布都不在此步骤内。

本次 [离线契约测试](../../../scripts/smoke-bi.mjs) 使用专用 Cargo 配置、临时二进制、合成数据和本地假服务。它能验证宿主、界面、权限、命令行回调及升级交接，不能证明官方服务在任一发布平台可用。
