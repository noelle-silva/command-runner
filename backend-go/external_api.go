package main

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net"
	"net/http"
	"strings"
	"sync"
	"time"
)

// 外部控制访问服务：固定本地回环监听，供外部 CLI 以 API Key 管理 Command Runner 数据。
// 安全红线：这里只暴露数据管理路由，绝不暴露任何执行/运行/停止/重启/进程查询能力。
const (
	externalAPIListenHost   = "127.0.0.1"
	externalAPIMaxBodyBytes = 2 << 20
	externalAPIContentType  = "application/json; charset=utf-8"
	externalAPIShutdownWait = 5 * time.Second
	externalAPIKeyPrefix    = "crk_"
	externalAPIMethodPrefix = "commandRunner.externalApi."
)

// externalAPIStatus 是外部控制服务的当前状态快照；Enabled 表示配置意图，Running 表示实际监听。
type externalAPIStatus struct {
	Enabled bool   `json:"enabled"`
	Running bool   `json:"running"`
	Address string `json:"address"`
	Port    int    `json:"port"`
	Error   string `json:"error"`
}

// externalAPI 持有外部 HTTP 服务的监听器与生效 Key。
// 锁域刻意与 svc.mu 分离：ctrl 串行化生命周期切换，mu 只保护短状态读写；
// 关闭/替换服务的阻塞等待期间绝不持有 svc.mu，避免与请求处理互相等待。
type externalAPIManager struct {
	ctrl sync.Mutex
	mu   sync.Mutex

	server   *http.Server
	listener net.Listener
	apiKey   string
	port     int
	enabled  bool
	lastErr  string
}

func newExternalAPIManager() *externalAPIManager {
	return &externalAPIManager{}
}

// status 返回当前状态快照。Port/Address 只在真实监听时返回，未监听时为 0/空串。
func (api *externalAPIManager) status() externalAPIStatus {
	api.mu.Lock()
	defer api.mu.Unlock()
	status := externalAPIStatus{Enabled: api.enabled, Error: api.lastErr}
	if api.server != nil && api.listener != nil {
		status.Running = true
		status.Address = api.listener.Addr().String()
		status.Port = api.port
	}
	return status
}

// runningOn 判断服务是否正在指定端口上监听。
func (api *externalAPIManager) runningOn(port int) bool {
	api.mu.Lock()
	defer api.mu.Unlock()
	return api.server != nil && api.port == port
}

// rotateKey 在保持监听不中断的前提下热更新生效 Key。
func (api *externalAPIManager) rotateKey(key string) {
	api.mu.Lock()
	defer api.mu.Unlock()
	api.apiKey = key
	api.enabled = true
	api.lastErr = ""
}

// markFailure 记录一次启动失败；Enabled 保持配置意图（只用于启用流程）。
func (api *externalAPIManager) markFailure(err error) {
	api.mu.Lock()
	defer api.mu.Unlock()
	api.enabled = true
	api.lastErr = err.Error()
}

// markDisabled 在配置关闭时重置状态。
func (api *externalAPIManager) markDisabled() {
	api.mu.Lock()
	defer api.mu.Unlock()
	api.enabled = false
	api.lastErr = ""
}

// adopt 接管已绑定的监听器并开始服务，返回需要关闭的旧 server（若有）。
// 调用方必须在 ctrl 锁内调用。
func (api *externalAPIManager) adopt(server *http.Server, listener net.Listener, port int, key string) *http.Server {
	api.mu.Lock()
	previous := api.server
	api.server = server
	api.listener = listener
	api.port = port
	api.apiKey = key
	api.enabled = true
	api.lastErr = ""
	api.mu.Unlock()

	go api.serve(server, listener)
	return previous
}

// serve 运行 HTTP 服务；非预期退出时记录错误并回到未监听状态。
func (api *externalAPIManager) serve(server *http.Server, listener net.Listener) {
	err := server.Serve(listener)
	if err == nil || errors.Is(err, http.ErrServerClosed) {
		return
	}
	api.mu.Lock()
	defer api.mu.Unlock()
	if api.server != server {
		return
	}
	api.server = nil
	api.listener = nil
	api.port = 0
	api.apiKey = ""
	api.lastErr = fmt.Sprintf("外部控制服务异常退出: %v", err)
}

