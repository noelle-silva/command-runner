package cli

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
)

// fakeBackend 模拟 Command Runner 外部 HTTP API，用于端到端集成测试。
type fakeBackend struct {
	apiKey string
	mu     sync.Mutex
	nextID int

	repos       map[string]map[string]any
	repoOrder   []string
	commands    map[string]map[string]any
	commandList []string
	nodes       map[string]map[string]any
	quickRuns   map[string]map[string]any
	quickOrder  []string
}

func newFakeBackend(apiKey string) *fakeBackend {
	return &fakeBackend{
		apiKey:    apiKey,
		repos:     map[string]map[string]any{},
		commands:  map[string]map[string]any{},
		nodes:     map[string]map[string]any{},
		quickRuns: map[string]map[string]any{},
	}
}

func (f *fakeBackend) Server() *httptest.Server {
	return httptest.NewServer(http.HandlerFunc(f.handle))
}

func (f *fakeBackend) newID(prefix string) string {
	f.nextID++
	return fmt.Sprintf("%s-%04d", prefix, f.nextID)
}

func writeJSONResponse(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}

func writeError(w http.ResponseWriter, status int, code, message string) {
	writeJSONResponse(w, status, map[string]any{
		"error": map[string]any{"code": code, "message": message},
	})
}

func decodeBody(r *http.Request) (map[string]any, error) {
	var body map[string]any
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		return nil, err
	}
	return body, nil
}

func stringField(body map[string]any, name string) string {
	value, _ := body[name].(string)
	return value
}

func (f *fakeBackend) handle(w http.ResponseWriter, r *http.Request) {
	key := r.Header.Get("X-API-Key")
	if bearer := r.Header.Get("Authorization"); strings.HasPrefix(bearer, "Bearer ") {
		key = strings.TrimPrefix(bearer, "Bearer ")
	}
	if key != f.apiKey {
		switch {
		case strings.HasPrefix(r.URL.Path, "/api/v1/"):
			writeError(w, http.StatusUnauthorized, "unauthorized", "invalid or missing api key")
			return
		default:
			http.NotFound(w, r)
			return
		}
	}

	f.mu.Lock()
	defer f.mu.Unlock()

	path := strings.TrimPrefix(r.URL.Path, "/api/v1")
	switch {
	case path == "/health" && r.Method == http.MethodGet:
		writeJSONResponse(w, http.StatusOK, map[string]any{"ok": true, "time": "2025-01-01T00:00:00Z"})
	case path == "/terminals" && r.Method == http.MethodGet:
		writeJSONResponse(w, http.StatusOK, map[string]any{"shells": []map[string]any{
			{"id": "cmd", "name": "Command Prompt (cmd)", "builtin": true, "available": true, "exePath": "C:/Windows/System32/cmd.exe"},
			{"id": "pwsh", "name": "PowerShell 7 (pwsh)", "builtin": true, "available": false, "exePath": ""},
		}})
	case strings.HasPrefix(path, "/repos"):
		f.handleRepos(w, r, strings.TrimPrefix(path, "/repos"))
	case strings.HasPrefix(path, "/commands"):
		f.handleCommands(w, r, strings.TrimPrefix(path, "/commands"))
	case strings.HasPrefix(path, "/collections"):
		f.handleCollections(w, r, strings.TrimPrefix(path, "/collections"))
	case strings.HasPrefix(path, "/quick-runs"):
		f.handleQuickRuns(w, r, strings.TrimPrefix(path, "/quick-runs"))
	default:
		http.NotFound(w, r)
	}
}

