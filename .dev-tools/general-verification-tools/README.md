> 归属：[开发工具](../README.md)

# general-verification-tools：长期验证原子

本目录存放 `command-runner` 的长期验证工具，一个工具一个子目录。全部工具可独立直调，并由仓根 `eucli-run.json` 的薄封装按动作名自由叠层：底层原子只做一件事，上层封装只做串行编排，支持任意多层嵌套。

## 原子清单

| 原子 | 入口 | 职责 |
| --- | --- | --- |
| [`verify-static-lint`](verify-static-lint/README.md) | `node .dev-tools/general-verification-tools/verify-static-lint/run.mjs` | 三语言统一静态检查：`tsc --noEmit`、`eslint .`、`backend-go` / `cli` 双 Go 模块 `golangci-lint`、Rust `cargo clippy -- -D warnings`；`--rust-test` 复用同一零污染保护执行 Rust 单测 |
| [`verify-secret-scan`](verify-secret-scan/README.md) | `node .dev-tools/general-verification-tools/verify-secret-scan/run.mjs` | 静态密钥扫描：以仓根 `.gitleaks.toml`（继承上游默认规则集）扫描工作树、暂存区与全量历史，命中内容强制脱敏 |
| [`verify-ui-light`](verify-ui-light/README.md) | `node .dev-tools/general-verification-tools/verify-ui-light/run.mjs` | 轻量快检档界面自动化：`eucli-inst` 租约内拉起真实 Go 侧车与 Vite，无头 `playwright-cli` 完成注册仓库、创建命令与 reload 持久化回环 |
| [`verify-ui-property`](verify-ui-property/README.md) | `node .dev-tools/general-verification-tools/verify-ui-property/run.mjs` | 界面级随机属性探索：确定性 Mulberry32 序列驱动无头 `playwright-cli` 连续多步加权交互，逐步校验未捕获异常、`console error` 与主界面挂载不变量，失败时留存种子、轨迹与复现命令 |
| `atom-test-property` | `pnpm run test:property` | 代码级属性测试：固定种子与运行次数，对 `src/` 高价值纯函数域验证幂等、置换不变、闭合范围与无异常崩溃等不变量 |
| [`verify-testdata`](verify-testdata/README.md) | `node .dev-tools/general-verification-tools/verify-testdata/run.mjs` | 测试数据端到端验收：`eucli-inst` 租约内用 `eucli-testdata` 灌入演示态与定向注入数据，经真实侧车 WebSocket IPC 核验读取链路；再用冻结异常样本反证侧车错误语义与 `clean` 安全回收 |
| [`verify-desktop-silent`](verify-desktop-silent/README.md) | `node .dev-tools/general-verification-tools/verify-desktop-silent/run.mjs` | 完整静默实机档验收：租约内组装独立桌面副本，静默启动真实 Tauri 客户端，完成 Win32 隐藏窗口、真机 CDP 运行时与进程树/端口清零硬验收 |

## `eucli-run` 封装入口

底层原子统一由仓根 `eucli-run.json` 的 `atom-*` 动作声明，封装层只按动作名串行调用：

| 封装 | 串行动作 | 用途 |
| --- | --- | --- |
| `verify-static` | `atom-static-lint` → `atom-secret-scan` → `atom-version-check` | 静态检查、密钥扫描与版本一致性 |
| `verify-unit` | `atom-test-build` → `atom-test-unit` → `atom-test-cli` → `atom-test-go` → `atom-test-rust` → `atom-test-property` → `atom-test-secret-scan` → `atom-test-testdata` | 构建脚本单测、前端单测、双 Go 模块单测、Rust 单测、属性测试、密钥扫描单测与测试数据生成器单测 |
| `verify-ui-fast` | `atom-ui-light` → `atom-ui-property` | 轻量界面快检与界面级随机属性探索 |
| `verify-fast` | `verify-static` → `atom-test-property` → `atom-ui-light` | 静态检查、属性测试与轻量界面快检的快速组合 |
| `verify-all` | `verify-static` → `verify-unit` → `verify-ui-fast` → `atom-inst-testdata` → `atom-desktop-silent` | 全量闭环：静态检查、全部单测、界面快检、测试数据端到端验收与完整静默实机档验收 |

测试数据相关动作：

- `testdata-list`：列出生成器已注册的预设与主题；
- `atom-test-testdata`：生成器与 `verify-testdata` 的 `node:test` 单测；
- `atom-inst-testdata`：真实 `eucli-inst` 隔离实例端到端验收。

密钥扫描相关动作：

- `atom-secret-scan`：以仓根 `.gitleaks.toml` 依次执行 `dir`、`staged`、`git` 三种范围的静态密钥扫描（默认 `all`）；
- `atom-test-secret-scan`：密钥扫描原子的参数解析、三级定位与真实 `gitleaks` 负向反证单测。

在仓库根运行封装：

```text
eucli-run run command-runner verify-static
```

封装统一使用 `ProcessStartInfo('cmd.exe')` `/d /c` 的无插值命令形态：只按动作名从 `eucli-run.json` 取值，不做 PowerShell 变量插值，失败立即透传退出码。因此任意封装都可以安全地嵌套引用其他封装；也可在仓库根直接以 `pwsh` 执行同名动作命令完成同样演练。

<!-- edm-dep: eucli-run.json @ c1dcd5b025d8 -->
