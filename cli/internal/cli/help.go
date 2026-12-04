package cli

import (
	"fmt"
	"io"
)

const globalFlagsHint = `全局参数（业务子命令均可使用，覆盖配置文件）:
  --config <路径>   指定配置文件路径
  --host <主机>     覆盖服务主机
  --port <端口>     覆盖服务端口
  --key <Key>       覆盖 API Key
  --json            以 JSON 格式输出
`

func (a *App) printRootHelp(w io.Writer) {
	fmt.Fprintf(w, `command-runner-cli %s — Command Runner 外部控制管理工具

用法:
  command-runner-cli <命令> [子命令] [参数...]

说明:
  本工具通过 Command Runner 的外部控制 HTTP API 管理配置数据，
  仅提供仓库、命令、收藏夹与快捷运行条目的管理能力，
  不提供任何命令运行、停止、重启或进程控制功能。

命令:
  config      管理连接配置（host / port / apiKey）
  health      检查服务连通性与 Key 有效性
  terminals   列出可用终端（别名: terminal）
  repo        仓库管理（别名: repos）
  command     命令管理（别名: commands / cmd）
  collection  收藏夹管理（别名: collections / folder）
  quick-run   快捷运行条目管理（别名: quick-runs / qr）
  version     显示版本（--version）
  help        显示帮助

%s
示例:
  command-runner-cli config set --port 18765 --key crk_xxx
  command-runner-cli health
  command-runner-cli repo list --json
  command-runner-cli command add --repo repo-xxx --name build --script "pnpm build"

退出码:
  0  成功
  1  网络 / 鉴权 / 业务错误
  2  参数或用法错误
`, Version, globalFlagsHint)
}

func (a *App) printConfigHelp(w io.Writer) {
	fmt.Fprintf(w, `用法: command-runner-cli config <子命令> [参数...]

管理 CLI 连接配置。配置文件解析优先级:
  1. --config <路径>
  2. 环境变量 COMMAND_RUNNER_CLI_CONFIG
  3. 默认路径（Windows: %%USERPROFILE%%\.command-runner-cli\config.json）

子命令:
  set     保存 host / port / apiKey
  show    显示当前配置（Key 打码）
  path    输出当前生效的配置文件路径

运行 'command-runner-cli config <子命令> --help' 查看详细用法。
`)
}

func (a *App) printConfigSetHelp(w io.Writer) {
	fmt.Fprintf(w, `用法:
  command-runner-cli config set --port <端口> --key <Key> [--host <主机>] [--config <路径>]
  command-runner-cli config set <host|port|key> <值> [...]

参数:
  --host <主机>     服务主机
  --port <端口>     服务端口 (1-65535)
  --key <Key>       API Key
  --config <路径>   配置文件路径
`)
}

func (a *App) printConfigShowHelp(w io.Writer) {
	fmt.Fprintf(w, `用法: command-runner-cli config show [--json] [--config <路径>]

显示当前配置；API Key 会被打码，仅保留首尾各 4 位。
`)
}

func (a *App) printConfigPathHelp(w io.Writer) {
	fmt.Fprintf(w, `用法: command-runner-cli config path [--config <路径>]

输出当前生效的配置文件路径。
`)
}

func (a *App) printHealthHelp(w io.Writer) {
	fmt.Fprintf(w, `用法: command-runner-cli health [全局参数]

检查 Command Runner 服务连通性与 API Key 是否有效。
`)
}

func (a *App) printTerminalsHelp(w io.Writer) {
	fmt.Fprintf(w, `用法: command-runner-cli terminals list [全局参数]

列出服务端可用的终端（shellId 可用于命令的 --shell 参数）。

别名: terminal
`)
}

func (a *App) printRepoHelp(w io.Writer) {
	fmt.Fprintf(w, `用法: command-runner-cli repo <子命令> [参数...]

仓库管理。

子命令:
  list                              列出全部仓库
  get <id>                          查看仓库详情
  add --name <名称> --path <目录> [参数...]
                                    注册仓库
  edit <id> [参数...]               局部更新仓库（未传字段保留原值）
  delete <id>                       删除仓库
  reorder <id1> <id2> ...           按给定顺序重排全部仓库

add / edit 参数:
  --name <名称>                     仓库名称
  --path <目录>                     仓库目录
  --close-mode <策略>               keep-open | countdown | close-immediately
  --countdown <秒>                  倒计时秒数 (1-3600)
  --run-mode <模式>                 console | embedded
  --ownership <归属>                detached | attached
  --placeholders-json <JSON>        占位符数组 JSON

别名: repos
`)
}

func (a *App) printCommandHelp(w io.Writer) {
	fmt.Fprintf(w, `用法: command-runner-cli command <子命令> [参数...]

命令管理（仅配置，不提供运行能力）。

子命令:
  list [--repo <repoId>]            列出命令（可按仓库过滤）
  get <id>                          查看命令详情
  add --repo <repoId> --name <名称> (--script <内容> | --script-file <路径>) [参数...]
                                    创建命令
  edit <id> [参数...]               局部更新命令（未传字段保留原值）
  delete <id>                       删除命令

add / edit 参数:
  --repo <repoId>                   所属仓库
  --name <名称>                     命令名称
  --script <内容>                   命令脚本内容
  --script-file <路径>              从文件读取命令脚本
  --parent <folderId>               挂入的收藏夹（默认仓库根）
  --note <备注>                     备注
  --shell <终端ID>                  终端（见 terminals list）
  --close-mode <策略>               keep-open | countdown | close-immediately
  --countdown <秒>                  倒计时秒数 (1-3600)
  --run-mode <模式>                 console | embedded
  --ownership <归属>                detached | attached
  --max-embedded-runs <数量>        内置空间同时运行上限 (0 表示不限制)
  --confirm-run[=true|false]        运行前二次确认
  --confirm-stop[=true|false]       停止前二次确认
  --notify[=true|false]             完成后系统通知
  --placeholders-json <JSON>        占位符数组 JSON

别名: commands / cmd
`)
}

func (a *App) printCollectionHelp(w io.Writer) {
	fmt.Fprintf(w, `用法: command-runner-cli collection <子命令> [参数...]

收藏夹管理。

子命令:
  list [--repo <repoId>]            列出收藏夹节点
  add --repo <repoId> --name <名称> [--parent <folderId>]
                                    创建收藏夹
  rename <folderId> --name <名称>    重命名收藏夹
  delete <folderId>                 删除（解散）收藏夹
  move <nodeId> --target <folderId> [--index <n>]
                                    移动命令或收藏夹节点

别名: collections / folder
`)
}

func (a *App) printQuickRunHelp(w io.Writer) {
	fmt.Fprintf(w, `用法: command-runner-cli quick-run <子命令> [参数...]

快捷运行条目管理（仅配置，不提供运行能力）。

子命令:
  list                              列出全部条目
  get <id>                          查看条目详情
  add --name <名称> --commands <id1,id2,...>
                                    创建条目
  edit <id> [--name <名称>] [--commands <id1,id2,...>]
                                    局部更新条目（未传字段保留原值）
  delete <id>                       删除条目

别名: quick-runs / qr
`)
}
