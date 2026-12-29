# 开发第一方扩展

1. 从 [示例](../examples/sample-extension/index.tsx) 起步。只依赖 @prism-rover/extension-api、React、lucide-react 和宿主已有的 PrismDesign 包。不要引用宿主 Store、私有路径或另装 React。专业组件沿用 vendor 中带原许可证的 1.1.0 归档。
2. 在产品的 modules 中登记目录，并把 manifest.id 加入 extensions。若在 Rover 本仓验证，在 apps/web/src/platform/extensions.ts 显式导入，同时把 id 加入 products/prism-rover/product.json。示例默认不随产品启用。
3. 将视图、快捷命令和上下文注册在 activate 内。使用 when 按主机能力、当前文档和权限决定是否显示，样式限于扩展根节点并继承宿主令牌。内置 [浏览器命令](../extensions/browser/index.ts) 演示延迟激活。
4. 专业引擎通过 [服务管理](service-manager.md) 接入。将仅供人操作的工具设为 ui，模型可见的工具还需加入具体 Agent 的 tools。显式列出可发送给模型的上下文键。大表与私有原始数据保留在引擎内。
5. 至少覆盖重复激活、释放、权限拒绝、切换工作区、旧版本冲突、重启恢复与真实包内服务校验。测试请保留在版本库中。

在仓库根目录执行以下命令。浏览器脚本需要环境中可用的 Playwright 和 Chromium，工作台文档测试另需 EXCELJS 指向测试依赖。

```sh
npm ci
npm run protocol:check
npm run design:check
npm --prefix apps/web run test
npm --prefix apps/web run build
cargo test --workspace --locked
cargo clippy --workspace --all-targets --locked -- -D warnings
```

[BI Harness](../extensions/bi/) 是内置 UI 示例。官方服务按 [BI 验收契约](prismrover-implementation/review/bi-release.md) 单独核验。普通第三方发布者使用 [数据插件 SDK](../packages/extension-api/README.md)，不能注册服务或加载 React 模块。
