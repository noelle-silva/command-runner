> 归属：[文档总索引](README.md)

# 开发、构建与测试

本应用采用 Tauri v2（Rust）+ React/Vite（pnpm）+ Go sidecar 架构，仓内附带独立 Go CLI 子模块（见 [cli/README.md](../cli/README.md)）。完整脚本清单以 `package.json` 为准，应用声明以 `fw-app.json` 为准。

如需自定义输出目录或多实例并行调试，先看 [dev/README.md](../dev/README.md) 与 [launch/README.md](../launch/README.md)。

## 常用开发与构建入口

```powershell
pnpm run tauri:dev           # 开发启动（前端端口按 launch/launch.local.json 对齐）
pnpm run build:backend       # 编译 Go sidecar
pnpm run build:cli           # 编译 command-runner-cli
pnpm run build:ui            # backend + vite + resources
pnpm run build:app:dev       # 装配开发态程序目录
pnpm run build:app           # 装配正式态程序目录
pnpm run apps:version:check  # 校验多处版本号一致性
```

## 自动化验证

统一验证入口由仓根 `eucli-run.json` 声明：底层 `atom-*` 原子各自只做一件事，上层 `verify-*` 封装按动作名自由叠层、只做串行编排，真实契约以 `eucli-run.json` 为准。在仓库根运行：

```powershell
eucli-run run command-runner verify-fast    # 快速闭环：静态检查 + 属性单测 + 轻量界面验收
eucli-run run command-runner verify-all     # 整仓全量验收：静态检查 + 全部单测 + 界面快检 + 测试数据真机 + 桌面静默实机
eucli-run run command-runner testdata-list  # 查看测试数据生成器预设与主题清单
```

底层原子职责、封装叠层关系与测试数据生成器的完整参数，分别见 [开发工具说明](../.dev-tools/README.md)、[长期验证原子](../.dev-tools/general-verification-tools/README.md) 与 [测试数据生成器](../.dev-tools/eucli-testdata/README.md)。

<!-- edm-dep: package.json @ afd059a200b2 -->
<!-- edm-dep: fw-app.json @ b366f9e841e5 -->
