package cli

import (
	"fmt"
	"os"
	"strings"

	"fast-window-command-runner-cli/internal/client"
)

func (a *App) runCommand(opts globalOptions, args []string) error {
	if len(args) == 0 {
		return usageErrorf("缺少子命令: command list|get|add|edit|delete")
	}
	switch args[0] {
	case "-h", "--help":
		a.printCommandHelp(a.out)
		return nil
	case "list":
		return a.runCommandList(opts, args[1:])
	case "get":
		return a.runCommandGet(opts, args[1:])
	case "add":
		return a.runCommandAdd(opts, args[1:])
	case "edit":
		return a.runCommandEdit(opts, args[1:])
	case "delete":
		return a.runCommandDelete(opts, args[1:])
	default:
		return usageErrorf("未知的 command 子命令: %s", args[0])
	}
}

// commandFlags 收集 command add/edit 共用的参数。
type commandFlags struct {
	repo             *string
	name             *string
	script           *string
	scriptFile       *string
	parent           *string
	note             *string
	shell            *string
	closeMode        *string
	countdown        *int
	runMode          *string
	ownership        *string
	maxEmbeddedRuns  *int
	confirmRun       *bool
	confirmStop      *bool
	notify           *bool
	placeholdersJSON *string
}

func registerCommandFlags(fs *flagSet) commandFlags {
	return commandFlags{
		repo:             fs.String("repo", ""),
		name:             fs.String("name", ""),
		script:           fs.String("script", ""),
		scriptFile:       fs.String("script-file", ""),
		parent:           fs.String("parent", ""),
		note:             fs.String("note", ""),
		shell:            fs.String("shell", ""),
		closeMode:        fs.String("close-mode", ""),
		countdown:        fs.Int("countdown", 0),
		runMode:          fs.String("run-mode", ""),
		ownership:        fs.String("ownership", ""),
		maxEmbeddedRuns:  fs.Int("max-embedded-runs", 0),
		confirmRun:       fs.Bool("confirm-run"),
		confirmStop:      fs.Bool("confirm-stop"),
		notify:           fs.Bool("notify"),
		placeholdersJSON: fs.String("placeholders-json", ""),
	}
}

// ensureSingleScriptSource 校验 --script 与 --script-file 不会同时出现。
func ensureSingleScriptSource(fs *flagSet) error {
	if fs.Changed("script") && fs.Changed("script-file") {
		return usageErrorf("--script 与 --script-file 只能二选一")
	}
	return nil
}

// editableFlagNames 是 command edit 允许修改的参数集合。
var editableFlagNames = []string{
	"name", "script", "script-file", "note", "shell", "close-mode", "countdown",
	"run-mode", "ownership", "max-embedded-runs", "confirm-run", "confirm-stop",
	"notify", "placeholders-json",
}

