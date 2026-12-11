> 归属：[仓库总入口](../README.md)

# launch：启动配置

让同一个 App 在一台机器上同时跑多份、互不干扰。

## 文件

- `launch.example.json`：示例，进 git。花括号里的是占位，开分支时由 eucli-cf 替换成这个分支的值。
- `launch.local.json`：真正生效的那份，不进 git。开分支时自动生成；手工使用时把示例复制过来，把占位换成实际的值。

## 配置项

| 项 | 作用 | 不写时 |
|---|---|---|
| `instance` | 实例名，追加到程序标识后，单实例锁按它区分 | 用默认标识 |
| `dataDir` | 实例根目录（绝对路径），其下放 `data`（应用数据）与 `webview2`（内嵌浏览器内核数据） | 程序本体旁边 |
| `devServerPort` | 开发时前端开发服务器的端口 | 1441 |

三项都可省略；整个文件不存在时，App 按默认方式启动。

## 生效路径

- `pnpm run build:resources`（开发启动与开发构建都会执行）把 `launch.local.json` 复制到开发程序本体旁边；本地没有这份文件时，同时清掉本体旁边残留的旧副本。
- App 启动时只读本体旁边的这一份，与从哪里启动无关。
- `pnpm run dev`（vite 配置）与 `pnpm run tauri:dev` 都按 `devServerPort` 对齐前端开发服务器端口。
- 正式发版包从不包含这份文件。

## 隔离托管清单

`eucli-inst` 用的声明式清单也放在本目录，由租约统一分配端口与隔离目录，所有运行数据不落源码工作区：

| 清单 | 用途 | 对应验收原子 |
| --- | --- | --- |
| [`eucli-inst.toml`](eucli-inst.toml) | 轻量快检档：动态端口拉起 Go 侧车与 Vite 开发服务器，供无头浏览器驱动真实页面 | [`verify-ui-light`](../.dev-tools/general-verification-tools/verify-ui-light/README.md) |
| [`eucli-inst-desktop.toml`](eucli-inst-desktop.toml) | 完整静默实机档：租约临时目录内组装独立桌面副本并静默启动真实 Tauri 客户端 | [`verify-desktop-silent`](../.dev-tools/general-verification-tools/verify-desktop-silent/README.md) |

模板变量用法：

- `{{port.<名称>}}`：租约分配的命名端口（`web` / `cdp`）；
- `{{dir.<名称>}}`：租约隔离目录（`data` / `temp` / `logs` / `user_data` / `evidence`）；
- `{{instance}}`：本次租约实例名，用于桌面单实例标识；
- `{{var.<名称>}}`：调用方通过 `--var 名称=值` 注入，例如 `backend_exe` 与 `app_dir`。

两份清单都开启 `[protect] paths = ["data"]` 与 `git_clean = true`：运行前后数据目录与 Git 工作区必须保持一致，任何越权改写都会让验收失败。

<!-- edm-dep: launch/launch.example.json @ 05c02bea0a3d -->
