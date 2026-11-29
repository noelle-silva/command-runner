# cf-adapter（command-runner 契约 3 适配器）

基于 v5 Tauri 桌面应用统一契约 3 模板：提供依赖缓存隔离、正式产物构建与清理、隐藏式隔离实例启停与全量回归测试，以及**临时分支隔离的正式发布打包**。

## 一、契约 3 的 7 条命令

`index.mjs` 承载 `.dev-tools/adapter.toml` 的 7 条契约命令（`deps`、`build`、`start`、`health`、`stop`、`seed`、`test`），由 `eucli-cf` 注入 `EUCLI_CF_*` 环境变量后执行，stdout 遵守单 JSON 回执契约（`{"status":"ok"}` / `{"status":"failed","reason":"..."}`），日志一律走 stderr。

## 二、`index.mjs package`：真实 Release 打包子命令

面向 `eucli-run` 的发布打包入口，由 `eucli-cf exec` 在临时分支内运行：

```text
eucli-cf exec --branch <临时分支> -- node .dev-tools/cf-adapter/index.mjs package
```

- **构建档位**：真实 Release 编译（`npm run build:ui` + `cargo build --release`），与 `verify` 的 `fastVerify` 快速档位彻底隔离，严禁 `CARGO_PROFILE_RELEASE_*` 降级；共享缓存（`CARGO_HOME`、`npm_config_cache`、`GOMODCACHE`、`GOCACHE`、空间级 `sccache`、`rust-lld`）照常复用。
- **产物落点**：全部在当前分支自己的 `$EUCLI_CF_BUILD_DIR` 内——`release-cargo-target/`、`release-stage/package/`、`release-out/`，工作树零残留（`dist/`、`dist-app/`、`.tmp/`、`src-tauri/binaries/`、`src-tauri/target/` 在 `finally` 中清理）。
- **装配与校验**：按 `fw-app.build.json` 的 `profiles.release.files` 装配，写出运行时清单 `fw-app.json`，校验 Windows exe 元数据（`ProductName` / `FileDescription` 必须等于 Tauri `productName`），再打成原始 ZIP。
- **stdout 契约**：与 7 条契约命令不同，**不包** `{status,data}`，成功时只写一行紧凑 JSON：

  ```json
  {"appId":"command-runner","version":"x.y.z","zipName":"...zip","zipPath":"<绝对路径>","sha256":"<64位小写hex>","sizeBytes":12345,"stageDir":"<绝对路径>"}
  ```

  失败时把可读错误写入 stderr，退出码 `1`。

## 三、`run-ephemeral.mjs`：临时分支隔离调度

`eucli-run.json` 的动作入口，仅使用 Node 内置模块，不依赖 `node_modules`，不写任何磁盘文件。它在**临时分支**内完成构建，主源码树与 C 盘零写入。

| 子命令 | 说明 |
| --- | --- |
| `package` | 开临时分支 `000-ephemeral/pkg-<ts>-<pid>` → 分支内执行 `index.mjs package` → 成功时**保留分支**并输出含 `branch` 的单行 JSON；失败立即退役分支并以退出码 `1` 退出。 |
| `package-cleanup [branch]` | 退役指定临时分支（必须以 `000-ephemeral/pkg-` 开头）；省略参数时扫描 `eucli-cf status` 退役全部遗留临时打包分支。输出 `{"status":"ok","retired":[...]}`。 |
| `test` | 开临时分支 `000-ephemeral/test-<ts>-<pid>` → 分支内执行 `npm run test`（实时透传输出）→ **无条件**退役分支，按测试退出码退出。 |

### 发布生命周期

```text
eucli-run run command-runner package                      # 1. 打包：临时分支内真实 Release 编译，输出 zipPath + branch
fw-release-protocol publish --app command-runner --build  # 2. 发布：读取 zipPath 封装商店包、离线校验并上传
eucli-run run command-runner package-cleanup -- <branch>  # 3. 收尾：无论成败，退役临时分支、工作树与运行区
```

### 示例

```text
# 本地隔离跑回归测试（结束自动退役临时分支）
eucli-run run command-runner test

# 清理所有遗留的临时打包分支
eucli-run run command-runner package-cleanup

# 清理指定临时分支
eucli-run run command-runner package-cleanup -- 000-ephemeral/pkg-xxxx-1234
```

## 四、`eucli-run.json`

仓库根目录的动作清单只保留发布相关动作（`package`、`package-cleanup`、`test`、`version-check`、`version-dry`），不包含裸编译、开发启动与直接改写源码的升版本动作。
