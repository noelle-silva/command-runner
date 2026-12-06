> 归属：[仓库总入口](../README.md)

# command-runner-cli

Command Runner 的独立外部控制命令行工具（纯 Go、零第三方依赖），通过本地 HTTP API 管理运行中的 Command Runner 配置数据。

**职责与安全边界**
- 负责：管理仓库（`repo`）、命令（`command`）、收藏夹（`collection`）、快捷运行条目（`quick-run`），以及连通性检查（`health`）与终端列表查询（`terminals`）。
- 严格禁止：本工具与对应的外部控制 API **不提供任何命令运行、停止、重启或进程控制能力**；服务端仅监听 `127.0.0.1`，所有请求均需携带 API Key。

## 纯便携配置

配置永远跟随可执行文件，不使用用户主目录或系统配置目录。解析优先级：

1. 显式 `--config <路径>`
2. `<可执行文件所在目录>/config.json`

保存配置时目录权限收紧为 `0700`、文件权限为 `0600`；`config show` 输出时对 API Key 打码。

## 接入与命令入口

在 Command Runner「全局设置 → 外部控制访问」中启用服务并生成 API Key，然后写入连接配置并验通：

```bash
command-runner-cli config set --port 18765 --key crk_xxxxxxxx
command-runner-cli health
```

命令分组：`config` · `health` · `terminals` · `repo` · `command` · `collection` · `quick-run` · `version`。  
各子命令完整参数、局部更新语义与 `--placeholders-json` 格式以 `command-runner-cli --help` 及 `command-runner-cli <子命令> --help` 为准。

## 输出与退出码

- 默认输出人类可读文本；全局参数 `--json` 输出标准格式化 JSON（可用 `--config` / `--host` / `--port` / `--key` 临时覆盖配置）。
- 退出码：`0` 成功 · `1` 网络 / 鉴权 / 业务错误（错误信息写 stderr） · `2` 参数或用法错误。

## 构建与测试

```bash
# 在仓库根目录编译（产物 command-runner-cli.exe 已被 .gitignore 忽略）
pnpm run build:cli

# 运行 CLI 单元测试
go -C cli test ./...
```

<!-- edm-dep: eucli-cli.json @ 2184fe671ad4 -->
<!-- edm-dep: cli/internal/cli/app.go @ ff59bbc3be81 -->
