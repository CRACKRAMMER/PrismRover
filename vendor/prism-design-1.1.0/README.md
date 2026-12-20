# PrismDesign 1.1.0

使用 [GitHub 正式归档](https://github.com/CRACKRAMMER/PrismDesign/releases/tag/v1.1.0) 中的原始包。归档 prism-design-1.1.0.tar.gz 的 SHA-256 为 `0ed049e7259e9440b2ff814c871efe8921c4851118da96c54716763516621e41`。

下载后先用同一 Release 的 SHA256SUMS 校验归档，再校验解包文件。仓库仅保留实际使用的 12 个 tgz、发布说明和许可文件，SHA256SUMS 只列出该子集。原始 tgz 保持未修改。React、Headless、Tokens、Grid 和各专业组件均通过 file 依赖安装，其他开源引擎由 package-lock.json 固定。

从仓库根目录执行 `npm run design:check` 和 `npm ci`。升级时同步更新版本、清单、许可、锁文件和校验脚本。
