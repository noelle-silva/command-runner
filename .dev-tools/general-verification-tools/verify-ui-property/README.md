> 归属：[长期验证原子](../README.md)

# verify-ui-property：界面级随机属性探索

在 `eucli-inst` 租约内动态拉起真实的 `command-runner-backend.exe` 与 Vite 开发服务器，用无头 `playwright-cli` 驱动真实页面，以确定性 Mulberry32 伪随机序列连续执行多步加权界面交互，并在每一步后校验硬不变量。全程零桌面弹窗，运行数据只落在租约目录，源码工作区零污染。

## 运行方式

在仓库根执行：

```text
node .dev-tools/general-verification-tools/verify-ui-property/run.mjs
```

指定种子与步数：

```text
node .dev-tools/general-verification-tools/verify-ui-property/run.mjs --seed 20261210 --steps 24
```

复用已编译的后台可执行文件（跳过现场 `go build`）：

```text
node .dev-tools/general-verification-tools/verify-ui-property/run.mjs --backend-exe <path>
```

| 参数 | 说明 |
| --- | --- |
| `--seed <safeInt>` | 伪随机种子，默认 `20261210`；同一种子产生同一动作序列 |
| `--steps <1..500>` | 随机交互步数，默认 `24` |
| `--backend-exe <path>` | 复用已编译后台；缺省时现场编译到系统临时目录 |
| `-h` / `--help` | 显示帮助 |

脚本自身同时支持外层默认模式与内层 `--inner` 模式；内层由外层经 `eucli-inst run` 拉起，不单独直调。任何非法参数都会立即以非零码退出。

## 外层验收

1. 缺省时在系统临时目录现场执行 `go -C backend-go build` 编译最新后台，结束后在 `finally` 中删除临时目录；
2. 以 `eucli-inst run --manifest launch/eucli-inst.toml --var backend_exe=... -- node <脚本> --inner --seed ... --steps ...` 托管拉起 `scripts/dev-web-harness.mjs`；
3. 核验 `eucli-inst` 退出码为 0、输出包含 `protect: clean`；
4. 以 `eucli-inst ls --json` 确认本次租约已彻底回收；
5. 解析 `evidence:` 目录，核验 `ui-property-final.png`（> 1024 字节）与 `verify-ui-property.report.json`（`ok: true`、`seed`、`steps` 与完整 `trace`，逐项复核每步不变量）。

## 内层探索

在 `EUCLI_INST_EVIDENCE_DIR` 内以无头会话运行，会话名由 `EUCLI_INST_LEASE_ID` 派生，`finally` 必定关闭无头浏览器：

1. 打开页面（初始视口 1280×800）并安装 `error` / `unhandledrejection` 监听；
2. 等待主界面就绪，注册一个指向租约临时目录的仓库作为导航素材；
3. 用 Mulberry32 种子序列逐步选择加权动作并执行；
4. 每步结束立即校验硬不变量；
5. 全部通过后保存终态截图与报告。

### 动作空间

| 动作 | 权重 | 行为 |
| --- | --- | --- |
| `switch_top_nav_view` | 6 | 展开顶部仓库或空间菜单并选择随机条目 |
| `open_and_close_repo_dialog` | 4 | 打开「注册仓库」弹窗后立即关闭 |
| `open_and_close_settings_dialog` | 3 | 打开「Command Runner 设置」弹窗后立即关闭 |
| `press_navigation_key` | 4 | 随机按下 `Escape` / `Tab` / `ArrowLeft` / `ArrowRight` |
| `resize_viewport` | 2 | 切换到一个预设视口尺寸 |
| `reload_page` | 1 | 刷新页面并等待恢复就绪态（最低权重） |

动作选择与动作参数全部来自 `mulberry32(seed)`，不读取 `Date.now()` 或 `Math.random()`，因此同一种子可稳定复现同一条动作轨迹。

### 逐步骤硬不变量

1. 页面未捕获异常与 `console error` 均为 0；
2. 顶部导航与主内容区持续挂载，未退回 `.cr-service-panel` 断开报错态；
3. `reload_page` 后恢复就绪态，重新安装异常探针后异常与 `console error` 仍为 0。

所有等待均为带超时的条件轮询，不使用盲目 `sleep`；浏览器默认的 `favicon.ico` 请求在首次导航前以最小 SVG 应答，避免与页面逻辑无关的固定噪声干扰断言。

## 故障复现

任意一步违反不变量时，脚本会：

1. 立即截取故障截图 `ui-property-failure.png`；
2. 写出 `verify-ui-property.report.json`，包含 `seed`、`failedStep`、`failedAction`、完整 `trace` 与 `reproduceCommand`；
3. 向 stderr 打印可直接复现的命令并以非 0 码退出。

复现时直接执行报告中打印的命令即可，例如：

```text
node .dev-tools/general-verification-tools/verify-ui-property/run.mjs --seed 20261210 --steps 24
```

## 前置条件

- Node 22+；
- `eucli-inst` 服务端已启动且客户端可连接（`eucli-inst ping` 通过）；
- `playwright-cli` 在 `PATH` 中；
- 现场编译后台时需要 `go` 在 `PATH` 中；
- `launch/eucli-inst.toml` 开启 `[protect] git_clean = true`，运行前工作区必须干净。

## 隔离与回收

- 端口、数据、临时、日志与证据目录全部由 `eucli-inst` 租约分配；
- 无头浏览器在 `finally` 中强制关闭；Vite 与 Go 侧车由 `scripts/dev-web-harness.mjs` 按进程树回收；
- 临时编译产物与租约数据不会写入源码工作区。
