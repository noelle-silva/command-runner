package cli

import (
	"fmt"
	"sort"
	"strings"

	"fast-window-command-runner-cli/internal/client"
)

func (a *App) runCollection(opts globalOptions, args []string) error {
	if len(args) == 0 {
		return usageErrorf("缺少子命令: collection list|add|rename|delete|move")
	}
	switch args[0] {
	case "-h", "--help":
		a.printCollectionHelp(a.out)
		return nil
	case "list":
		return a.runCollectionList(opts, args[1:])
	case "add":
		return a.runCollectionAdd(opts, args[1:])
	case "rename":
		return a.runCollectionRename(opts, args[1:])
	case "delete":
		return a.runCollectionDelete(opts, args[1:])
	case "move":
		return a.runCollectionMove(opts, args[1:])
	default:
		return usageErrorf("未知的 collection 子命令: %s", args[0])
	}
}

func (a *App) runCollectionList(opts globalOptions, args []string) error {
	fs := newFlagSet()
	repoID := fs.String("repo", "")
	if err := a.parseFlags(fs, args, a.printCollectionHelp); err != nil {
		return err
	}
	if len(fs.Args()) > 0 {
		return usageErrorf("collection list 不接受位置参数")
	}
	api, err := a.newClient(opts)
	if err != nil {
		return err
	}
	nodes, err := api.ListCollections(strings.TrimSpace(*repoID))
	if err != nil {
		return err
	}
	if opts.json {
		return a.writeJSON(map[string]any{"nodes": nodes})
	}
	if len(nodes) == 0 {
		fmt.Fprintln(a.out, "暂无收藏夹。")
		return nil
	}
	ids := make([]string, 0, len(nodes))
	for id := range nodes {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	view := table{headers: []string{"ID", "仓库", "名称", "子项数"}}
	for _, id := range ids {
		node := nodes[id]
		name := node.Name
		if node.ID == node.RepoID {
			name = "(仓库根)"
		} else {
			name = dashIfEmpty(name)
		}
		view.addRow(node.ID, node.RepoID, name, fmt.Sprintf("%d", len(node.Children)))
	}
	view.render(a.out)
	return nil
}

func (a *App) runCollectionAdd(opts globalOptions, args []string) error {
	fs := newFlagSet()
	repoID := fs.String("repo", "")
	parentID := fs.String("parent", "")
	name := fs.String("name", "")
	if err := a.parseFlags(fs, args, a.printCollectionHelp); err != nil {
		return err
	}
	if len(fs.Args()) > 0 {
		return usageErrorf("collection add 不接受位置参数")
	}
	if strings.TrimSpace(*repoID) == "" {
		return usageErrorf("缺少必填参数 --repo")
	}
	if strings.TrimSpace(*name) == "" {
		return usageErrorf("缺少必填参数 --name")
	}
	api, err := a.newClient(opts)
	if err != nil {
		return err
	}
	node, err := api.CreateCollection(strings.TrimSpace(*repoID), strings.TrimSpace(*parentID), strings.TrimSpace(*name))
	if err != nil {
		return err
	}
	if opts.json {
		return a.writeJSON(node)
	}
	fmt.Fprintf(a.out, "已创建收藏夹: %s (%s)\n", node.Name, node.ID)
	return nil
}

func (a *App) runCollectionRename(opts globalOptions, args []string) error {
	fs := newFlagSet()
	name := fs.String("name", "")
	if err := a.parseFlags(fs, args, a.printCollectionHelp); err != nil {
		return err
	}
	if len(fs.Args()) != 1 {
		return usageErrorf("用法: collection rename <folderId> --name <name>")
	}
	if strings.TrimSpace(*name) == "" {
		return usageErrorf("缺少必填参数 --name")
	}
	api, err := a.newClient(opts)
	if err != nil {
		return err
	}
	node, err := api.RenameCollection(fs.Args()[0], strings.TrimSpace(*name))
	if err != nil {
		return err
	}
	if opts.json {
		return a.writeJSON(node)
	}
	fmt.Fprintf(a.out, "已重命名收藏夹: %s (%s)\n", node.Name, node.ID)
	return nil
}

func (a *App) runCollectionDelete(opts globalOptions, args []string) error {
	fs := newFlagSet()
	if err := a.parseFlags(fs, args, a.printCollectionHelp); err != nil {
		return err
	}
	if len(fs.Args()) != 1 {
		return usageErrorf("用法: collection delete <folderId>")
	}
	api, err := a.newClient(opts)
	if err != nil {
		return err
	}
	result, err := api.DeleteCollection(fs.Args()[0])
	if err != nil {
		return err
	}
	if opts.json {
		return a.writeJSON(result)
	}
	fmt.Fprintf(a.out, "已删除收藏夹: %s\n", result.ID)
	return nil
}

func (a *App) runCollectionMove(opts globalOptions, args []string) error {
	fs := newFlagSet()
	target := fs.String("target", "")
	index := fs.Int("index", -1)
	if err := a.parseFlags(fs, args, a.printCollectionHelp); err != nil {
		return err
	}
	if len(fs.Args()) != 1 {
		return usageErrorf("用法: collection move <nodeId> --target <folderId> [--index <n>]")
	}
	if strings.TrimSpace(*target) == "" {
		return usageErrorf("缺少必填参数 --target")
	}
	request := client.MoveRequest{
		NodeID:         fs.Args()[0],
		TargetFolderID: strings.TrimSpace(*target),
	}
	if fs.Changed("index") {
		value := *index
		request.Index = &value
	}
	api, err := a.newClient(opts)
	if err != nil {
		return err
	}
	if err := api.MoveCollection(request); err != nil {
		return err
	}
	if opts.json {
		return a.writeJSON(map[string]any{"ok": true})
	}
	fmt.Fprintf(a.out, "已移动节点: %s\n", request.NodeID)
	return nil
}