// applyTo 把显式传入的参数覆盖到草案上，未传字段保持原值（用于局部更新）。
func (f commandFlags) applyTo(fs *flagSet, draft *client.CommandDraft) error {
	var applyErr error
	fs.Visit(func(name string) {
		if applyErr != nil {
			return
		}
		switch name {
		case "repo":
			draft.RepoID = strings.TrimSpace(*f.repo)
		case "name":
			draft.Name = *f.name
		case "script":
			draft.Script = *f.script
		case "script-file":
			bytes, err := os.ReadFile(*f.scriptFile)
			if err != nil {
				applyErr = fmt.Errorf("读取脚本文件失败: %w", err)
				return
			}
			draft.Script = string(bytes)
		case "parent":
			draft.ParentID = strings.TrimSpace(*f.parent)
		case "note":
			draft.Note = *f.note
		case "shell":
			draft.ShellID = *f.shell
		case "close-mode":
			draft.CloseMode = *f.closeMode
		case "countdown":
			draft.CountdownSeconds = *f.countdown
		case "run-mode":
			draft.RunMode = *f.runMode
		case "ownership":
			draft.ProcessOwnership = *f.ownership
		case "max-embedded-runs":
			draft.MaxEmbeddedRuns = *f.maxEmbeddedRuns
		case "confirm-run":
			draft.ConfirmBeforeRun = *f.confirmRun
		case "confirm-stop":
			draft.ConfirmBeforeStop = *f.confirmStop
		case "notify":
			draft.NotifyOnComplete = *f.notify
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

func (a *App) runCommandList(opts globalOptions, args []string) error {
	fs := newFlagSet()
	repoID := fs.String("repo", "")
	if err := a.parseFlags(fs, args, a.printCommandHelp); err != nil {
		return err
	}
	if len(fs.Args()) > 0 {
		return usageErrorf("command list 不接受位置参数")
	}
	api, err := a.newClient(opts)
	if err != nil {
		return err
	}
	commands, err := api.ListCommands(strings.TrimSpace(*repoID))
	if err != nil {
		return err
	}
	if opts.json {
		return a.writeJSON(map[string]any{"commands": commands})
	}
	if len(commands) == 0 {
		fmt.Fprintln(a.out, "暂无命令。")
		return nil
	}
	view := table{headers: []string{"ID", "仓库", "名称", "终端", "关闭策略", "运行模式"}}
	for _, item := range commands {
		view.addRow(item.ID, item.RepoID, item.Name, dashIfEmpty(item.ShellID),
			dashIfEmpty(item.CloseMode), dashIfEmpty(item.RunMode))
	}
	view.render(a.out)
	return nil
}

func (a *App) runCommandGet(opts globalOptions, args []string) error {
	fs := newFlagSet()
	if err := a.parseFlags(fs, args, a.printCommandHelp); err != nil {
		return err
	}
	if len(fs.Args()) != 1 {
		return usageErrorf("用法: command get <id>")
	}
	api, err := a.newClient(opts)
	if err != nil {
		return err
	}
	item, err := api.GetCommand(fs.Args()[0])
	if err != nil {
		return err
	}
	if opts.json {
		return a.writeJSON(item)
	}
	printCommandDetail(a, item)
	return nil
}

func (a *App) runCommandAdd(opts globalOptions, args []string) error {
	fs := newFlagSet()
	flags := registerCommandFlags(fs)
	if err := a.parseFlags(fs, args, a.printCommandHelp); err != nil {
		return err
	}
	if len(fs.Args()) > 0 {
		return usageErrorf("command add 不接受位置参数")
	}
	if strings.TrimSpace(*flags.repo) == "" {
		return usageErrorf("缺少必填参数 --repo")
	}
	if strings.TrimSpace(*flags.name) == "" {
		return usageErrorf("缺少必填参数 --name")
	}
	if err := ensureSingleScriptSource(fs); err != nil {
		return err
	}
	if !fs.AnyChanged("script", "script-file") {
		return usageErrorf("必须提供 --script 或 --script-file")
	}
	draft := client.CommandDraft{}
	if err := flags.applyTo(fs, &draft); err != nil {
		return err
	}
	if strings.TrimSpace(draft.Script) == "" {
		return usageErrorf("命令脚本不能为空")
	}
	api, err := a.newClient(opts)
	if err != nil {
		return err
	}
	item, err := api.CreateCommand(draft)
	if err != nil {
		return err
	}
	if opts.json {
		return a.writeJSON(item)
	}
	fmt.Fprintf(a.out, "已创建命令: %s (%s)\n", item.Name, item.ID)
	return nil
}

func (a *App) runCommandEdit(opts globalOptions, args []string) error {
	fs := newFlagSet()
	flags := registerCommandFlags(fs)
	if err := a.parseFlags(fs, args, a.printCommandHelp); err != nil {
		return err
	}
	if len(fs.Args()) != 1 {
		return usageErrorf("用法: command edit <id> [参数...]")
	}
	// 编辑语义是「原地修改」：所属仓库与树位置不可变，明确拒绝避免静默忽略。
	if fs.Changed("repo") {
		return usageErrorf("command edit 不支持 --repo（命令不能更换所属仓库）")
	}
	if fs.Changed("parent") {
		return usageErrorf("command edit 不支持 --parent；调整树位置请使用 collection move")
	}
	if !fs.AnyChanged(editableFlagNames...) {
		return usageErrorf("请至少指定一个要修改的参数")
	}
	if err := ensureSingleScriptSource(fs); err != nil {
		return err
	}
	id := fs.Args()[0]
	api, err := a.newClient(opts)
	if err != nil {
		return err
	}
	// 局部更新：先 GET 现有对象，只覆盖显式传入的字段再 PUT。
	existing, err := api.GetCommand(id)
	if err != nil {
		return err
	}
	draft := client.DraftFromCommand(existing)
	if err := flags.applyTo(fs, &draft); err != nil {
		return err
	}
	updated, err := api.UpdateCommand(id, draft)
	if err != nil {
		return err
	}
	if opts.json {
		return a.writeJSON(updated)
	}
	fmt.Fprintf(a.out, "已更新命令: %s (%s)\n", updated.Name, updated.ID)
	return nil
}

func (a *App) runCommandDelete(opts globalOptions, args []string) error {
	fs := newFlagSet()
	if err := a.parseFlags(fs, args, a.printCommandHelp); err != nil {
		return err
	}
	if len(fs.Args()) != 1 {
		return usageErrorf("用法: command delete <id>")
	}
	api, err := a.newClient(opts)
	if err != nil {
		return err
	}
	result, err := api.DeleteCommand(fs.Args()[0])
	if err != nil {
		return err
	}
	if opts.json {
		return a.writeJSON(result)
	}
	fmt.Fprintf(a.out, "已删除命令: %s\n", result.ID)
	return nil
}

// printCommandDetail 以人类可读格式输出命令详情。
func printCommandDetail(a *App, item client.Command) {
	fmt.Fprintf(a.out, "ID        : %s\n", item.ID)
	fmt.Fprintf(a.out, "仓库      : %s\n", item.RepoID)
	fmt.Fprintf(a.out, "名称      : %s\n", item.Name)
	fmt.Fprintf(a.out, "备注      : %s\n", dashIfEmpty(item.Note))
	fmt.Fprintf(a.out, "终端      : %s\n", dashIfEmpty(item.ShellID))
	fmt.Fprintf(a.out, "关闭策略  : %s\n", dashIfEmpty(item.CloseMode))
	fmt.Fprintf(a.out, "倒计时    : %s\n", countdownText(item.CountdownSeconds))
	fmt.Fprintf(a.out, "运行模式  : %s\n", dashIfEmpty(item.RunMode))
	fmt.Fprintf(a.out, "进程归属  : %s\n", dashIfEmpty(item.ProcessOwnership))
	fmt.Fprintf(a.out, "运行上限  : %s\n", maxEmbeddedRunsText(item.MaxEmbeddedRuns))
	fmt.Fprintf(a.out, "运行前确认: %s\n", boolText(item.ConfirmBeforeRun))
	fmt.Fprintf(a.out, "停止前确认: %s\n", boolText(item.ConfirmBeforeStop))
	fmt.Fprintf(a.out, "完成通知  : %s\n", boolText(item.NotifyOnComplete))
	fmt.Fprintf(a.out, "创建时间  : %s\n", dashIfEmpty(item.CreatedAt))
	fmt.Fprintf(a.out, "更新时间  : %s\n", dashIfEmpty(item.UpdatedAt))
	fmt.Fprintf(a.out, "脚本      :\n%s\n", indentBlock(item.Script, "  "))
	printPlaceholders(a, item.Placeholders)
}

func maxEmbeddedRunsText(limit int) string {
	if limit == 0 {
		return "不限制"
	}
	return fmt.Sprintf("%d", limit)
}

// indentBlock 给多行文本的每一行加缩进。
func indentBlock(text, prefix string) string {
	if text == "" {
		return prefix + "(空)"
	}
	lines := strings.Split(strings.ReplaceAll(text, "\r\n", "\n"), "\n")
	for index := range lines {
		lines[index] = prefix + lines[index]
	}
	return strings.Join(lines, "\n")
}
