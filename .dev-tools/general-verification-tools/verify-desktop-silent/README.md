> 归属：[长期验证原子](../README.md)

# verify-desktop-silent：完整静默实机档桌面验收

在 `eucli-inst` 租约内组装独立桌面副本，注入合法 `launch.local.json`，以 `--fw-launched --fw-action hide` 静默启动真实 Tauri 客户端与 WebView2 远程调试端口，完成 Win32 静默隐藏窗口硬验收、真机 CDP 运行时断言与退出后的进程树/端口清零验证。

## 运行方式

在仓库根执行：

```text
node .dev-tools/general-verification-tools/verify-desktop-silent/run.mjs --build-if-missing
```

指定应用包目录：

```text
node .dev-tools/general-verification-tools/verify-desktop-silent/run.mjs --app-dir <dir>
```

脚本自身同时支持外层默认模式与内层 `--inner` 模式；内层由外层经 `eucli-inst run` 拉起，不单独直调。

## 应用包与前置条件

- 未传 `--app-dir` 时依次探测 `dist-app/v5-windows/package`、`dist-app/v5-windows-dev/package`；
- 两者都不存在且传入 `--build-if-missing` 时，执行 `pnpm run build:app:dev`；
- 需要 `eucli-inst` 服务端可用、`playwright-cli` 在 `PATH` 中；Windows 上还需 `pwsh`。

## 外层验收

1. 经 `launch/eucli-inst-desktop.toml` 托管拉起 `scripts/launch-desktop-silent.mjs`；
2. 核验 `eucli-inst` 退出码为 0、输出包含 `protect: clean` 与内层报告标记；
3. 通过 Windows `Win32_Process` 查询确认：可执行路径位于 `<leaseTempDir>\app\` 下、或命令行包含 `<leaseDataDir>` 的残留进程数为 0；
4. TCP 探针确认 `127.0.0.1:<cdpPort>` 已关闭不可建连；
5. 以 `eucli-inst ls --json` 确认本次租约已彻底回收，并核验截图与 `verify-desktop-silent.report.json`。

## 内层验收

1. 校验 `/json/version` 与 `/json/list` 出现应用页面目标（`http://tauri.localhost` 或 `http://127.0.0.1`）；
2. **Win32 静默隐藏窗口硬验收**：通过 PowerShell + `user32.dll` 遍历 `WinSta0` 下的全部桌面（`EnumDesktops` / `EnumDesktopWindows` / `IsWindowVisible` / `GetClassName`），核验租约副本内 `command-runner.exe` 的可见应用窗口数为 0（排除 `Tao Thread Event Target`、`IME`、`MSCTFIME UI` 基础设施窗口），`Tauri Window` 全部不可见，`MainWindowHandle` 为 0 或仅指向基础设施窗口；
3. 接入真机 WebView2 CDP：优先 `playwright-cli attach --cdp`，失败时自动回退 `chrome-devtools`，`finally` 必定 `detach` / `stop`；
4. 运行时断言：`window.__TAURI_INTERNALS__` 为对象；主界面就绪（无 `.cr-service-panel` 报错/断开态，仓库总览已渲染）；`msedgewebview2.exe` 命令行指向本次租约数据目录；`console error` 与页面未捕获异常均为 0；
5. 留存 `verify-desktop-silent.png` 与 `verify-desktop-silent.report.json`。

## 隔离与回收

- 源应用包只读：启动前完整复制到租约临时目录 `<tempDir>/app`，副本旁以 `JSON.stringify` 写出 `launch.local.json`；
- 应用数据与 WebView2 用户数据目录都锚定租约 `data` 目录，`launch/eucli-inst-desktop.toml` 开启 `[protect] git_clean = true`；
- 结束由 `eucli-inst` 的进程树托管与脚本自身的 `taskkill /T /F` 双重保障，外层再以进程与端口探针硬核验零残留。
