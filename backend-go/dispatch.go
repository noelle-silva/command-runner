package main

import (
	"encoding/json"
	"fmt"
	"strings"
	"time"
)

// dispatch 是 RPC 方法路由：先按领域前缀分流到各模块处理器，再在模块内
// 精确匹配方法名。这样每个处理器的分支保持扁平，新增方法时只改对应领域。
func (svc *service) dispatch(method string, params json.RawMessage) (any, error) {
	// 外部控制配置 RPC 自带独立锁域：生命周期切换会阻塞等待 server.Shutdown，
	// 必须在获取 svc.mu 之前分流，避免与正在处理的 HTTP 请求互相等待。
	if strings.HasPrefix(method, externalAPIMethodPrefix) {
		return svc.dispatchExternalAPI(method, params)
	}

	svc.mu.Lock()
	defer svc.mu.Unlock()

	switch {
	case method == "commandRunner.health":
		return map[string]any{"ok": true, "dataDir": svc.dataDir, "time": time.Now().UTC().Format(time.RFC3339)}, nil
	case strings.HasPrefix(method, "commandRunner.settings."):
		return svc.dispatchSettings(method, params)
	case strings.HasPrefix(method, "commandRunner.terminals."), strings.HasPrefix(method, "commandRunner.shells."):
		return svc.dispatchShells(method, params)
	case strings.HasPrefix(method, "commandRunner.repos."):
		return svc.dispatchRepos(method, params)
	case strings.HasPrefix(method, "commandRunner.commands."):
		return svc.dispatchCommands(method, params)
	case strings.HasPrefix(method, "commandRunner.collections."):
		return svc.dispatchCollections(method, params)
	case strings.HasPrefix(method, "commandRunner.quickRuns."):
		return svc.dispatchQuickRuns(method, params)
	case strings.HasPrefix(method, "commandRunner.runs."):
		return svc.dispatchRuns(method, params)
	default:
		return nil, fmt.Errorf("unknown method: %s", method)
	}
}

func (svc *service) dispatchSettings(method string, params json.RawMessage) (any, error) {
	switch method {
	case "commandRunner.settings.get":
		return svc.readSettings()
	case "commandRunner.settings.save":
		var payload struct {
			DefaultShellID          string `json:"defaultShellId"`
			DefaultCloseMode        string `json:"defaultCloseMode"`
			DefaultCountdownSeconds int    `json:"defaultCountdownSeconds"`
			DefaultRunMode          string `json:"defaultRunMode"`
			DefaultProcessOwnership string `json:"defaultProcessOwnership"`
		}
		if err := json.Unmarshal(params, &payload); err != nil && len(params) > 0 {
			return nil, fmt.Errorf("invalid settings payload: %w", err)
		}
		return svc.saveGlobalSettings(payload.DefaultShellID, payload.DefaultCloseMode, payload.DefaultCountdownSeconds, payload.DefaultRunMode, payload.DefaultProcessOwnership)
	default:
		return nil, fmt.Errorf("unknown method: %s", method)
	}
}

func (svc *service) dispatchShells(method string, params json.RawMessage) (any, error) {
	switch method {
	case "commandRunner.terminals.list":
		return svc.listTerminals()
	case "commandRunner.shells.custom.add":
		var payload struct {
			Name         string `json:"name"`
			ExePath      string `json:"exePath"`
			ArgsTemplate string `json:"argsTemplate"`
		}
		if err := json.Unmarshal(params, &payload); err != nil {
			return nil, fmt.Errorf("invalid custom shell payload: %w", err)
		}
		return svc.addCustomShell(payload.Name, payload.ExePath, payload.ArgsTemplate)
	case "commandRunner.shells.custom.remove":
		var payload struct {
			ID string `json:"id"`
		}
		if err := json.Unmarshal(params, &payload); err != nil {
			return nil, fmt.Errorf("invalid custom shell payload: %w", err)
		}
		return svc.removeCustomShell(payload.ID)
	default:
		return nil, fmt.Errorf("unknown method: %s", method)
	}
}