// shutdown 优雅关闭当前服务并重置运行状态。调用方必须在 ctrl 锁内调用；
// 阻塞等待期间不持有 mu，正在处理的请求可正常完成。
func (api *externalAPIManager) shutdown() {
	api.mu.Lock()
	server := api.server
	api.mu.Unlock()

	if server != nil {
		shutdownExternalServer(server)
	}

	api.mu.Lock()
	defer api.mu.Unlock()
	api.server = nil
	api.listener = nil
	api.port = 0
	api.apiKey = ""
	api.enabled = false
	api.lastErr = ""
}

// authorized 校验请求携带的 Key 是否与当前生效 Key 一致（常量时间比较）。
func (api *externalAPIManager) authorized(r *http.Request) bool {
	provided := externalAPIRequestKey(r)
	if provided == "" {
		return false
	}
	api.mu.Lock()
	expected := api.apiKey
	api.mu.Unlock()
	if expected == "" {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(provided), []byte(expected)) == 1
}

// externalAPIRequestKey 从 Authorization: Bearer <key> 或 X-API-Key 提取 Key。
func externalAPIRequestKey(r *http.Request) string {
	if authorization := r.Header.Get("Authorization"); authorization != "" {
		if scheme, value, ok := strings.Cut(authorization, " "); ok && strings.EqualFold(scheme, "Bearer") {
			if key := strings.TrimSpace(value); key != "" {
				return key
			}
		}
	}
	return strings.TrimSpace(r.Header.Get("X-API-Key"))
}

func shutdownExternalServer(server *http.Server) {
	ctx, cancel := context.WithTimeout(context.Background(), externalAPIShutdownWait)
	defer cancel()
	_ = server.Shutdown(ctx)
}

func bindExternalListener(port int) (net.Listener, error) {
	listener, err := net.Listen("tcp", fmt.Sprintf("%s:%d", externalAPIListenHost, port))
	if err != nil {
		return nil, fmt.Errorf("监听 %s:%d 失败: %w", externalAPIListenHost, port, err)
	}
	return listener, nil
}

func newExternalHTTPServer(svc *service) *http.Server {
	return &http.Server{
		Handler:           svc.externalAPIHandler(),
		ReadHeaderTimeout: 5 * time.Second,
	}
}

// validateExternalAPIConfig 校验外部控制配置：启用时端口与 Key 都必须合法；关闭时允许端口为 0。
func validateExternalAPIConfig(enabled bool, port int, apiKey string) error {
	if !enabled {
		if port != 0 && !validExternalAPIPort(port) {
			return fmt.Errorf("外部控制端口必须在 1-%d 之间", 65535)
		}
		if apiKey == "" {
			return nil
		}
		return validateExternalAPIKey(apiKey)
	}
	if !validExternalAPIPort(port) {
		return fmt.Errorf("外部控制端口必须在 1-%d 之间", 65535)
	}
	return validateExternalAPIKey(apiKey)
}

// startExternalAPIFromSettings 在 sidecar 启动时按 settings.json 自动启用外部控制服务。
// 任何失败（配置非法、端口被占用）只记录日志与状态，绝不让 sidecar 启动失败。
func (svc *service) startExternalAPIFromSettings() {
	settings, err := svc.readSettings()
	if err != nil {
		log.Printf("external api: 读取设置失败: %v", err)
		return
	}
	api := svc.externalAPI
	config := settings.ExternalAPI
	if !config.Enabled {
		api.markDisabled()
		return
	}

	api.ctrl.Lock()
	defer api.ctrl.Unlock()

	if err := validateExternalAPIConfig(true, config.Port, config.APIKey); err != nil {
		api.markFailure(err)
		log.Printf("external api 未启动: %v", err)
		return
	}
	if api.runningOn(config.Port) {
		api.rotateKey(config.APIKey)
		return
	}
	listener, err := bindExternalListener(config.Port)
	if err != nil {
		api.markFailure(err)
		log.Printf("external api 未启动: %v", err)
		return
	}
	api.adopt(newExternalHTTPServer(svc), listener, config.Port, config.APIKey)
	log.Printf("external api listening on %s:%d", externalAPIListenHost, config.Port)
}

