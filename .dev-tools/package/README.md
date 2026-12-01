# package（正式打包）

本目录是本仓库自己的正式打包工具，**直接在 main 工作区打包，与 CF（`eucli-code-factory`）无关**：不开分支、不退役分支、不读任何 `EUCLI_CF_*` 变量。CF 只负责开分支、退役、PR 看板与开分支时按适配器改写文件；打包、构建、产物与依赖放在哪里都由仓库自己决定。

## 新规范（唯一硬要求）

> 产物、依赖、缓存放在哪里都行，但必须被 `.gitignore` 明确忽略，git 不管它们。

本仓库的落点：

| 内容 | 位置 | 忽略规则 |
| --- | --- | --- |
| 构建输出与成品 ZIP | `<工作区>/.release-build/` | `.gitignore` 里的 `.release-build/` |
| `node_modules` | `<工作区>/node_modules`（目录联接挂载缓存快照） | `.gitignore` 里的 `node_modules/` |
| 工具链缓存根 | `<git 公共目录>/eucli-release-cache/`（在 `.git` 内，不污染工作区） | git 自身不跟踪 |

脚本启动时用目录内的探针路径 `.release-build/.ignore-probe` 校验忽略是否生效（`.gitignore` 为 CRLF 且含空行时，git 对「目录/」形式的 `check-ignore` 会误报为已忽略，只有对目录内路径的判断才与 `git status` 一致）。忽略不生效就直接失败，绝不把构建输出写进会被 git 跟踪的位置。

## 调用方式

由 `eucli-run` 的动作清单（仓库根 `eucli-run.json`）触发，也可以直接运行：

```text
node .dev-tools/package/package.mjs        # 正式打包（在 main 工作区）
```

成功时向 stdout 输出一行紧凑 JSON：`{ appId, version, zipName, zipPath, sha256, sizeBytes }`；全部过程日志写 stderr，失败退出码非零。

## 打包前：工作区必须干净

打包对象是**已提交的代码**，因此脚本先执行 `git status --porcelain --untracked-files=all`：

- 输出非空（含未被忽略的未跟踪文件）→ **拒绝打包**，把改动逐条列到 stderr 后退出，一个字节都不写；
- 输出为空 → 继续打包。

打包结束后再执行同一条命令，要求工作区与打包前完全一致；有残留就按「收尾清理不完整」失败。也就是说 `node_modules`、`dist/`、`dist-app/`、`.tmp/`、`src-tauri/target/`、`src-tauri/binaries/`、`backend-go/*.exe` 这些中间产物必须被脚本自己清干净（`node_modules` 是依赖目录，保留）。

## 打包流程（`package.mjs`）

打包对象是脚本所在的工作区（`<工作区>/.dev-tools/package/package.mjs` 向上两级）。

1. **清空构建区**：每次打包先删掉 `.release-build/` 再重建，上一次的 ZIP 与中间产物绝不会混进本次成品。
2. **依赖**：`npm ci --no-audit --no-fund` 安装，随后把 `node_modules` 按 `package-lock.json` 哈希收进缓存快照 `<git 公共目录>/eucli-release-cache/node-modules/<hash>/`，各工作区用 Windows 目录联接秒级挂载同一份快照。
3. **构建**：`npm run build:ui`（Go 边车 + Vite 前端 + 资源复制）→ `cargo build --release --manifest-path src-tauri/Cargo.toml`；`CARGO_TARGET_DIR=<buildDir>/release-cargo-target`，开启 sccache（同一缓存根固定映射同一个 sccache 端口）与 rust-lld 链接器，并剔除 `TAURI_CONFIG` / `FAST_WINDOW_HOST_PROFILE` / `CARGO_PROFILE_RELEASE_*` 等外部注入。
4. **装配**：按 `fw-app.build.json` 的 `profiles.release.files` 从 `release-cargo-target/`（对应 `src-tauri/target/` 之下的路径）或工作区解析产物，装配到 `release-stage/package/`；写入带具体 `version` 的运行期 `fw-app.json`；调用 `scripts/lib/v5-app-artifact-validation.mjs` 的 `validateV5AppWindowsExecutableMetadata` 校验入口 exe 元数据（`ProductName` / `FileDescription` 必须等于 Tauri `productName`）。
5. **打包**：用 `scripts/lib/v5-app-zip.mjs` 的 `packZipDirectory` 打成确定性 `<appId>-<version>-windows.zip`。
6. **收尾**（成败都走）：构建区只留 `release-out/<zipName>`，清掉 `release-cargo-target/`、`release-stage/` 与工作区里的 `dist/`、`dist-app/`、`.tmp/`、`src-tauri/target/`、`src-tauri/binaries/`、`backend-go/*.exe`，把被构建工具改写成 LF 的源码文件还原成检出时的字节，最后做打包后的干净复检。

## 缓存与跨仓库隔离

缓存根由脚本自己从 `git rev-parse --git-common-dir` 推导：同一仓库的所有工作区共享一份，不在系统盘另造目录。其内部布局：

```text
<git 公共目录>/eucli-release-cache/
├── node-modules/<lock-hash>/node_modules/   # 依赖快照，按 package-lock.json 哈希
├── go-build-cache/                          # GOCACHE
├── sccache/                                 # SCCACHE_DIR
└── tmp/<pid>-<ts>/                          # 每次构建独占的 TEMP / TMP，用完即删
```

`CARGO_HOME`、`GOMODCACHE`、npm cache 沿用本机全局配置——它们跨仓库共享，重定向到仓内只会把同一批包重复下载一遍。

## 发布生命周期

```text
eucli-run run command-runner package                                    # 1. 打包：main 工作区真实 Release 编译，输出 zipPath
fw-release-protocol publish --app command-runner --build --dry-run      # 2. 预演：封装商店包 + 离线校验，不上传
fw-release-protocol publish --app command-runner --build                # 3. 发布：封装 → 校验 → 上传
```

打包动作只产出原始 ZIP，不持有任何发布逻辑与凭据；`fw-release-protocol` 不写应用源码树。直接在 main 工作区打包后没有临时分支可退役，因此发布流程不再需要任何收尾动作，应用侧也无需声明收尾动作（未声明时它自动跳过）。

## 适配器清单

`.dev-tools/adapter.toml` 是契约 4，只声明 `contract = 4`：command-runner 的实例身份与端口都由启动参数与数据目录决定，打包链路也不依赖分支专属配置，**开分支时不需要 CF 改写任何文件**。

## 测试

```text
npm run test        # 直接在仓库里跑全部脚本测试
```
