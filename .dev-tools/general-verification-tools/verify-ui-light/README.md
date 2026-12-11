> 归属：[长期验证原子](../README.md)

# verify-ui-light：轻量快检档界面自动化验收

在 `eucli-inst` 租约内动态拉起真实的 `command-runner-backend.exe` 与 Vite 开发服务器，用无头 `playwright-cli` 驱动真实页面完成核心交互与持久化回环。全程零桌面弹窗，运行数据只落在租约目录，源码工作区零污染。

## 运行方式

在仓库根执行：

```text
node .dev-tools/general-verification-tools/verify-ui-light/run.mjs
```

复用已编译的后台可执行文件（跳过现场 `go build`）：

```text
node .dev-tools/general-verification-tools/verify-ui-light/run.mjs --backend-exe <path>
```

脚本自身同时支持外层默认模式与内层 `--inner` 模式；内层由外层经 `eucli-inst run` 拉起，不单独直调。

## 外层验收

1. 缺省时在系统临时目录现场执行 `go -C backend-go build` 编译最新后台，结束后在 `finally` 中删除临时目录；
2. 以 `eucli-inst run --manifest launch/eucli-inst.toml --var backend_exe=...` 托管拉起 `scripts/dev-web-harness.mjs`；
3. 核验 `eucli-inst` 退出码为 0、输出包含 `protect: clean`；
4. 以 `eucli-inst ls --json` 确认本次租约已彻底回收；
5. 解析 `evidence:` 目录，核验 `ui-light-verified.png`（> 1024 字节）与 `verify-ui-light.report.json`（`ok: true`）。

## 内层验收

在 `EUCLI_INST_EVIDENCE_DIR` 内以无头会话运行，会话名由 `EUCLI_INST_LEASE_ID` 派生，`finally` 必定关闭无头浏览器：

1. 校验 `GET /__command_runner_dev_endpoint` 返回 200、`Cache-Control: no-store`、`url` 为 `ws://127.0.0.1:`、`token` 非空、`dataDir` 与租约数据目录同址；
2. 打开页面（视口 1280×800）并安装 `error` / `unhandledrejection` 监听；
3. 等待主界面就绪（不停留在 `.cr-service-panel` 启动或报错态，仓库总览已渲染）；
4. 打开「注册仓库」弹窗，填写名称 `烟测仓库-01` 与租约临时目录并保存，断言仓库出现在列表；进入仓库创建只读示例命令 `echo ok`；
5. 执行 `reload` 并重新安装异常监听，断言仓库与命令刷新后依然存在，证明真实后台已把数据持久化进租约数据目录；
6. 断言 `console error` 与页面未捕获异常均为 0，保存截图与报告。

所有等待均为带超时的条件轮询，不使用盲目 `sleep`。浏览器默认的 `favicon.ico` 请求在首次导航前以最小 SVG 应答，避免与页面逻辑无关的固定噪声干扰断言。

## 前置条件

- Node 22+；
- `eucli-inst` 服务端已启动且客户端可连接（`eucli-inst ping` 通过）；
- `playwright-cli` 在 `PATH` 中；
- 现场编译后台时需要 `go` 在 `PATH` 中。

## 隔离与回收

- 端口、数据、临时、日志与证据目录全部由 `eucli-inst` 租约分配；
- `launch/eucli-inst.toml` 开启 `[protect] git_clean = true`，运行前后 Git 工作区必须一致；
- 无头浏览器在 `finally` 中强制关闭；Vite 与 Go 侧车由 `scripts/dev-web-harness.mjs` 按进程树回收；
- 临时编译产物与租约数据不会写入源码工作区。