// stopExternalService 是生命周期收尾入口：优雅关闭外部 HTTP 服务。
func (svc *service) stopExternalService() {
	api := svc.externalAPI
	api.ctrl.Lock()
	defer api.ctrl.Unlock()
	api.shutdown()
}

// saveExternalAPISettings 是外部控制配置的唯一写入口。
// 顺序保证：先完成目标端口绑定，再持久化配置，最后切换监听；
// 因此绑定失败既不会覆盖已保存配置，也不会影响正在运行的原服务。
func (svc *service) saveExternalAPISettings(enabled bool, port int, apiKey string) (map[string]any, error) {
	apiKey = strings.TrimSpace(apiKey)
	if err := validateExternalAPIConfig(enabled, port, apiKey); err != nil {
		return nil, err
	}

	api := svc.externalAPI
	api.ctrl.Lock()
	defer api.ctrl.Unlock()

	if !enabled {
		settings, err := svc.writeExternalAPISettings(externalAPISettings{Enabled: false, Port: port, APIKey: apiKey})
		if err != nil {
			return nil, err
		}
		api.shutdown()
		return externalAPISaveResult(settings, api.status()), nil
	}

	if api.runningOn(port) {
		settings, err := svc.writeExternalAPISettings(externalAPISettings{Enabled: true, Port: port, APIKey: apiKey})
		if err != nil {
			return nil, err
		}
		api.rotateKey(apiKey)
		return externalAPISaveResult(settings, api.status()), nil
	}

	listener, err := bindExternalListener(port)
	if err != nil {
		// 绑定失败时既不覆盖磁盘配置，也不改动原服务的运行状态；错误直接随 RPC 返回给调用方。
		return nil, err
	}
	settings, err := svc.writeExternalAPISettings(externalAPISettings{Enabled: true, Port: port, APIKey: apiKey})
	if err != nil {
		_ = listener.Close()
		return nil, err
	}
	if previous := api.adopt(newExternalHTTPServer(svc), listener, port, apiKey); previous != nil {
		shutdownExternalServer(previous)
	}
	return externalAPISaveResult(settings, api.status()), nil
}

func externalAPISaveResult(settings appSettings, status externalAPIStatus) map[string]any {
	return map[string]any{"settings": settings, "status": status}
}

// writeExternalAPISettings 在 svc.mu 保护下读取当前设置并只替换 ExternalAPI 字段后落盘。
func (svc *service) writeExternalAPISettings(config externalAPISettings) (appSettings, error) {
	svc.mu.Lock()
	defer svc.mu.Unlock()
	settings, err := svc.readSettings()
	if err != nil {
		return appSettings{}, err
	}
	settings.ExternalAPI = config
	if err := svc.writeSettings(settings); err != nil {
		return appSettings{}, err
	}
	return settings, nil
}

// dispatchExternalAPI 处理外部控制配置相关内部 RPC。
// 由 dispatch 在获取 svc.mu 之前分流：生命周期切换会阻塞等待 server.Shutdown，
// 若持有 svc.mu 会与正在处理的 HTTP 请求互相等待。
func (svc *service) dispatchExternalAPI(method string, params json.RawMessage) (any, error) {
	switch method {
	case "commandRunner.externalApi.status":
		return svc.externalAPI.status(), nil

	case "commandRunner.externalApi.generateKey":
		key, err := generateExternalAPIKey()
		if err != nil {
			return nil, err
		}
		// 只生成不落盘：由用户在界面点保存时经 save 生效。
		return map[string]any{"apiKey": key}, nil

	case "commandRunner.externalApi.save":
		var payload struct {
			Enabled bool   `json:"enabled"`
			Port    int    `json:"port"`
			APIKey  string `json:"apiKey"`
		}
		if err := json.Unmarshal(params, &payload); err != nil {
			return nil, fmt.Errorf("invalid external api payload: %w", err)
		}
		return svc.saveExternalAPISettings(payload.Enabled, payload.Port, payload.APIKey)

	default:
		return nil, fmt.Errorf("unknown method: %s", method)
	}
}

