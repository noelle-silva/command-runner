package cli

import "fmt"

func (a *App) runTerminals(opts globalOptions, args []string) error {
	if len(args) == 0 {
		return usageErrorf("缺少子命令: terminals list")
	}
	switch args[0] {
	case "-h", "--help":
		a.printTerminalsHelp(a.out)
		return nil
	case "list":
		return a.runTerminalsList(opts, args[1:])
	default:
		return usageErrorf("未知的 terminals 子命令: %s", args[0])
	}
}

func (a *App) runTerminalsList(opts globalOptions, args []string) error {
	fs := newFlagSet()
	if err := a.parseFlags(fs, args, a.printTerminalsHelp); err != nil {
		return err
	}
	if len(fs.Args()) > 0 {
		return usageErrorf("terminals list 不接受位置参数")
	}

	api, err := a.newClient(opts)
	if err != nil {
		return err
	}
	shells, err := api.ListShells()
	if err != nil {
		return err
	}
	if opts.json {
		return a.writeJSON(map[string]any{"shells": shells})
	}
	if len(shells) == 0 {
		fmt.Fprintln(a.out, "没有可用的终端。")
		return nil
	}
	view := table{headers: []string{"ID", "名称", "内置", "可用", "程序路径"}}
	for _, shell := range shells {
		view.addRow(shell.ID, shell.Name, boolText(shell.Builtin), boolText(shell.Available), dashIfEmpty(shell.ExePath))
	}
	view.render(a.out)
	return nil
}