func (svc *service) dispatchRepos(method string, params json.RawMessage) (any, error) {
	switch method {
	case "commandRunner.repos.list":
		return svc.listRepos()
	case "commandRunner.repos.create":
		var draft repoDraft
		if err := json.Unmarshal(params, &draft); err != nil {
			return nil, fmt.Errorf("invalid repo payload: %w", err)
		}
		return svc.createRepo(draft)
	case "commandRunner.repos.update":
		var payload struct {
			ID    string    `json:"id"`
			Draft repoDraft `json:"draft"`
		}
		if err := json.Unmarshal(params, &payload); err != nil {
			return nil, fmt.Errorf("invalid repo payload: %w", err)
		}
		return svc.updateRepo(payload.ID, payload.Draft)
	case "commandRunner.repos.delete":
		var payload struct {
			ID string `json:"id"`
		}
		if err := json.Unmarshal(params, &payload); err != nil {
			return nil, fmt.Errorf("invalid repo payload: %w", err)
		}
		return nil, svc.deleteRepo(payload.ID)
	case "commandRunner.repos.reorder":
		var payload struct {
			OrderedIDs []string `json:"orderedIds"`
		}
		if err := json.Unmarshal(params, &payload); err != nil {
			return nil, fmt.Errorf("invalid repo payload: %w", err)
		}
		return nil, svc.reorderRepos(payload.OrderedIDs)
	default:
		return nil, fmt.Errorf("unknown method: %s", method)
	}
}

func (svc *service) dispatchCommands(method string, params json.RawMessage) (any, error) {
	switch method {
	case "commandRunner.commands.list":
		var payload struct {
			RepoID string `json:"repoId"`
		}
		if err := json.Unmarshal(params, &payload); err != nil && len(params) > 0 {
			return nil, fmt.Errorf("invalid command query payload: %w", err)
		}
		return svc.listCommands(payload.RepoID)
	case "commandRunner.commands.create":
		var draft commandDraft
		if err := json.Unmarshal(params, &draft); err != nil {
			return nil, fmt.Errorf("invalid command payload: %w", err)
		}
		return svc.createCommand(draft)
	case "commandRunner.commands.update":
		var payload struct {
			ID    string       `json:"id"`
			Draft commandDraft `json:"draft"`
		}
		if err := json.Unmarshal(params, &payload); err != nil {
			return nil, fmt.Errorf("invalid command payload: %w", err)
		}
		return svc.updateCommand(payload.ID, payload.Draft)
	case "commandRunner.commands.delete":
		var payload struct {
			ID string `json:"id"`
		}
		if err := json.Unmarshal(params, &payload); err != nil {
			return nil, fmt.Errorf("invalid command payload: %w", err)
		}
		return nil, svc.deleteCommand(payload.ID)
	case "commandRunner.commands.run":
		var payload struct {
			ID                string            `json:"id"`
			PlaceholderValues map[string]string `json:"placeholderValues"`
		}
		if err := json.Unmarshal(params, &payload); err != nil {
			return nil, fmt.Errorf("invalid command payload: %w", err)
		}
		return svc.runCommandByMode(payload.ID, payload.PlaceholderValues)
	default:
		return nil, fmt.Errorf("unknown method: %s", method)
	}
}

