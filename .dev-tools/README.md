> 归属：[仓库总入口](../README.md)

# .dev-tools：开发工具与分支适配器

本目录存放仓库级长期开发工具与分支适配器配置，与产品源码分离。

## 现有内容

- `adapter.toml`（契约 4）：供 `eucli-cf` 在开分支时读取，按模板 `launch/launch.example.json` 渲染生成当前分支专用的 `launch/launch.local.json`（不进 Git）。配置项语义见 [launch/README.md](../launch/README.md)。
- [`eucli-testdata/`](eucli-testdata/README.md)：测试数据生成器。纯 Node ESM 零第三方依赖，按预设与主题原子生成可重复、可核验的仓库/命令/收藏夹/快捷执行/设置数据，并支持定向注入与冻结异常样本。
- [`general-verification-tools/`](general-verification-tools/README.md)：长期验证原子目录（三语言静态检查、静态密钥扫描、界面与桌面实机验收、测试数据端到端验收），由仓根 `eucli-run.json` 的 `atom-*` 动作与薄封装统一编排。

<!-- edm-dep: .dev-tools/adapter.toml @ 05c02bea0a3d -->
