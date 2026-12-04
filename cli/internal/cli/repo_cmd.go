package cli

import (
	"fmt"
	"strings"

	"fast-window-command-runner-cli/internal/client"
)

func (a *App) runRepo(opts globalOptions, args []string) error {
	if len(args) == 0 {
		return usageErrorf("缺少子命令: repo list|get|add|edit|delete|reorder")
	}
	switch args[0] {
	case "-h", "--help":
		a.printRepoHelp(a.out)
		return nil
	case "list":
		return a.runRepoList(opts, args[1:])
	case "get":
		return a.runRepoGet(opts, args[1:])
	case "add":
		return a.runRepoAdd(opts, args[1:])
	case "edit":
		return a.runRepoEdit(opts, args[1:])
	case "delete":
		return a.runRepoDelete(opts, args[1:])
	case "reorder":
		return a.runRepoReorder(opts, args[1:])
	default:
		return usageErrorf("未知的 repo 子命令: %s", args[0])
	}
}

// repoDraftFlags 收集 repo add/edit 共用的参数。
type repoDraftFlags struct {
	name             *string
	path             *string
	closeMode        *string
	countdown        *int
	runMode          *string
	ownership        *string
	placeholdersJSON *string
}

func registerRepoDraftFlags(fs *flagSet) repoDraftFlags {
	return repoDraftFlags{
		name:             fs.String("name", ""),
		path:             fs.String("path", ""),
		closeMode:        fs.String("close-mode", ""),
		countdown:        fs.Int("countdown", 0),
		runMode:          fs.String("run-mode", ""),
		ownership:        fs.String("ownership", ""),
		placeholdersJSON: fs.String("placeholders-json", ""),
	}
}

// applyTo 把显式传入的参数覆盖到草案上，未传字段保持原值（用于局部更新）。
func (f repoDraftFlags) applyTo(fs *flagSet, draft *client.RepoDraft) error {
	var applyErr error
	fs.Visit(func(name string) {
		if applyErr != nil {
			return
		}
		switch name {
		case "name":
			draft.Name = strings.TrimSpace(*f.name)
		case "path":
			draft.Path = strings.TrimSpace(*f.path)
		case "close-mode":
			draft.CloseMode = *f.closeMode
		case "countdown":
			draft.CountdownSeconds = *f.countdown
		case "run-mode":
			draft.RunMode = *f.runMode
		case "ownership":
			draft.ProcessOwnership = *f.ownership
		case "placeholders-json":
			placeholders, err := parsePlaceholdersJSON(*f.placeholdersJSON)
			if err != nil {
				applyErr = err
				return
			}
			draft.Placeholders = placeholders
		}
	})
	return applyErr
}

func (a *App) runRepoList(opts globalOptions, args []string) error {
	fs := newFlagSet()
	if err := a.parseFlags(fs, args, a.printRepoHelp); err != nil {
		return err
	}
	if len(fs.Args()) > 0 {
		return usageErrorf("repo list 不接受位置参数")
	}
	api, err := a.newClient(opts)
	if err != nil {
		return err
	}
	repos, err := api.ListRepos()
	if err != nil {
		return err
	}
	if opts.json {
		return a.writeJSON(map[string]any{"repos": repos})
	}
	if len(repos) == 0 {
		fmt.Fprintln(a.out, "暂无仓库。")
		return nil
	}
	view := table{headers: []string{"ID", "名称", "路径", "关闭策略", "倒计时", "运行模式", "归属"}}
	for _, item := range repos {
		view.addRow(item.ID, item.Name, item.Path, dashIfEmpty(item.CloseMode),
			countdownText(item.CountdownSeconds), dashIfEmpty(item.RunMode), dashIfEmpty(item.ProcessOwnership))
	}
	view.render(a.out)
	return nil
}

func (a *App) runRepoGet(opts globalOptions, args []string) error {
	fs := newFlagSet()
	if err := a.parseFlags(fs, args, a.printRepoHelp); err != nil {
		return err
	}
	if len(fs.Args()) != 1 {
		return usageErrorf("用法: repo get <id>")
	}
	api, err := a.newClient(opts)
	if err != nil {
		return err
	}
	item, err := api.GetRepo(fs.Args()[0])
	if err != nil {
		return err
	}
	if opts.json {
		return a.writeJSON(item)
	}
	printRepoDetail(a, item)
	return nil
}