// externalAPIHandler 构造外部 HTTP 路由表。所有路径统一经过鉴权中间件。
func (svc *service) externalAPIHandler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/v1/health", svc.externalAPIHealth)
	mux.HandleFunc("GET /api/v1/terminals", svc.externalAPITerminals)

	mux.HandleFunc("GET /api/v1/repos", svc.externalAPIListRepos)
	mux.HandleFunc("POST /api/v1/repos", svc.externalAPICreateRepo)
	mux.HandleFunc("POST /api/v1/repos/reorder", svc.externalAPIReorderRepos)
	mux.HandleFunc("GET /api/v1/repos/{id}", svc.externalAPIGetRepo)
	mux.HandleFunc("PUT /api/v1/repos/{id}", svc.externalAPIUpdateRepo)
	mux.HandleFunc("DELETE /api/v1/repos/{id}", svc.externalAPIDeleteRepo)

	mux.HandleFunc("GET /api/v1/commands", svc.externalAPIListCommands)
	mux.HandleFunc("POST /api/v1/commands", svc.externalAPICreateCommand)
	mux.HandleFunc("GET /api/v1/commands/{id}", svc.externalAPIGetCommand)
	mux.HandleFunc("PUT /api/v1/commands/{id}", svc.externalAPIUpdateCommand)
	mux.HandleFunc("DELETE /api/v1/commands/{id}", svc.externalAPIDeleteCommand)

	mux.HandleFunc("GET /api/v1/collections", svc.externalAPIListCollections)
	mux.HandleFunc("POST /api/v1/collections", svc.externalAPICreateCollection)
	mux.HandleFunc("POST /api/v1/collections/move", svc.externalAPIMoveCollection)
	mux.HandleFunc("PUT /api/v1/collections/{id}", svc.externalAPIRenameCollection)
	mux.HandleFunc("DELETE /api/v1/collections/{id}", svc.externalAPIDissolveCollection)

	mux.HandleFunc("GET /api/v1/quick-runs", svc.externalAPIListQuickRuns)
	mux.HandleFunc("POST /api/v1/quick-runs", svc.externalAPICreateQuickRun)
	mux.HandleFunc("GET /api/v1/quick-runs/{id}", svc.externalAPIGetQuickRun)
	mux.HandleFunc("PUT /api/v1/quick-runs/{id}", svc.externalAPIUpdateQuickRun)
	mux.HandleFunc("DELETE /api/v1/quick-runs/{id}", svc.externalAPIDeleteQuickRun)

	// 其余全部路径（含执行类路径）一律 404，绝不注册执行相关路由。
	mux.HandleFunc("/", svc.externalAPINotFound)
	return svc.externalAPIAuth(mux)
}

func (svc *service) externalAPIAuth(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", externalAPIContentType)
		if !svc.externalAPI.authorized(r) {
			writeExternalError(w, http.StatusUnauthorized, "unauthorized", "invalid or missing api key")
			return
		}
		next.ServeHTTP(w, r)
	})
}

func (svc *service) externalAPINotFound(w http.ResponseWriter, _ *http.Request) {
	writeExternalError(w, http.StatusNotFound, "not_found", "not found")
}

func writeExternalJSON(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", externalAPIContentType)
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}

func writeExternalError(w http.ResponseWriter, status int, code, message string) {
	writeExternalJSON(w, status, map[string]any{
		"error": map[string]any{"code": code, "message": message},
	})
}

// externalAPIReadJSON 限制请求体大小并严格解码 JSON；失败时直接写出 400。
func externalAPIReadJSON(w http.ResponseWriter, r *http.Request, target any) bool {
	r.Body = http.MaxBytesReader(w, r.Body, externalAPIMaxBodyBytes)
	if err := json.NewDecoder(r.Body).Decode(target); err != nil {
		writeExternalError(w, http.StatusBadRequest, "invalid_json", fmt.Sprintf("请求体不是合法的 JSON: %v", err))
		return false
	}
	return true
}

// emitExternalDataChanged 通知 UI 数据已被外部调用修改，触发实时刷新。
func (svc *service) emitExternalDataChanged(resource string) {
	svc.emitEvent(map[string]any{
		"name":     "data.changed",
		"source":   "external-api",
		"resource": resource,
	})
}

// ---- 只读查询辅助：均要求调用方已持有 svc.mu ----

func (svc *service) loadRepoByID(id string) (repo, bool, error) {
	doc, err := svc.loadRepos()
	if err != nil {
		return repo{}, false, err
	}
	for _, item := range doc.Repos {
		if item.ID == id {
			return item, true, nil
		}
	}
	return repo{}, false, nil
}