func (svc *service) dispatchCollections(method string, params json.RawMessage) (any, error) {
	switch method {
	case "commandRunner.collections.list":
		return svc.listCollections()
	case "commandRunner.collections.create":
		var payload struct {
			RepoID   string `json:"repoId"`
			ParentID string `json:"parentId"`
			Name     string `json:"name"`
		}
		if err := json.Unmarshal(params, &payload); err != nil {
			return nil, fmt.Errorf("invalid collection payload: %w", err)
		}
		return svc.createCollectionFolder(payload.RepoID, payload.ParentID, payload.Name)
	case "commandRunner.collections.rename":
		var payload struct {
			FolderID string `json:"folderId"`
			Name     string `json:"name"`
		}
		if err := json.Unmarshal(params, &payload); err != nil {
			return nil, fmt.Errorf("invalid collection payload: %w", err)
		}
		return nil, svc.renameCollectionFolder(payload.FolderID, payload.Name)
	case "commandRunner.collections.delete":
		var payload struct {
			FolderID string `json:"folderId"`
		}
		if err := json.Unmarshal(params, &payload); err != nil {
			return nil, fmt.Errorf("invalid collection payload: %w", err)
		}
		return nil, svc.dissolveCollectionFolder(payload.FolderID)
	case "commandRunner.collections.move":
		var payload struct {
			NodeID         string `json:"nodeId"`
			TargetFolderID string `json:"targetFolderId"`
			Index          *int   `json:"index"`
		}
		if err := json.Unmarshal(params, &payload); err != nil {
			return nil, fmt.Errorf("invalid collection payload: %w", err)
		}
		index := -1
		if payload.Index != nil {
			index = *payload.Index
		}
		return nil, svc.moveCollectionNode(payload.NodeID, payload.TargetFolderID, index)
	default:
		return nil, fmt.Errorf("unknown method: %s", method)
	}
}

func (svc *service) dispatchQuickRuns(method string, params json.RawMessage) (any, error) {
	switch method {
	case "commandRunner.quickRuns.list":
		return svc.listQuickRuns()
	case "commandRunner.quickRuns.create":
		var payload struct {
			Name       string   `json:"name"`
			CommandIDs []string `json:"commandIds"`
		}
		if err := json.Unmarshal(params, &payload); err != nil {
			return nil, fmt.Errorf("invalid quick run payload: %w", err)
		}
		return svc.createQuickRun(payload.Name, payload.CommandIDs)
	case "commandRunner.quickRuns.update":
		var payload struct {
			ID         string   `json:"id"`
			Name       string   `json:"name"`
			CommandIDs []string `json:"commandIds"`
		}
		if err := json.Unmarshal(params, &payload); err != nil {
			return nil, fmt.Errorf("invalid quick run payload: %w", err)
		}
		return svc.updateQuickRun(payload.ID, payload.Name, payload.CommandIDs)
	case "commandRunner.quickRuns.delete":
		var payload struct {
			ID string `json:"id"`
		}
		if err := json.Unmarshal(params, &payload); err != nil {
			return nil, fmt.Errorf("invalid quick run payload: %w", err)
		}
		return nil, svc.deleteQuickRun(payload.ID)
	case "commandRunner.quickRuns.run":
		var payload struct {
			ID                string                       `json:"id"`
			PlaceholderValues map[string]map[string]string `json:"placeholderValues"`
		}
		if err := json.Unmarshal(params, &payload); err != nil {
			return nil, fmt.Errorf("invalid quick run payload: %w", err)
		}
		return svc.runQuickRun(payload.ID, payload.PlaceholderValues)
	default:
		return nil, fmt.Errorf("unknown method: %s", method)
	}
}

func (svc *service) dispatchRuns(method string, params json.RawMessage) (any, error) {
	switch method {
	case "commandRunner.runs.stop":
		var payload struct {
			RunID string `json:"runId"`
		}
		if err := json.Unmarshal(params, &payload); err != nil {
			return nil, fmt.Errorf("invalid run payload: %w", err)
		}
		return nil, svc.stopRun(payload.RunID)
	case "commandRunner.runs.restart":
		var payload struct {
			RunID             string            `json:"runId"`
			CommandID         string            `json:"commandId"`
			PlaceholderValues map[string]string `json:"placeholderValues"`
		}
		if err := json.Unmarshal(params, &payload); err != nil {
			return nil, fmt.Errorf("invalid restart payload: %w", err)
		}
		return svc.restartRun(payload.RunID, payload.CommandID, payload.PlaceholderValues)
	case "commandRunner.runs.list":
		return map[string]any{"runs": svc.runs.snapshot()}, nil
	default:
		return nil, fmt.Errorf("unknown method: %s", method)
	}
}