func (a *App) runRepoAdd(opts globalOptions, args []string) error {
	fs := newFlagSet()
	flags := registerRepoDraftFlags(fs)
	if err := a.parseFlags(fs, args, a.printRepoHelp); err != nil {
		return err
	}
	if len(fs.Args()) > 0 {
		return usageErrorf("repo add 不接受位置参数")
	}
	if strings.TrimSpace(*flags.name) == "" {
		return usageErrorf("缺少必填参数 --name")
	}
	if strings.TrimSpace(*flags.path) == "" {
		return usageErrorf("缺少必填参数 --path")
	}

	draft := client.RepoDraft{}
	if err := flags.applyTo(fs, &draft); err != nil {
		return err
	}
	api, err := a.newClient(opts)
	if err != nil {
		return err
	}
	item, err := api.CreateRepo(draft)
	if err != nil {
		return err
	}
	if opts.json {
		return a.writeJSON(item)
	}
	fmt.Fprintf(a.out, "已创建仓库: %s (%s)\n", item.Name, item.ID)
	return nil
}

func (a *App) runRepoEdit(opts globalOptions, args []string) error {
	fs := newFlagSet()
	flags := registerRepoDraftFlags(fs)
	if err := a.parseFlags(fs, args, a.printRepoHelp); err != nil {
		return err
	}
	if len(fs.Args()) != 1 {
		return usageErrorf("用法: repo edit <id> [参数...]")
	}
	// Visit 精确枚举显式传入的参数；repo edit 的全部参数均可修改。
	if !fs.AnyChanged("name", "path", "close-mode", "countdown", "run-mode", "ownership", "placeholders-json") {
		return usageErrorf("请至少指定一个要修改的参数")
	}
	id := fs.Args()[0]
	api, err := a.newClient(opts)
	if err != nil {
		return err
	}
	// 局部更新：先 GET 现有对象，只覆盖显式传入的字段再 PUT。
	existing, err := api.GetRepo(id)
	if err != nil {
		return err
	}
	draft := client.DraftFromRepo(existing)
	if err := flags.applyTo(fs, &draft); err != nil {
		return err
	}
	updated, err := api.UpdateRepo(id, draft)
	if err != nil {
		return err
	}
	if opts.json {
		return a.writeJSON(updated)
	}
	fmt.Fprintf(a.out, "已更新仓库: %s (%s)\n", updated.Name, updated.ID)
	return nil
}

func (a *App) runRepoDelete(opts globalOptions, args []string) error {
	fs := newFlagSet()
	if err := a.parseFlags(fs, args, a.printRepoHelp); err != nil {
		return err
	}
	if len(fs.Args()) != 1 {
		return usageErrorf("用法: repo delete <id>")
	}
	api, err := a.newClient(opts)
	if err != nil {
		return err
	}
	result, err := api.DeleteRepo(fs.Args()[0])
	if err != nil {
		return err
	}
	if opts.json {
		return a.writeJSON(result)
	}
	fmt.Fprintf(a.out, "已删除仓库: %s\n", result.ID)
	return nil
}

func (a *App) runRepoReorder(opts globalOptions, args []string) error {
	fs := newFlagSet()
	if err := a.parseFlags(fs, args, a.printRepoHelp); err != nil {
		return err
	}
	ids := fs.Args()
	if len(ids) == 0 {
		return usageErrorf("用法: repo reorder <id1> <id2> ...")
	}
	api, err := a.newClient(opts)
	if err != nil {
		return err
	}
	if err := api.ReorderRepos(ids); err != nil {
		return err
	}
	if opts.json {
		return a.writeJSON(map[string]any{"ok": true})
	}
	fmt.Fprintf(a.out, "已按新顺序保存 %d 个仓库。\n", len(ids))
	return nil
}

// printRepoDetail 以人类可读格式输出仓库详情。
func printRepoDetail(a *App, item client.Repo) {
	fmt.Fprintf(a.out, "ID      : %s\n", item.ID)
	fmt.Fprintf(a.out, "名称    : %s\n", item.Name)
	fmt.Fprintf(a.out, "路径    : %s\n", item.Path)
	fmt.Fprintf(a.out, "终端    : %s\n", dashIfEmpty(item.ShellID))
	fmt.Fprintf(a.out, "关闭策略: %s\n", dashIfEmpty(item.CloseMode))
	fmt.Fprintf(a.out, "倒计时  : %s\n", countdownText(item.CountdownSeconds))
	fmt.Fprintf(a.out, "运行模式: %s\n", dashIfEmpty(item.RunMode))
	fmt.Fprintf(a.out, "进程归属: %s\n", dashIfEmpty(item.ProcessOwnership))
	fmt.Fprintf(a.out, "创建时间: %s\n", dashIfEmpty(item.CreatedAt))
	printPlaceholders(a, item.Placeholders)
}

// countdownText 格式化倒计时秒数。
func countdownText(seconds int) string {
	if seconds == 0 {
		return "-"
	}
	return fmt.Sprintf("%d 秒", seconds)
}