func (svc *service) loadCommandByID(id string) (command, bool, error) {
	doc, err := svc.loadCommands()
	if err != nil {
		return command{}, false, err
	}
	for _, item := range doc.Commands {
		if item.ID == id {
			return item, true, nil
		}
	}
	return command{}, false, nil
}

func (svc *service) loadQuickRunByID(id string) (quickRun, bool, error) {
	doc, err := svc.loadQuickRuns()
	if err != nil {
		return quickRun{}, false, err
	}
	for _, item := range doc.QuickRuns {
		if item.ID == id {
			return item, true, nil
		}
	}
	return quickRun{}, false, nil
}

func (svc *service) loadCollectionByID(id string) (*collectionNode, bool, error) {
	doc, err := svc.loadCollections()
	if err != nil {
		return nil, false, err
	}
	node, ok := doc.Nodes[id]
	if !ok || node == nil {
		return nil, false, nil
	}
	return node, true, nil
}

// ---- HTTP handlers ----

func (svc *service) externalAPIHealth(w http.ResponseWriter, _ *http.Request) {
	writeExternalJSON(w, http.StatusOK, map[string]any{"ok": true, "time": nowText()})
}

func (svc *service) externalAPITerminals(w http.ResponseWriter, _ *http.Request) {
	svc.mu.Lock()
	result, err := svc.listTerminals()
	svc.mu.Unlock()
	if err != nil {
		writeExternalError(w, http.StatusInternalServerError, "internal_error", err.Error())
		return
	}
	writeExternalJSON(w, http.StatusOK, result)
}

func (svc *service) externalAPIListRepos(w http.ResponseWriter, _ *http.Request) {
	svc.mu.Lock()
	result, err := svc.listRepos()
	svc.mu.Unlock()
	if err != nil {
		writeExternalError(w, http.StatusInternalServerError, "internal_error", err.Error())
		return
	}
	writeExternalJSON(w, http.StatusOK, result)
}

func (svc *service) externalAPIGetRepo(w http.ResponseWriter, r *http.Request) {
	svc.mu.Lock()
	item, exists, err := svc.loadRepoByID(r.PathValue("id"))
	svc.mu.Unlock()
	if err != nil {
		writeExternalError(w, http.StatusInternalServerError, "internal_error", err.Error())
		return
	}
	if !exists {
		writeExternalError(w, http.StatusNotFound, "not_found", "repo not found")
		return
	}
	writeExternalJSON(w, http.StatusOK, item)
}

func (svc *service) externalAPICreateRepo(w http.ResponseWriter, r *http.Request) {
	var draft repoDraft
	if !externalAPIReadJSON(w, r, &draft) {
		return
	}
	svc.mu.Lock()
	item, err := svc.createRepo(draft)
	svc.mu.Unlock()
	if err != nil {
		writeExternalError(w, http.StatusBadRequest, "invalid_request", err.Error())
		return
	}
	svc.emitExternalDataChanged("repos")
	writeExternalJSON(w, http.StatusCreated, item)
}

func (svc *service) externalAPIUpdateRepo(w http.ResponseWriter, r *http.Request) {
	var draft repoDraft
	if !externalAPIReadJSON(w, r, &draft) {
		return
	}
	id := r.PathValue("id")
	svc.mu.Lock()
	_, exists, findErr := svc.loadRepoByID(id)
	var item repo
	var updateErr error
	if findErr == nil && exists {
		item, updateErr = svc.updateRepo(id, draft)
	}
	svc.mu.Unlock()
	if findErr != nil {
		writeExternalError(w, http.StatusInternalServerError, "internal_error", findErr.Error())
		return
	}
	if !exists {
		writeExternalError(w, http.StatusNotFound, "not_found", "repo not found")
		return
	}
	if updateErr != nil {
		writeExternalError(w, http.StatusBadRequest, "invalid_request", updateErr.Error())
		return
	}
	svc.emitExternalDataChanged("repos")
	writeExternalJSON(w, http.StatusOK, item)
}

