# PrismRover 数据插件 SDK 1.5

本地包只包含声明式数据。宿主负责界面、命令、表单草稿、聚焦和审批。受信任的内置模块才使用 `index.ts` 的 React API。第三方插件不接受原生二进制、脚本、任意 HTML、IPC、自动运行、网络或文件权限。

## 离线试用

需要 Node 22 或更高。以下命令从仓库根目录运行，使用临时开发密钥。私钥只留在开发机，勿放入插件包或提交。

```sh
sdk="$PWD/packages/extension-api"
tmp="$(mktemp -d)"
node "$sdk/cli.mjs" check "$sdk/examples/summary"
node "$sdk/cli.mjs" keygen "$tmp/publisher.pem"
node "$sdk/cli.mjs" pack "$sdk/examples/summary" "$tmp/publisher.pem" "$tmp/summary.prplugin"
node "$sdk/cli.mjs" inspect "$tmp/summary.prplugin"
node --test "$sdk/offline.test.mjs"
```

在桌面设置的「插件」页选择 `summary.prplugin`。通过独立渠道核对发布者公钥的 SHA-256 指纹后，选择「安装并保持停用」。打开项目，点「仅本次」或为本项目启用。可在命令面板搜索 `Prepare a summary`。在 Sales 表单中填写要点后查看预览，插入聊天草稿或生成停用的工作流草稿。表单无法自行发送、执行或保存工作流。

选择「停用所有范围」会撤销活动视图。关闭视图后可回退到上一个已验证版本，或选择卸载。表单草稿按主机、工作树、会话、命令和包摘要隔离，卸载不会删除草稿或重置发布者绑定。项目明确禁止优先于全局启用和临时使用。

同一设备上有多个窗口编辑同一份表单时，宿主保留不同的草稿。支持 Web Locks 的环境中，正在使用的副本须先在原窗口关闭。旧 WebView 在写入前重新读取本地存储，发现内容已变化时保留当前窗口的独立副本。这个回退方式无法保证两个窗口在同一瞬间写入时互斥。

展开「其他窗口的草稿」可在当前命令和版本下手动切换。切换不会提交草稿。设置中的「本会话的表单草稿」可查看旧版纯文本，未知格式只提示保留原件，隔离预览器不会接收历史数据。

## 文件格式

- [最小可用包](examples/summary/manifest.json) 和 [表单](examples/summary/views/summary.json) 演示两种可选权限。将视图的 kind 改成 declarative 可完全由宿主渲染。isolated 使用固定的无网络沙箱文本预览器。隔离通道不可用时回到纯文本，不运行外部脚本。
- [拒绝样例](examples/invalid/manifest.json) 试图声明原生服务。执行 `node packages/extension-api/cli.mjs check packages/extension-api/examples/invalid` 应以非零状态退出。
- 规范以 `crates/rover-platform/src/package.rs` 为准。类型见 `PluginManifest` 与 `PluginPanel`。包 ID 用 `publisher.name`，贡献用 `publisher.name.command`。使用稳定版本号，API 范围建议 `>=1.5.0 <2.0.0`。每个字段需要独立 ID，支持 text、multiline、choice。模板只替换一次双花括号字段，没有求值或嵌套执行。
- 最多 16 个命令、16 个视图、每个视图 12 个字段。只接收 `views/<slug>.json`，每个资源至多 16 KiB，签名载荷至多 256 KiB，整个文件不超过 512 KiB。无需解压。未知权限、重复 ID、保留命名空间、链接和不兼容 API 都会被拒绝。
- 首次安装须本机用户确认。Ed25519 校验覆盖带格式标识的完整 UTF-8 载荷，指纹是公钥摘要。自签不能获得官方身份。后续版本沿用同一发布密钥，版本单调递增。更新一律重新审阅，完成后默认停用。回退使用宿主保存的旧包。
- `mockHost(signedText)` 提供 commands、open、dispose，可在不安装桌面应用时演练清单。它不具备真实工作区能力。实际权限以主机为准。
