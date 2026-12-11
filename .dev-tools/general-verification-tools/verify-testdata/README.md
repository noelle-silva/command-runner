> 归属：[长期验证原子](../README.md)

# verify-testdata：测试数据生成器真机端到端验收

把 `eucli-testdata` 生成的数据灌入 `eucli-inst` 命名租约，拉起真实编译的 `command-runner-backend.exe` 与 Vite 轻量托管实例，经真实 WebSocket IPC 逐项核验仓库、命令、收藏夹、快捷执行与设置；再用冻结异常样本对真实侧车做反证，最后验证 `clean` 的安全回收与源码零污染。

## 前置条件

- Node 22+（使用原生全局 `WebSocket`）；
- Go 工具链可执行 `go -C backend-go build`；
- `eucli-inst-server` 正在运行，`eucli-inst` 已在 PATH 中；
- 仓库依赖已安装（轻量托管需要 `node_modules/vite`）；
- 当前 Git 工作树干净（`eucli-inst` 的 `git_clean = true` 会核验运行前后状态）。

## 运行方式

在仓库根执行：

```text
node .dev-tools/general-verification-tools/verify-testdata/run.mjs
```

全部检查通过时退出码为 `0`，逐项打印 `PASS` 与最终汇总；任一失败以 `1` 退出并打印失败原因。

## 场景 A：真实租约 + 真实本地侧车 IPC

1. 现场编译最新 `backend-go` 侧车到系统临时目录（`os.tmpdir()` 下独立目录，结束时彻底清理）。
2. 以唯一命名租约申请 `eucli-inst` 隔离目录，向 `data` 目录写入两批测试数据：
   - `generate --preset showcase`；
   - `generate --append --topics custom-inject --custom-json <规格>`，注入 1 个仓库、1 个收藏夹、1 条命令与 2 个设置字段。
3. 通过 `eucli-inst up` 拉起轻量托管实例，读取 `http://127.0.0.1:<port.web>/__command_runner_dev_endpoint` 取得侧车 WebSocket 地址、会话令牌与 `dataDir`。
4. 按 `backend-go/main.go` 的真实帧协议逐项断言：
   - `commandRunner.health`：`ok === true` 且 `dataDir` 与租约目录一致；
   - `commandRunner.repos.list`：showcase 的 3 个仓库与注入仓库全部读出，路径均为合成相对路径；
   - `commandRunner.commands.list`：showcase 的 6 条命令与注入命令全部读出，全部归属有效仓库；
   - `commandRunner.collections.list`：每个仓库都有根收藏夹，收藏夹与命令引用单向且不重复，注入命令挂在注入分组下；
   - `commandRunner.quickRuns.list`：2 条快捷执行全部读出，引用均指向有效命令；
   - `commandRunner.settings.get`：`defaultCountdownSeconds === 17`，`customShells` 同时包含 showcase 与注入终端，`externalApi` 处于关闭态。
5. `eucli-inst down` 后断言 `protectReport.clean === true`，释放租约后断言 `eucli-inst ls --json` 不含本次租约。

本原子只核验数据读写与配置加载，绝不调用 `commandRunner.commands.run` 执行真实 shell 命令。

## 场景 B：冻结异常反证与 `clean` 回收

1. 在系统临时目录运行 `eucli-testdata generate --topics corrupt-and-legacy --json`。
2. 以 `FW_APP_DATA_DIR=<tmp>/future-version` 启动真实侧车，断言进程非零退出且 stderr 明确报告 `data version 999 is newer than supported version`，并核对 `_migrations.json` 字节未被静默覆盖。
3. 以 `FW_APP_DATA_DIR=<tmp>/corrupt-repos` 启动真实侧车，断言进程非零退出且 stderr 明确报告 JSON 解析失败，并核对 `repos.json` 原始损坏字节未被静默覆盖。
4. 执行 `eucli-testdata clean --out <tmp>/legacy --json`，断言 `ok: true`、`removed: true` 且目录彻底消失。
5. 创建普通目录后执行 `clean --json`，断言以 `1` 退出、报告缺少本工具清单，且普通文件仍在。

## 收尾与零污染

- 命名租约在 `finally` 中保证 `down` 与 `lease release`，即使中途失败也不残留实例；
- 临时侧车与临时样本目录全部落在 `os.tmpdir()`，`finally` 中递归删除；
- 运行前后比对 `git status --porcelain=v1 --untracked-files=all`，断言源码工作区零变化。

## 验证

```text
node --test ".dev-tools/general-verification-tools/verify-testdata/**/*.test.mjs"
```

单测覆盖导出的输出解析与载荷断言纯函数：JSON 解析、健康检查、仓库/命令/收藏夹/快捷执行/设置载荷、冻结异常失败文案与租约回收断言。