func (svc *service) externalAPIDeleteRepo(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	svc.mu.Lock()
	_, exists, findErr := svc.loadRepoByID(id)
	var deleteErr error
	if findErr == nil && exists {
		deleteErr = svc.deleteRepo(id)
	}
	svc.mu.Unlock()
	if findErr != nil {
		writeExternalError(w, http.StatusInternalServerError, "internal_error", findErr.Error())
		return
	}
	if !exists {
		writeExternalError(w, http.StatusNotFound, "not_found", "repo not found")
		return
	}
	if deleteErr != nil {
		writeExternalError(w, http.StatusBadRequest, "invalid_request", deleteErr.Error())
		return
	}
	svc.emitExternalDataChanged("repos")
	writeExternalJSON(w, http.StatusOK, map[string]any{"deleted": true, "id": id})
}

func (svc *service) externalAPIReorderRepos(w http.ResponseWriter, r *http.Request) {
	var payload struct {
		OrderedIDs []string `json:"orderedIds"`
	}
	if !externalAPIReadJSON(w, r, &payload) {
		return
	}
	svc.mu.Lock()
	err := svc.reorderRepos(payload.OrderedIDs)
	svc.mu.Unlock()
	if err != nil {
		writeExternalError(w, http.StatusBadRequest, "invalid_request", err.Error())
		return
	}
	svc.emitExternalDataChanged("repos")
	writeExternalJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (svc *service) externalAPIListCommands(w http.ResponseWriter, r *http.Request) {
	repoID := strings.TrimSpace(r.URL.Query().Get("repoId"))
	svc.mu.Lock()
	result, err := svc.listCommands(repoID)
	svc.mu.Unlock()
	if err != nil {
		writeExternalError(w, http.StatusInternalServerError, "internal_error", err.Error())
		return
	}
	writeExternalJSON(w, http.StatusOK, result)
}

func (svc *service) externalAPIGetCommand(w http.ResponseWriter, r *http.Request) {
	svc.mu.Lock()
	item, exists, err := svc.loadCommandByID(r.PathValue("id"))
	svc.mu.Unlock()
	if err != nil {
		writeExternalError(w, http.StatusInternalServerError, "internal_error", err.Error())
		return
	}
	if !exists {
		writeExternalError(w, http.StatusNotFound, "not_found", "command not found")
		return
	}
	writeExternalJSON(w, http.StatusOK, item)
}

func (svc *service) externalAPICreateCommand(w http.ResponseWriter, r *http.Request) {
	var draft commandDraft
	if !externalAPIReadJSON(w, r, &draft) {
		return
	}
	svc.mu.Lock()
	item, err := svc.createCommand(draft)
	svc.mu.Unlock()
	if err != nil {
		writeExternalError(w, http.StatusBadRequest, "invalid_request", err.Error())
		return
	}
	svc.emitExternalDataChanged("commands")
	writeExternalJSON(w, http.StatusCreated, item)
}

func (svc *service) externalAPIUpdateCommand(w http.ResponseWriter, r *http.Request) {
	var draft commandDraft
	if !externalAPIReadJSON(w, r, &draft) {
		return
	}
	id := r.PathValue("id")
	svc.mu.Lock()
	existing, exists, findErr := svc.loadCommandByID(id)
	var item command
	var updateErr error
	if findErr == nil && exists {
		// 编辑场景允许省略 repoId：回填现有归属；显式传入不同仓库仍按既有规则拒绝。
		if strings.TrimSpace(draft.RepoID) == "" {
			draft.RepoID = existing.RepoID
		}
		item, updateErr = svc.updateCommand(id, draft)
	}
	svc.mu.Unlock()
	if findErr != nil {
		writeExternalError(w, http.StatusInternalServerError, "internal_error", findErr.Error())
		return
	}
	if !exists {
		writeExternalError(w, http.StatusNotFound, "not_found", "command not found")
		return
	}
	if updateErr != nil {
		writeExternalError(w, http.StatusBadRequest, "invalid_request", updateErr.Error())
		return
	}
	svc.emitExternalDataChanged("commands")
	writeExternalJSON(w, http.StatusOK, item)
}

func (svc *service) externalAPIDeleteCommand(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	svc.mu.Lock()
	_, exists, findErr := svc.loadCommandByID(id)
	var deleteErr error
	if findErr == nil && exists {
		deleteErr = svc.deleteCommand(id)
	}
	svc.mu.Unlock()
	if findErr != nil {
		writeExternalError(w, http.StatusInternalServerError, "internal_error", findErr.Error())
		return
	}
	if !exists {
		writeExternalError(w, http.StatusNotFound, "not_found", "command not found")
		return
	}
	if deleteErr != nil {
		writeExternalError(w, http.StatusBadRequest, "invalid_request", deleteErr.Error())
		return
	}
	svc.emitExternalDataChanged("commands")
	writeExternalJSON(w, http.StatusOK, map[string]any{"deleted": true, "id": id})
}

func (svc *service) externalAPIListCollections(w http.ResponseWriter, r *http.Request) {
	repoID := strings.TrimSpace(r.URL.Query().Get("repoId"))
	svc.mu.Lock()
	doc, err := svc.loadCollections()
	svc.mu.Unlock()
	if err != nil {
		writeExternalError(w, http.StatusInternalServerError, "internal_error", err.Error())
		return
	}
	nodes := doc.Nodes
	if repoID != "" {
		filtered := make(map[string]*collectionNode, len(nodes))
		for id, node := range nodes {
			if node != nil && node.RepoID == repoID {
				filtered[id] = node
			}
		}
		nodes = filtered
	}
	writeExternalJSON(w, http.StatusOK, map[string]any{"nodes": nodes})
}

func (svc *service) externalAPICreateCollection(w http.ResponseWriter, r *http.Request) {
	var payload struct {
		RepoID   string `json:"repoId"`
		ParentID string `json:"parentId"`
		Name     string `json:"name"`
	}
	if !externalAPIReadJSON(w, r, &payload) {
		return
	}
	if strings.TrimSpace(payload.ParentID) == "" {
		payload.ParentID = payload.RepoID
	}
	svc.mu.Lock()
	node, err := svc.createCollectionFolder(payload.RepoID, payload.ParentID, payload.Name)
	svc.mu.Unlock()
	if err != nil {
		writeExternalError(w, http.StatusBadRequest, "invalid_request", err.Error())
		return
	}
	svc.emitExternalDataChanged("collections")
	writeExternalJSON(w, http.StatusCreated, node)
}

func (svc *service) externalAPIRenameCollection(w http.ResponseWriter, r *http.Request) {
	var payload struct {
		Name string `json:"name"`
	}
	if !externalAPIReadJSON(w, r, &payload) {
		return
	}
	id := r.PathValue("id")
	svc.mu.Lock()
	_, exists, findErr := svc.loadCollectionByID(id)
	var renameErr error
	var node *collectionNode
	if findErr == nil && exists {
		renameErr = svc.renameCollectionFolder(id, payload.Name)
		if renameErr == nil {
			node, _, _ = svc.loadCollectionByID(id)
		}
	}
	svc.mu.Unlock()
	if findErr != nil {
		writeExternalError(w, http.StatusInternalServerError, "internal_error", findErr.Error())
		return
	}
	if !exists {
		writeExternalError(w, http.StatusNotFound, "not_found", "collection not found")
		return
	}
	if renameErr != nil {
		writeExternalError(w, http.StatusBadRequest, "invalid_request", renameErr.Error())
		return
	}
	svc.emitExternalDataChanged("collections")
	writeExternalJSON(w, http.StatusOK, node)
}

func (svc *service) externalAPIDissolveCollection(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	svc.mu.Lock()
	_, exists, findErr := svc.loadCollectionByID(id)
	var dissolveErr error
	if findErr == nil && exists {
		dissolveErr = svc.dissolveCollectionFolder(id)
	}
	svc.mu.Unlock()
	if findErr != nil {
		writeExternalError(w, http.StatusInternalServerError, "internal_error", findErr.Error())
		return
	}
	if !exists {
		writeExternalError(w, http.StatusNotFound, "not_found", "collection not found")
		return
	}
	if dissolveErr != nil {
		writeExternalError(w, http.StatusBadRequest, "invalid_request", dissolveErr.Error())
		return
	}
	svc.emitExternalDataChanged("collections")
	writeExternalJSON(w, http.StatusOK, map[string]any{"deleted": true, "id": id})
}

func (svc *service) externalAPIMoveCollection(w http.ResponseWriter, r *http.Request) {
	var payload struct {
		NodeID         string `json:"nodeId"`
		TargetFolderID string `json:"targetFolderId"`
		Index          *int   `json:"index"`
	}
	if !externalAPIReadJSON(w, r, &payload) {
		return
	}
	index := -1
	if payload.Index != nil {
		index = *payload.Index
	}
	svc.mu.Lock()
	err := svc.moveCollectionNode(payload.NodeID, payload.TargetFolderID, index)
	svc.mu.Unlock()
	if err != nil {
		writeExternalError(w, http.StatusBadRequest, "invalid_request", err.Error())
		return
	}
	svc.emitExternalDataChanged("collections")
	writeExternalJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (svc *service) externalAPIListQuickRuns(w http.ResponseWriter, _ *http.Request) {
	svc.mu.Lock()
	result, err := svc.listQuickRuns()
	svc.mu.Unlock()
	if err != nil {
		writeExternalError(w, http.StatusInternalServerError, "internal_error", err.Error())
		return
	}
	writeExternalJSON(w, http.StatusOK, result)
}

func (svc *service) externalAPIGetQuickRun(w http.ResponseWriter, r *http.Request) {
	svc.mu.Lock()
	item, exists, err := svc.loadQuickRunByID(r.PathValue("id"))
	svc.mu.Unlock()
	if err != nil {
		writeExternalError(w, http.StatusInternalServerError, "internal_error", err.Error())
		return
	}
	if !exists {
		writeExternalError(w, http.StatusNotFound, "not_found", "quick run not found")
		return
	}
	writeExternalJSON(w, http.StatusOK, item)
}

func (svc *service) externalAPICreateQuickRun(w http.ResponseWriter, r *http.Request) {
	var payload struct {
		Name       string   `json:"name"`
		CommandIDs []string `json:"commandIds"`
	}
	if !externalAPIReadJSON(w, r, &payload) {
		return
	}
	svc.mu.Lock()
	item, err := svc.createQuickRun(payload.Name, payload.CommandIDs)
	svc.mu.Unlock()
	if err != nil {
		writeExternalError(w, http.StatusBadRequest, "invalid_request", err.Error())
		return
	}
	svc.emitExternalDataChanged("quickRuns")
	writeExternalJSON(w, http.StatusCreated, item)
}

func (svc *service) externalAPIUpdateQuickRun(w http.ResponseWriter, r *http.Request) {
	var payload struct {
		Name       string   `json:"name"`
		CommandIDs []string `json:"commandIds"`
	}
	if !externalAPIReadJSON(w, r, &payload) {
		return
	}
	id := r.PathValue("id")
	svc.mu.Lock()
	_, exists, findErr := svc.loadQuickRunByID(id)
	var item quickRun
	var updateErr error
	if findErr == nil && exists {
		item, updateErr = svc.updateQuickRun(id, payload.Name, payload.CommandIDs)
	}
	svc.mu.Unlock()
	if findErr != nil {
		writeExternalError(w, http.StatusInternalServerError, "internal_error", findErr.Error())
		return
	}
	if !exists {
		writeExternalError(w, http.StatusNotFound, "not_found", "quick run not found")
		return
	}
	if updateErr != nil {
		writeExternalError(w, http.StatusBadRequest, "invalid_request", updateErr.Error())
		return
	}
	svc.emitExternalDataChanged("quickRuns")
	writeExternalJSON(w, http.StatusOK, item)
}

func (svc *service) externalAPIDeleteQuickRun(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	svc.mu.Lock()
	_, exists, findErr := svc.loadQuickRunByID(id)
	var deleteErr error
	if findErr == nil && exists {
		deleteErr = svc.deleteQuickRun(id)
	}
	svc.mu.Unlock()
	if findErr != nil {
		writeExternalError(w, http.StatusInternalServerError, "internal_error", findErr.Error())
		return
	}
	if !exists {
		writeExternalError(w, http.StatusNotFound, "not_found", "quick run not found")
		return
	}
	if deleteErr != nil {
		writeExternalError(w, http.StatusBadRequest, "invalid_request", deleteErr.Error())
		return
	}
	svc.emitExternalDataChanged("quickRuns")
	writeExternalJSON(w, http.StatusOK, map[string]any{"deleted": true, "id": id})
}
