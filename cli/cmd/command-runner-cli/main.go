// command-runner-cli 是 Command Runner 的独立外部控制管理 CLI。
//
// 仅提供仓库、命令、收藏夹与快捷运行条目的配置管理能力，
// 不包含任何命令运行/停止/重启等执行类接口。
package main

import (
	"os"

	"fast-window-command-runner-cli/internal/cli"
)

func main() {
	app := cli.New(os.Stdout, os.Stderr)
	os.Exit(app.Run(os.Args[1:]))
}