func (f *fakeBackend) handleRepos(w http.ResponseWriter, r *http.Request, rest string) {
	switch {
	case rest == "" && r.Method == http.MethodGet:
		list := make([]map[string]any, 0, len(f.repoOrder))
		for _, id := range f.repoOrder {
			list = append(list, f.repos[id])
		}
		writeJSONResponse(w, http.StatusOK, map[string]any{"repos": list})
	case rest == "/reorder" && r.Method == http.MethodPost:
		body, err := decodeBody(r)
		if err != nil {
			writeError(w, http.StatusBadRequest, "bad_request", err.Error())
			return
		}
		rawIDs, _ := body["orderedIds"].([]any)
		if len(rawIDs) != len(f.repoOrder) {
			writeError(w, http.StatusBadRequest, "bad_request", "排序 ID 数量不一致")
			return
		}
		next := make([]string, 0, len(rawIDs))
		for _, raw := range rawIDs {
			id, _ := raw.(string)
			if _, ok := f.repos[id]; !ok {
				writeError(w, http.StatusBadRequest, "bad_request", "未知条目: "+id)
				return
			}
			next = append(next, id)
		}
		f.repoOrder = next
		writeJSONResponse(w, http.StatusOK, map[string]any{"ok": true})
	case rest == "" && r.Method == http.MethodPost:
		body, err := decodeBody(r)
		if err != nil {
			writeError(w, http.StatusBadRequest, "bad_request", err.Error())
			return
		}
		if stringField(body, "name") == "" || stringField(body, "path") == "" {
			writeError(w, http.StatusBadRequest, "bad_request", "仓库名称和路径不能为空")
			return
		}
		id := f.newID("repo")
		item := map[string]any{
			"id": id, "name": stringField(body, "name"), "path": stringField(body, "path"),
			"shellId": "", "closeMode": stringField(body, "closeMode"),
			"countdownSeconds": body["countdownSeconds"], "runMode": stringField(body, "runMode"),
			"processOwnership": stringField(body, "processOwnership"),
			"placeholders":     body["placeholders"], "createdAt": "2025-01-01T00:00:00Z",
		}
		f.repos[id] = item
		f.repoOrder = append(f.repoOrder, id)
		f.nodes[id] = map[string]any{
			"id": id, "repoId": id, "type": "folder", "name": "",
			"children": []any{}, "createdAt": "2025-01-01T00:00:00Z", "updatedAt": "2025-01-01T00:00:00Z",
		}
		writeJSONResponse(w, http.StatusCreated, item)
	default:
		id := strings.TrimPrefix(rest, "/")
		item, ok := f.repos[id]
		if !ok {
			writeError(w, http.StatusNotFound, "not_found", "未找到仓库: "+id)
			return
		}
		switch r.Method {
		case http.MethodGet:
			writeJSONResponse(w, http.StatusOK, item)
		case http.MethodPut:
			body, err := decodeBody(r)
			if err != nil {
				writeError(w, http.StatusBadRequest, "bad_request", err.Error())
				return
			}
			item["name"] = stringField(body, "name")
			item["path"] = stringField(body, "path")
			item["closeMode"] = stringField(body, "closeMode")
			item["countdownSeconds"] = body["countdownSeconds"]
			item["runMode"] = stringField(body, "runMode")
			item["processOwnership"] = stringField(body, "processOwnership")
			item["placeholders"] = body["placeholders"]
			writeJSONResponse(w, http.StatusOK, item)
		case http.MethodDelete:
			delete(f.repos, id)
			next := make([]string, 0, len(f.repoOrder))
			for _, existing := range f.repoOrder {
				if existing != id {
					next = append(next, existing)
				}
			}
			f.repoOrder = next
			writeJSONResponse(w, http.StatusOK, map[string]any{"deleted": true, "id": id})
		default:
			http.NotFound(w, r)
		}
	}
}

