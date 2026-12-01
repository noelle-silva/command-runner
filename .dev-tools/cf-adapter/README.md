# cf-adapter（command-runner 正式打包）

本目录是本仓库自己的正式打包工具。与 CF（`eucli-code-factory` 0.3.x）的关系只有一点：打包时借用 CF 开一个干净的临时分支，打完由 CF 退役。**构建、依赖与产物位置全部由脚本自己负责**，不依赖任何 `EUCLI_CF_*` 环境变量。

## 调用方式

由 `eucli-run` 的动作清单（仓库根 `eucli-run.json`）触发：

```text
node .dev-tools/cf-adapter/run-ephemeral.mjs package             # 正式打包
node .dev-tools/cf-adapter/run-ephemeral.mjs package-cleanup [<分支>]
node .dev-tools/cf-adapter/run-ephemeral.mjs test                # 临时分支内跑仓库测试
```

## 打包编排（`run-ephemeral.mjs`）

| 子命令 | 说明 |
| --- | --- |
| `package` | 在仓库根执行 `eucli-cf branch new 000-ephemeral/pkg-<base36ts>-<pid>`，同步取回临时工作树 → 在该工作树里直接运行 `node .dev-tools/cf-adapter/package.mjs`。失败立即 `eucli-cf branch retire <分支>` 退役并返回非零退出码；成功**暂不退役**，在打包结果 JSON 上追加 `branch` 字段输出单行紧凑 JSON，等上层发布流程结束后由 `package-cleanup` 统一退役，成品随临时工作树一并清理。 |
| `package-cleanup [<分支>]` | 传入分支（自动跳过 `--` 分隔符）时退役该分支；未传时执行 `eucli-cf status`，扫描并退役全部 `000-ephemeral/pkg-*` 临时分支。输出 `{"status":"ok","retired":[...]}`。 |
| `test` | 开 `000-ephemeral/test-*` 临时分支 → 在工作树里执行 `npm run test`（输出实时透传）→ **无条件**退役该分支，按测试退出码退出。 |

脚本基于 `import.meta.url` 定位仓库根，并始终在仓库根执行 `eucli-cf`（由它按当前目录自动识别开发空间）。Windows 上 `eucli-cf`、`npm` 都是 `.cmd` 垫片，统一经 `cmd.exe /d /s /c` 调用，避免 `ENOENT`。

## 正式打包（`package.mjs`）

打包对象是脚本所在的工作树（`<工作树>/.dev-tools/cf-adapter/package.mjs` 向上两级）。所有构建输出与成品写入工作树内的 `.release-build/`——该目录必须被 `.gitignore` 忽略，脚本启动时用目录内的探针路径 `.release-build/.ignore-probe` 校验（`.gitignore` 为 CRLF 且含空行时，git 对「目录/」形式的 `check-ignore` 会误报为已忽略）。所有过程日志写 stderr，**仅在成功结束时向 stdout 输出一行紧凑 JSON**。

1. **缓存根**：由脚本自己推导——同一仓库所有工作树共享 `<git 公共目录>/eucli-release-cache/`，内含 `node-modules/`（按 `package-lock.json` 哈希的快照）、`go-build-cache/`（`GOCACHE`）、`sccache/`、`tmp/`（`TEMP` / `TMP`）。`CARGO_HOME`、`GOMODCACHE`、npm cache 沿用本机全局配置（跨仓库共享，不在仓内重复下载）。
2. **依赖**：`npm ci --no-audit --no-fund` 装依赖，随后把 `node_modules` 收进快照，各工作树用 Windows 目录联接秒级挂载同一份快照。
3. **构建**：`npm run build:ui`（Go 边车 + Vite 前端 + 资源复制）→ `cargo build --release --manifest-path src-tauri/Cargo.toml`；`CARGO_TARGET_DIR=<buildDir>/release-cargo-target`，开启 sccache（同一缓存根固定映射同一个 sccache 端口）与 rust-lld 链接器，并剔除 `TAURI_CONFIG` / `FAST_WINDOW_HOST_PROFILE` / `CARGO_PROFILE_RELEASE_*` 等外部注入。
4. **装配**：按 `fw-app.build.json` 的 `profiles.release.files` 从 `release-cargo-target/`（`src-tauri/target/` 之下）或工作树解析产物，装配到 `release-stage/package/`；写入带 `version` 的运行期 `fw-app.json`；调用 `scripts/lib/v5-app-artifact-validation.mjs` 的 `validateV5AppWindowsExecutableMetadata` 校验入口 exe 元数据（`ProductName` / `FileDescription` 必须等于 Tauri `productName`）。
5. **打包**：用 `scripts/lib/v5-app-zip.mjs` 的 `packZipDirectory` 打成确定性 `<appId>-<version>-windows.zip`，输出 `{ appId, version, zipName, zipPath, sha256, sizeBytes, stageDir }`。
6. **收尾**（成败都走）：构建区只留 `release-out/<zipName>`，清掉 `release-cargo-target/`、`release-stage/` 与 `dist/`、`dist-app/`、`.tmp/`、`src-tauri/target/`、`src-tauri/binaries/`、`backend-go/*.exe`，并把被构建工具改写成 LF 的源码文件还原成检出时的字节；`node_modules` 作为依赖目录保留。

## 发布生命周期

```text
eucli-run run command-runner package                      # 1. 打包：临时分支内真实 Release 编译，输出 zipPath + branch
fw-release-protocol publish --app command-runner --build   # 2. 发布：读取 zipPath 封装商店包、离线校验并上传
eucli-run run command-runner package-cleanup -- <branch>   # 3. 收尾：无论成败，退役临时分支与工作树
```

## 适配器清单

`.dev-tools/adapter.toml` 是契约 4，只声明 `contract = 4`：command-runner 的实例身份与端口都由启动参数与数据目录决定，打包链路也不依赖分支专属配置，**开分支时不需要 CF 改写任何文件**。

## 测试

```text
eucli-run run command-runner test     # 临时分支内跑 npm run test
npm run test                          # 直接跑仓库测试
```
