package cli

import (
	"fmt"
	"strings"

	"fast-window-command-runner-cli/internal/client"
)

func (a *App) runQuickRun(opts globalOptions, args []string) error {
	if len(args) == 0 {
		return usageErrorf("缺少子命令: quick-run list|get|add|edit|delete")
	}
	switch args[0] {
	case "-h", "--help":
		a.printQuickRunHelp(a.out)
		return nil
	case "list":
		return a.runQuickRunList(opts, args[1:])
	case "get":
		return a.runQuickRunGet(opts, args[1:])
	case "add":
		return a.runQuickRunAdd(opts, args[1:])
	case "edit":
		return a.runQuickRunEdit(opts, args[1:])
	case "delete":
		return a.runQuickRunDelete(opts, args[1:])
	default:
		return usageErrorf("未知的 quick-run 子命令: %s", args[0])
	}
}

// parseCommandIDs 解析逗号分隔的命令 ID 列表。
func parseCommandIDs(raw string) []string {
	parts := strings.Split(raw, ",")
	result := make([]string, 0, len(parts))
	for _, part := range parts {
		part = strings.TrimSpace(part)
		if part != "" {
			result = append(result, part)
		}
	}
	return result
}

func (a *App) runQuickRunList(opts globalOptions, args []string) error {
	fs := newFlagSet()
	if err := a.parseFlags(fs, args, a.printQuickRunHelp); err != nil {
		return err
	}
	if len(fs.Args()) > 0 {
		return usageErrorf("quick-run list 不接受位置参数")
	}
	api, err := a.newClient(opts)
	if err != nil {
		return err
	}
	items, err := api.ListQuickRuns()
	if err != nil {
		return err
	}
	if opts.json {
		return a.writeJSON(map[string]any{"quickRuns": items})
	}
	if len(items) == 0 {
		fmt.Fprintln(a.out, "暂无快捷运行条目。")
		return nil
	}
	view := table{headers: []string{"ID", "名称", "命令"}}
	for _, item := range items {
		view.addRow(item.ID, item.Name, strings.Join(item.CommandIDs, ", "))
	}
	view.render(a.out)
	return nil
}

func (a *App) runQuickRunGet(opts globalOptions, args []string) error {
	fs := newFlagSet()
	if err := a.parseFlags(fs, args, a.printQuickRunHelp); err != nil {
		return err
	}
	if len(fs.Args()) != 1 {
		return usageErrorf("用法: quick-run get <id>")
	}
	api, err := a.newClient(opts)
	if err != nil {
		return err
	}
	item, err := api.GetQuickRun(fs.Args()[0])
	if err != nil {
		return err
	}
	if opts.json {
		return a.writeJSON(item)
	}
	printQuickRunDetail(a, item)
	return nil
}

func (a *App) runQuickRunAdd(opts globalOptions, args []string) error {
	fs := newFlagSet()
	name := fs.String("name", "")
	commands := fs.String("commands", "")
	if err := a.parseFlags(fs, args, a.printQuickRunHelp); err != nil {
		return err
	}
	if len(fs.Args()) > 0 {
		return usageErrorf("quick-run add 不接受位置参数")
	}
	if strings.TrimSpace(*name) == "" {
		return usageErrorf("缺少必填参数 --name")
	}
	ids := parseCommandIDs(*commands)
	if len(ids) == 0 {
		return usageErrorf("缺少必填参数 --commands（逗号分隔的命令 ID）")
	}
	api, err := a.newClient(opts)
	if err != nil {
		return err
	}
	item, err := api.CreateQuickRun(strings.TrimSpace(*name), ids)
	if err != nil {
		return err
	}
	if opts.json {
		return a.writeJSON(item)
	}
	fmt.Fprintf(a.out, "已创建快捷运行: %s (%s)\n", item.Name, item.ID)
	return nil
}

func (a *App) runQuickRunEdit(opts globalOptions, args []string) error {
	fs := newFlagSet()
	name := fs.String("name", "")
	commands := fs.String("commands", "")
	if err := a.parseFlags(fs, args, a.printQuickRunHelp); err != nil {
		return err
	}
	if len(fs.Args()) != 1 {
		return usageErrorf("用法: quick-run edit <id> [--name <name>] [--commands <id1,id2,...>]")
	}
	if !fs.Changed("name") && !fs.Changed("commands") {
		return usageErrorf("请至少指定 --name 或 --commands")
	}
	id := fs.Args()[0]
	api, err := a.newClient(opts)
	if err != nil {
		return err
	}
	// 局部更新：先 GET 现有对象，只覆盖显式传入的字段再 PUT。
	existing, err := api.GetQuickRun(id)
	if err != nil {
		return err
	}
	newName := existing.Name
	if fs.Changed("name") {
		newName = strings.TrimSpace(*name)
	}
	newIDs := existing.CommandIDs
	if fs.Changed("commands") {
		newIDs = parseCommandIDs(*commands)
	}
	updated, err := api.UpdateQuickRun(id, newName, newIDs)
	if err != nil {
		return err
	}
	if opts.json {
		return a.writeJSON(updated)
	}
	fmt.Fprintf(a.out, "已更新快捷运行: %s (%s)\n", updated.Name, updated.ID)
	return nil
}

func (a *App) runQuickRunDelete(opts globalOptions, args []string) error {
	fs := newFlagSet()
	if err := a.parseFlags(fs, args, a.printQuickRunHelp); err != nil {
		return err
	}
	if len(fs.Args()) != 1 {
		return usageErrorf("用法: quick-run delete <id>")
	}
	api, err := a.newClient(opts)
	if err != nil {
		return err
	}
	result, err := api.DeleteQuickRun(fs.Args()[0])
	if err != nil {
		return err
	}
	if opts.json {
		return a.writeJSON(result)
	}
	fmt.Fprintf(a.out, "已删除快捷运行: %s\n", result.ID)
	return nil
}

func printQuickRunDetail(a *App, item client.QuickRun) {
	fmt.Fprintf(a.out, "ID      : %s\n", item.ID)
	fmt.Fprintf(a.out, "名称    : %s\n", item.Name)
	fmt.Fprintf(a.out, "命令    : %s\n", dashIfEmpty(strings.Join(item.CommandIDs, ", ")))
	fmt.Fprintf(a.out, "创建时间: %s\n", dashIfEmpty(item.CreatedAt))
	fmt.Fprintf(a.out, "更新时间: %s\n", dashIfEmpty(item.UpdatedAt))
}