func (f *fakeBackend) handleCommands(w http.ResponseWriter, r *http.Request, rest string) {
	switch {
	case rest == "" && r.Method == http.MethodGet:
		repoID := r.URL.Query().Get("repoId")
		list := make([]map[string]any, 0, len(f.commandList))
		for _, id := range f.commandList {
			item := f.commands[id]
			if repoID != "" && item["repoId"] != repoID {
				continue
			}
			list = append(list, item)
		}
		writeJSONResponse(w, http.StatusOK, map[string]any{"commands": list})
	case rest == "" && r.Method == http.MethodPost:
		body, err := decodeBody(r)
		if err != nil {
			writeError(w, http.StatusBadRequest, "bad_request", err.Error())
			return
		}
		repoID := stringField(body, "repoId")
		if _, ok := f.repos[repoID]; !ok {
			writeError(w, http.StatusBadRequest, "bad_request", "仓库不存在: "+repoID)
			return
		}
		if stringField(body, "name") == "" || stringField(body, "script") == "" {
			writeError(w, http.StatusBadRequest, "bad_request", "命令名称和脚本不能为空")
			return
		}
		id := f.newID("cmd")
		item := map[string]any{
			"id": id, "repoId": repoID,
			"name": stringField(body, "name"), "script": stringField(body, "script"),
			"note":              stringField(body, "note"),
			"confirmBeforeRun":  body["confirmBeforeRun"],
			"confirmBeforeStop": body["confirmBeforeStop"],
			"notifyOnComplete":  body["notifyOnComplete"],
			"shellId":           stringField(body, "shellId"),
			"closeMode":         stringField(body, "closeMode"),
			"countdownSeconds":  body["countdownSeconds"],
			"runMode":           stringField(body, "runMode"),
			"processOwnership":  stringField(body, "processOwnership"),
			"maxEmbeddedRuns":   body["maxEmbeddedRuns"],
			"placeholders":      body["placeholders"],
			"createdAt":         "2025-01-01T00:00:00Z",
			"updatedAt":         "2025-01-01T00:00:00Z",
		}
		f.commands[id] = item
		f.commandList = append(f.commandList, id)
		parentID := stringField(body, "parentId")
		if parentID == "" {
			parentID = repoID
		}
		if parent, ok := f.nodes[parentID]; ok {
			parent["children"] = append(parent["children"].([]any), id)
		}
		writeJSONResponse(w, http.StatusCreated, item)
	default:
		id := strings.TrimPrefix(rest, "/")
		item, ok := f.commands[id]
		if !ok {
			writeError(w, http.StatusNotFound, "not_found", "未找到命令: "+id)
			return
		}
		switch r.Method {
		case http.MethodGet:
			writeJSONResponse(w, http.StatusOK, item)
		case http.MethodPut:
			body, err := decodeBody(r)
			if err != nil {
				writeError(w, http.StatusBadRequest, "bad_request", err.Error())
				return
			}
			if repoID := stringField(body, "repoId"); repoID != "" && repoID != item["repoId"] {
				writeError(w, http.StatusBadRequest, "bad_request", "命令不能更换所属仓库")
				return
			}
			item["name"] = stringField(body, "name")
			item["script"] = stringField(body, "script")
			item["note"] = stringField(body, "note")
			item["confirmBeforeRun"] = body["confirmBeforeRun"]
			item["confirmBeforeStop"] = body["confirmBeforeStop"]
			item["notifyOnComplete"] = body["notifyOnComplete"]
			item["shellId"] = stringField(body, "shellId")
			item["closeMode"] = stringField(body, "closeMode")
			item["countdownSeconds"] = body["countdownSeconds"]
			item["runMode"] = stringField(body, "runMode")
			item["processOwnership"] = stringField(body, "processOwnership")
			item["maxEmbeddedRuns"] = body["maxEmbeddedRuns"]
			item["placeholders"] = body["placeholders"]
			writeJSONResponse(w, http.StatusOK, item)
		case http.MethodDelete:
			delete(f.commands, id)
			next := make([]string, 0, len(f.commandList))
			for _, existing := range f.commandList {
				if existing != id {
					next = append(next, existing)
				}
			}
			f.commandList = next
			writeJSONResponse(w, http.StatusOK, map[string]any{"deleted": true, "id": id})
		default:
			http.NotFound(w, r)
		}
	}
}

