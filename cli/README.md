# command-runner-cli

Command Runner 的独立命令行管理工具（纯 Go、零第三方依赖）。

它通过 Command Runner 的**外部控制 HTTP API**（`http://<host>:<port>/api/v1/...`）
管理运行中的 Command Runner 配置数据：

- 仓库（repos）的增删改查与排序
- 命令（commands）的增删改查
- 收藏夹（collections）的创建、重命名、删除与移动
- 快捷运行条目（quick-runs）的配置管理
- 健康检查与终端列表查询

> **安全边界**：本工具与对应的外部控制 API **不提供任何命令运行、停止、重启或进程控制能力**，
> 仅覆盖配置管理。服务端只监听本机回环地址 `127.0.0.1`，且所有请求都需要 API Key。

## 构建

```bash
cd cli
go build -o command-runner-cli.exe ./cmd/command-runner-cli
```

或在仓库根目录使用：

```bash
pnpm run build:cli
```

构建产物 `command-runner-cli.exe`（或平台对应的可执行文件）已在 `.gitignore` 中忽略。

## 快速开始

1. 在 Command Runner 的「全局设置 → 外部控制访问」中启用服务，设置端口并生成 API Key。
2. 配置 CLI：

   ```bash
   command-runner-cli config set --port 18765 --key crk_xxxxxxxx
   ```

   也可以使用位置写法（等价）：

   ```bash
   command-runner-cli config set port 18765 key crk_xxxxxxxx
   ```

3. 验证连通性：

   ```bash
   command-runner-cli health
   ```

## 配置管理

配置文件解析优先级：

1. `--config <路径>`
2. 环境变量 `COMMAND_RUNNER_CLI_CONFIG`
3. 默认路径：
   - Windows：`%USERPROFILE%\.command-runner-cli\config.json`
   - 其他平台：`$XDG_CONFIG_HOME/.command-runner-cli/config.json`（未设置时回落 `~/.config/...`）

配置字段：`host`（默认 `127.0.0.1`）、`port`（默认 `18765`）、`apiKey`。
保存时目录权限收紧为 `0700`、文件权限为 `0600`。

```bash
command-runner-cli config set --port 18765 --key crk_xxx [--host 127.0.0.1]
command-runner-cli config set host 127.0.0.1
command-runner-cli config set port 18765
command-runner-cli config set key crk_xxx
command-runner-cli config show [--json]   # Key 打码，仅露首尾各 4 位
command-runner-cli config path            # 输出当前生效的配置文件路径
```

## 全局参数

所有业务子命令都支持以下全局参数，用于临时覆盖配置文件：

```bash
--config <路径>   # 指定配置文件
--host <主机>     # 覆盖服务主机
--port <端口>     # 覆盖服务端口
--key <Key>       # 覆盖 API Key
--json            # 以格式化 JSON 输出
```

```bash
command-runner-cli --port 18765 --key crk_xxx repo list
command-runner-cli repo list --json
```

## 命令一览

```text
command-runner-cli config      管理连接配置
command-runner-cli health      健康检查
command-runner-cli terminals   终端列表（别名 terminal）
command-runner-cli repo        仓库管理（别名 repos）
command-runner-cli command     命令管理（别名 commands / cmd）
command-runner-cli collection  收藏夹管理（别名 collections / folder）
command-runner-cli quick-run   快捷运行条目管理（别名 quick-runs / qr）
command-runner-cli version     显示版本（--version）
```

### 仓库

```bash
command-runner-cli repo list
command-runner-cli repo get <id>
command-runner-cli repo add --name <名称> --path <目录> \
    [--close-mode keep-open|countdown|close-immediately] \
    [--countdown <秒>] [--run-mode console|embedded] \
    [--ownership detached|attached] [--placeholders-json <JSON>]
command-runner-cli repo edit <id> [--name ...] [--path ...] ...   # 局部更新
command-runner-cli repo delete <id>
command-runner-cli repo reorder <id1> <id2> ...
```

### 命令

```bash
command-runner-cli command list [--repo <repoId>]
command-runner-cli command get <id>
command-runner-cli command add --repo <repoId> --name <名称> \
    (--script <内容> | --script-file <路径>) \
    [--parent <folderId>] [--note <备注>] [--shell <终端ID>] \
    [--close-mode ...] [--countdown <秒>] [--run-mode ...] \
    [--ownership ...] [--max-embedded-runs <数量>] \
    [--confirm-run[=true|false]] [--confirm-stop[=true|false]] \
    [--notify[=true|false]] [--placeholders-json <JSON>]
command-runner-cli command edit <id> [参数...]   # 局部更新
command-runner-cli command delete <id>
```

`command edit` 支持用 `flag.Visit` 语义精确判断显式传参：只有被显式传入的字段才会提交，
未传字段自动从服务端保留；布尔开关支持 `--confirm-run=false` 这类显式清除写法。

### 收藏夹

```bash
command-runner-cli collection list [--repo <repoId>]
command-runner-cli collection add --repo <repoId> --name <名称> [--parent <folderId>]
command-runner-cli collection rename <folderId> --name <名称>
command-runner-cli collection delete <folderId>
command-runner-cli collection move <nodeId> --target <folderId> [--index <n>]
```

### 快捷运行条目

```bash
command-runner-cli quick-run list
command-runner-cli quick-run get <id>
command-runner-cli quick-run add --name <名称> --commands <id1,id2,...>
command-runner-cli quick-run edit <id> [--name ...] [--commands ...]   # 局部更新
command-runner-cli quick-run delete <id>
```

## 占位符 JSON 格式

`--placeholders-json` 接收与后端一致的占位符数组：

```json
[
  { "name": "env", "valueMode": "select", "values": ["dev", "prod"] },
  { "name": "note", "valueMode": "input", "values": [] }
]
```

## 退出码与输出

- 默认输出人类可读的表格 / 详情；`--json` 输出标准格式化 JSON，便于脚本解析。
- 退出码：
  - `0` 成功
  - `1` 网络 / 鉴权 / 业务错误（错误信息输出到 stderr）
  - `2` 参数或用法错误
