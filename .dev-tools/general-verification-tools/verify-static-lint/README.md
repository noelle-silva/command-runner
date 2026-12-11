> 归属：[长期验证原子](../README.md)

# verify-static-lint：三语言统一静态检查

一次串行执行仓库的 5 项确定性静态检查，任一项失败立即以非零退出：

| 序号 | 检查 | 实际命令 |
| --- | --- | --- |
| 1 | TypeScript 类型检查 | `pnpm run typecheck`（`tsc --noEmit -p tsconfig.json`） |
| 2 | TypeScript / React 广义 Lint | `pnpm run lint`（`eslint .`） |
| 3 | Go 本地侧车广义 Lint | `golangci-lint config verify` + `golangci-lint run ...`（`backend-go/`） |
| 4 | Go CLI 广义 Lint | `golangci-lint config verify` + `golangci-lint run ...`（`cli/`） |
| 5 | Rust 桌面外壳广义 Lint | `cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings` |

## 运行方式

在仓库根执行：

```text
node .dev-tools/general-verification-tools/verify-static-lint/run.mjs
```

Rust 单测与静态检查共用同一套零污染保护：

```text
node .dev-tools/general-verification-tools/verify-static-lint/run.mjs --rust-test
```

## Rust 零污染保护

Rust 阶段在 `try / finally` 中精确执行以下保护，运行结束后工作树不会新增脏文件：

1. 启动前读取 `src-tauri/gen/schemas/*.json` 的原始字节；结束后逐一恢复被改写的文件，并删除本次新生成的 schema 文件；
2. 仅在 `dist/index.html` 或 `src-tauri/binaries/command-runner-backend-<hostTriple>.exe` 缺失时创建最小临时占位，结束后删除自建占位与空目录，绝不触碰既有真实构建产物；
3. 默认 `src-tauri/target` 路径长度超过 100 字符且外部未设置 `CARGO_TARGET_DIR` 时，自动改用 `os.tmpdir()/command-runner-cargo-target`，规避 Windows 260 字符 MAX_PATH 限制，并避免多仓并发抢占同一 Cargo 锁。

## 参数

| 参数 | 说明 |
| --- | --- |
| 无 | 执行默认 5 项静态检查 |
| `--rust-test` | 复用同一零污染保护执行 `cargo test --manifest-path src-tauri/Cargo.toml` |

未知参数会显式报错并打印用法。