func (f *fakeBackend) handleCollections(w http.ResponseWriter, r *http.Request, rest string) {
	switch {
	case rest == "" && r.Method == http.MethodGet:
		repoID := r.URL.Query().Get("repoId")
		nodes := map[string]any{}
		for id, node := range f.nodes {
			if repoID != "" && node["repoId"] != repoID {
				continue
			}
			nodes[id] = node
		}
		writeJSONResponse(w, http.StatusOK, map[string]any{"nodes": nodes})
	case rest == "/move" && r.Method == http.MethodPost:
		body, err := decodeBody(r)
		if err != nil {
			writeError(w, http.StatusBadRequest, "bad_request", err.Error())
			return
		}
		nodeID := stringField(body, "nodeId")
		targetID := stringField(body, "targetFolderId")
		target, ok := f.nodes[targetID]
		if !ok {
			writeError(w, http.StatusBadRequest, "bad_request", "目标收藏夹不存在: "+targetID)
			return
		}
		index := -1
		if raw, exists := body["index"]; exists && raw != nil {
			index = int(raw.(float64))
		}
		// 从原父级移除。
		for _, node := range f.nodes {
			children := node["children"].([]any)
			next := make([]any, 0, len(children))
			for _, child := range children {
				if child != nodeID {
					next = append(next, child)
				}
			}
			node["children"] = next
		}
		children := target["children"].([]any)
		at := index
		if at < 0 || at > len(children) {
			at = len(children)
		}
		next := make([]any, 0, len(children)+1)
		next = append(next, children[:at]...)
		next = append(next, nodeID)
		next = append(next, children[at:]...)
		target["children"] = next
		writeJSONResponse(w, http.StatusOK, map[string]any{"ok": true})
	case rest == "" && r.Method == http.MethodPost:
		body, err := decodeBody(r)
		if err != nil {
			writeError(w, http.StatusBadRequest, "bad_request", err.Error())
			return
		}
		repoID := stringField(body, "repoId")
		parentID := stringField(body, "parentId")
		if parentID == "" {
			parentID = repoID
		}
		parent, ok := f.nodes[parentID]
		if !ok {
			writeError(w, http.StatusBadRequest, "bad_request", "父收藏夹不存在: "+parentID)
			return
		}
		if stringField(body, "name") == "" {
			writeError(w, http.StatusBadRequest, "bad_request", "收藏夹名称不能为空")
			return
		}
		id := f.newID("folder")
		node := map[string]any{
			"id": id, "repoId": repoID, "type": "folder", "name": stringField(body, "name"),
			"children": []any{}, "createdAt": "2025-01-01T00:00:00Z", "updatedAt": "2025-01-01T00:00:00Z",
		}
		f.nodes[id] = node
		parent["children"] = append(parent["children"].([]any), id)
		writeJSONResponse(w, http.StatusCreated, node)
	default:
		id := strings.TrimPrefix(rest, "/")
		node, ok := f.nodes[id]
		if !ok {
			writeError(w, http.StatusNotFound, "not_found", "收藏夹不存在: "+id)
			return
		}
		switch r.Method {
		case http.MethodPut:
			body, err := decodeBody(r)
			if err != nil {
				writeError(w, http.StatusBadRequest, "bad_request", err.Error())
				return
			}
			node["name"] = stringField(body, "name")
			writeJSONResponse(w, http.StatusOK, node)
		case http.MethodDelete:
			delete(f.nodes, id)
			writeJSONResponse(w, http.StatusOK, map[string]any{"deleted": true, "id": id})
		default:
			http.NotFound(w, r)
		}
	}
}

func (f *fakeBackend) handleQuickRuns(w http.ResponseWriter, r *http.Request, rest string) {
	switch {
	case rest == "" && r.Method == http.MethodGet:
		list := make([]map[string]any, 0, len(f.quickOrder))
		for _, id := range f.quickOrder {
			list = append(list, f.quickRuns[id])
		}
		writeJSONResponse(w, http.StatusOK, map[string]any{"quickRuns": list})
	case rest == "" && r.Method == http.MethodPost:
		body, err := decodeBody(r)
		if err != nil {
			writeError(w, http.StatusBadRequest, "bad_request", err.Error())
			return
		}
		if stringField(body, "name") == "" {
			writeError(w, http.StatusBadRequest, "bad_request", "快捷运行名称不能为空")
			return
		}
		ids, _ := body["commandIds"].([]any)
		if len(ids) == 0 {
			writeError(w, http.StatusBadRequest, "bad_request", "请至少选择一条命令")
			return
		}
		id := f.newID("quickrun")
		item := map[string]any{
			"id": id, "name": stringField(body, "name"), "commandIds": ids,
			"createdAt": "2025-01-01T00:00:00Z", "updatedAt": "2025-01-01T00:00:00Z",
		}
		f.quickRuns[id] = item
		f.quickOrder = append(f.quickOrder, id)
		writeJSONResponse(w, http.StatusCreated, item)
	default:
		id := strings.TrimPrefix(rest, "/")
		item, ok := f.quickRuns[id]
		if !ok {
			writeError(w, http.StatusNotFound, "not_found", "未找到快捷运行: "+id)
			return
		}
		switch r.Method {
		case http.MethodGet:
			writeJSONResponse(w, http.StatusOK, item)
		case http.MethodPut:
			body, err := decodeBody(r)
			if err != nil {
				writeError(w, http.StatusBadRequest, "bad_request", err.Error())
				return
			}
			item["name"] = stringField(body, "name")
			item["commandIds"] = body["commandIds"]
			writeJSONResponse(w, http.StatusOK, item)
		case http.MethodDelete:
			delete(f.quickRuns, id)
			next := make([]string, 0, len(f.quickOrder))
			for _, existing := range f.quickOrder {
				if existing != id {
					next = append(next, existing)
				}
			}
			f.quickOrder = next
			writeJSONResponse(w, http.StatusOK, map[string]any{"deleted": true, "id": id})
		default:
			http.NotFound(w, r)
		}
	}
}
