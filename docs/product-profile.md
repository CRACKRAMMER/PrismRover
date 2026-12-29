# 独立产品构建

[默认产品](../products/prism-rover/product.json)和 [Rust 内嵌配置](../crates/rover-platform/product.json)描述 Rover 的开关。SDK 打包时检查产品标识、默认助手、默认空间和开关是否一致。衍生产品从一份受信任的 JSON 同时生成两者。参考 [BI 构建入口](https://github.com/oursecondspace24/bi-harness/tree/main/platform)。

| 字段 | 使用位置 |
| --- | --- |
| productId、name、identifier、version | 小写连字符标识、显示名称、Tauri 安装身份、独立三段版本 |
| icons、description、category、channel | 包含 icon.png 的目录、安装描述、Tauri 分类、渠道标识。channel 只作元数据 |
| platform、extensions、modules | SDK 精确版本、启用的 manifest id、源码目录映射。模块目录须提供默认导出 |
| defaultWorkspace、workspaceKinds | 空值为自动识别，folder 为普通目录，专业类型需显式登记 |
| features | git、worktree、terminal、remoteAccess、codingAgents、automation 分别控制工作台与主机能力。automation 指浏览器与计算机操作 |
| defaultAgent、agents、contexts | 默认助手和专业助手，按助手声明 instructions、skills 文件、可用上下文、工具和可选计费参数 |
| tools、services | 见 [服务管理](service-manager.md) 与 [权限](permission-model.md)。服务路径指向本次平台的本机构建产物目录 |

在干净目录解压 [平台归档](platform-versioning.md)。以下命令在解压根目录执行。product 只能处理一次，重建请重新解压。相对资源路径以 JSON 所在目录为基准。

```sh
python3 -X utf8 scripts/platform.py product /absolute/path/product.json
npm --prefix apps/native run build -- --bundles deb,appimage
```

脚本校验依赖引用、生成模块入口、写入服务摘要、选择产品品牌和原生二进制名称，使用 npm ci 安装锁定依赖并生成桌面图标。专业首页、快捷键、设置和工作台布局通过视图和命令贡献；首版不允许替换任意宿主区域。模型地址与凭据由用户在本产品设置中创建。不要打包账号、历史或用户配置。

各产品分别使用自身的应用标识、数据和配置目录、主机与服务。Linux 可通过大写产品标识加 _CONFIG_DIR 与 _DATA_DIR 定制路径，标识中的连字符转换为下划线。不要让产品指向同一数据库。CI 应对每个目标独立构建，并从最终包中验证二进制和实际启动行为。首版只实测了衍生产品的 Linux x86_64。
