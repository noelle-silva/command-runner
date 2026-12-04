package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
)

// ---- 测试基建 ----

func freePort(t *testing.T) int {
	t.Helper()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	port := listener.Addr().(*net.TCPAddr).Port
	if err := listener.Close(); err != nil {
		t.Fatal(err)
	}
	return port
}

func mustGenerateExternalKey(t *testing.T) string {
	t.Helper()
	key, err := generateExternalAPIKey()
	if err != nil {
		t.Fatal(err)
	}
	return key
}

// startTestExternalAPI 直接启用外部控制服务（绕过 RPC 落盘），返回监听端口。
func startTestExternalAPI(t *testing.T, svc *service, key string) int {
	t.Helper()
	port := freePort(t)
	result, err := svc.saveExternalAPISettings(true, port, key)
	if err != nil {
		t.Fatalf("save external api settings: %v", err)
	}
	status := result["status"].(externalAPIStatus)
	if !status.Running || status.Port != port {
		t.Fatalf("unexpected status after enable: %+v", status)
	}
	t.Cleanup(svc.stopExternalService)
	return port
}

type externalAPIClient struct {
	t    *testing.T
	base string
	key  string
}

func newExternalAPIClient(t *testing.T, port int, key string) *externalAPIClient {
	t.Helper()
	return &externalAPIClient{t: t, base: fmt.Sprintf("http://127.0.0.1:%d", port), key: key}
}

// do 发起一次请求并断言状态码；auth 为 nil 时不带任何鉴权头。
func (c *externalAPIClient) do(method, path string, body any, auth func(*http.Request), wantStatus int) []byte {
	c.t.Helper()
	var reader io.Reader
	if body != nil {
		encoded, err := json.Marshal(body)
		if err != nil {
			c.t.Fatal(err)
		}
		reader = bytes.NewReader(encoded)
	}
	request, err := http.NewRequest(method, c.base+path, reader)
	if err != nil {
		c.t.Fatal(err)
	}
	if body != nil {
		request.Header.Set("Content-Type", "application/json")
	}
	if auth == nil {
		request.Header.Set("Authorization", "Bearer "+c.key)
	} else {
		auth(request)
	}
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		c.t.Fatal(err)
	}
	defer response.Body.Close()
	payload, err := io.ReadAll(response.Body)
	if err != nil {
		c.t.Fatal(err)
	}
	if response.StatusCode != wantStatus {
		c.t.Fatalf("%s %s = %d, want %d: %s", method, path, response.StatusCode, wantStatus, payload)
	}
	if got := response.Header.Get("Content-Type"); got != externalAPIContentType {
		c.t.Fatalf("%s %s content-type = %q, want %q", method, path, got, externalAPIContentType)
	}
	return payload
}

func (c *externalAPIClient) get(path string, wantStatus int) []byte {
	c.t.Helper()
	return c.do(http.MethodGet, path, nil, nil, wantStatus)
}

func (c *externalAPIClient) send(method, path string, body any, wantStatus int) []byte {
	c.t.Helper()
	return c.do(method, path, body, nil, wantStatus)
}

func decodeExternal[T any](t *testing.T, payload []byte) T {
	t.Helper()
	var value T
	if err := json.Unmarshal(payload, &value); err != nil {
		t.Fatalf("decode %s: %v", payload, err)
	}
	return value
}

func assertExternalError(t *testing.T, payload []byte, code string) {
	t.Helper()
	body := decodeExternal[map[string]map[string]string](t, payload)
	if body["error"]["code"] != code {
		t.Fatalf("error code = %q, want %q: %s", body["error"]["code"], code, payload)
	}
}

func newExternalTestRepo(t *testing.T, svc *service, name string) repo {
	t.Helper()
	dir := filepath.Join(svc.dataDir, name)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	item, err := svc.createRepo(repoDraft{Name: name, Path: dir})
	if err != nil {
		t.Fatal(err)
	}
	return item
}

// ---- 1. 鉴权测试 ----

func TestExternalAPIAuth(t *testing.T) {
	svc := newTestService(t)
	key := mustGenerateExternalKey(t)
	port := startTestExternalAPI(t, svc, key)
	client := newExternalAPIClient(t, port, key)

	// 无 Key：401
	payload := client.do(http.MethodGet, "/api/v1/health", nil, func(*http.Request) {}, http.StatusUnauthorized)
	assertExternalError(t, payload, "unauthorized")

	// 错误 Key：401
	payload = client.do(http.MethodGet, "/api/v1/health", nil, func(r *http.Request) {
		r.Header.Set("Authorization", "Bearer crk_wrong-key-wrong-key-wrong-key")
	}, http.StatusUnauthorized)
	assertExternalError(t, payload, "unauthorized")

	// 正确 Bearer Token：200
	client.do(http.MethodGet, "/api/v1/health", nil, func(r *http.Request) {
		r.Header.Set("Authorization", "Bearer "+key)
	}, http.StatusOK)

	// 正确 X-API-Key：200
	client.do(http.MethodGet, "/api/v1/health", nil, func(r *http.Request) {
		r.Header.Set("X-API-Key", key)
	}, http.StatusOK)

	// 错误 X-API-Key：401
	client.do(http.MethodGet, "/api/v1/health", nil, func(r *http.Request) {
		r.Header.Set("X-API-Key", "crk_wrong-key-wrong-key-wrong-key")
	}, http.StatusUnauthorized)

	// 非 Bearer scheme 不被接受
	client.do(http.MethodGet, "/api/v1/health", nil, func(r *http.Request) {
		r.Header.Set("Authorization", "Basic "+key)
	}, http.StatusUnauthorized)

	// 写接口同样鉴权：不带 Key 的 POST 不得落库
	client.do(http.MethodPost, "/api/v1/repos", repoDraft{Name: "x", Path: svc.dataDir},
		func(*http.Request) {}, http.StatusUnauthorized)
	doc, err := svc.loadRepos()
	if err != nil {
		t.Fatal(err)
	}
	if len(doc.Repos) != 0 {
		t.Fatalf("unauthorized write must not persist: %+v", doc.Repos)
	}
}

func TestExternalAPIRequiresAuthOnUnknownPaths(t *testing.T) {
	svc := newTestService(t)
	key := mustGenerateExternalKey(t)
	port := startTestExternalAPI(t, svc, key)
	client := newExternalAPIClient(t, port, key)

	// 未鉴权的执行类路径同样先被 401 拦截
	client.do(http.MethodPost, "/api/v1/commands/cmd-1/run", nil, func(*http.Request) {}, http.StatusUnauthorized)
}

// ---- 2. 生命周期测试 ----

func TestExternalAPILifecycle(t *testing.T) {
	svc := newTestService(t)

	// 默认关闭：settings 中 ExternalAPI 为零值
	settings, err := svc.readSettings()
	if err != nil {
		t.Fatal(err)
	}
	if settings.ExternalAPI.Enabled || settings.ExternalAPI.Port != 0 {
		t.Fatalf("default external api config = %+v", settings.ExternalAPI)
	}
	status := svc.externalAPI.status()
	if status.Enabled || status.Running {
		t.Fatalf("default status = %+v", status)
	}

	// 生成 Key：格式与长度
	generated, err := svc.dispatch("commandRunner.externalApi.generateKey", nil)
	if err != nil {
		t.Fatal(err)
	}
	key := generated.(map[string]any)["apiKey"].(string)
	if !strings.HasPrefix(key, "crk_") || len(key) != len("crk_")+64 {
		t.Fatalf("generated key = %q", key)
	}
	// 生成不落盘
	settings, err = svc.readSettings()
	if err != nil {
		t.Fatal(err)
	}
	if settings.ExternalAPI.APIKey != "" {
		t.Fatalf("generateKey must not persist: %+v", settings.ExternalAPI)
	}

	// 启用监听随机空闲端口
	port := freePort(t)
	result, err := svc.dispatch("commandRunner.externalApi.save", mustJSON(t, map[string]any{
		"enabled": true, "port": port, "apiKey": key,
	}))
	if err != nil {
		t.Fatal(err)
	}
	saveResult := result.(map[string]any)
	status = saveResult["status"].(externalAPIStatus)
	if !status.Enabled || !status.Running || status.Port != port || status.Error != "" {
		t.Fatalf("status after enable = %+v", status)
	}
	if !strings.HasPrefix(status.Address, "127.0.0.1:") {
		t.Fatalf("external api must bind loopback, address = %q", status.Address)
	}
	t.Cleanup(svc.stopExternalService)
	client := newExternalAPIClient(t, port, key)
	client.get("/api/v1/health", http.StatusOK)

	// 同端口换 Key：无中断热更新，旧 Key 立即失效
	rotatedKey := mustGenerateExternalKey(t)
	if _, err := svc.dispatch("commandRunner.externalApi.save", mustJSON(t, map[string]any{
		"enabled": true, "port": port, "apiKey": rotatedKey,
	})); err != nil {
		t.Fatal(err)
	}
	client.key = rotatedKey
	client.get("/api/v1/health", http.StatusOK)
	client.do(http.MethodGet, "/api/v1/health", nil, func(r *http.Request) {
		r.Header.Set("Authorization", "Bearer "+key)
	}, http.StatusUnauthorized)

	// 换端口重启：新端口可用，旧端口关闭
	newPort := freePort(t)
	if _, err := svc.dispatch("commandRunner.externalApi.save", mustJSON(t, map[string]any{
		"enabled": true, "port": newPort, "apiKey": rotatedKey,
	})); err != nil {
		t.Fatal(err)
	}
	status = svc.externalAPI.status()
	if status.Port != newPort || !status.Running {
		t.Fatalf("status after port change = %+v", status)
	}
	newExternalAPIClient(t, newPort, rotatedKey).get("/api/v1/health", http.StatusOK)
	if response, err := http.Get(fmt.Sprintf("http://127.0.0.1:%d/api/v1/health", port)); err == nil {
		response.Body.Close()
		if response.StatusCode == http.StatusOK {
			t.Fatal("old port should be closed after switching")
		}
	}

	// 端口占用冲突：明确报错，已保存配置与原服务均不受影响
	blocker, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer blocker.Close()
	occupiedPort := blocker.Addr().(*net.TCPAddr).Port
	conflictKey := mustGenerateExternalKey(t)
	if _, err := svc.dispatch("commandRunner.externalApi.save", mustJSON(t, map[string]any{
		"enabled": true, "port": occupiedPort, "apiKey": conflictKey,
	})); err == nil {
		t.Fatal("expected bind conflict error")
	}
	settings, err = svc.readSettings()
	if err != nil {
		t.Fatal(err)
	}
	if !settings.ExternalAPI.Enabled || settings.ExternalAPI.Port != newPort || settings.ExternalAPI.APIKey != rotatedKey {
		t.Fatalf("failed save must not overwrite persisted config: %+v", settings.ExternalAPI)
	}
	status = svc.externalAPI.status()
	if !status.Running || status.Port != newPort || status.Error != "" {
		t.Fatalf("original service must keep running cleanly after failed save: %+v", status)
	}
	newExternalAPIClient(t, newPort, rotatedKey).get("/api/v1/health", http.StatusOK)

	// 关闭：停止监听并持久化
	if _, err := svc.dispatch("commandRunner.externalApi.save", mustJSON(t, map[string]any{
		"enabled": false, "port": newPort, "apiKey": rotatedKey,
	})); err != nil {
		t.Fatal(err)
	}
	status = svc.externalAPI.status()
	if status.Enabled || status.Running || status.Port != 0 || status.Error != "" {
		t.Fatalf("status after disable = %+v", status)
	}

	// 关闭态下尝试启用到被占用端口失败时，不得污染 status.Enabled 或 status.Error
	if _, err := svc.dispatch("commandRunner.externalApi.save", mustJSON(t, map[string]any{
		"enabled": true, "port": occupiedPort, "apiKey": rotatedKey,
	})); err == nil {
		t.Fatal("expected bind conflict error when enabling from disabled state")
	}
	status = svc.externalAPI.status()
	if status.Enabled || status.Running || status.Port != 0 || status.Error != "" {
		t.Fatalf("failed enable from disabled state must not pollute status: %+v", status)
	}
	settings, err = svc.readSettings()
	if err != nil {
		t.Fatal(err)
	}
	if settings.ExternalAPI.Enabled {
		t.Fatalf("disabled config not persisted: %+v", settings.ExternalAPI)
	}
	if response, err := http.Get(fmt.Sprintf("http://127.0.0.1:%d/api/v1/health", newPort)); err == nil {
		response.Body.Close()
		if response.StatusCode == http.StatusOK {
			t.Fatal("service still reachable after disable")
		}
	}
}

func TestExternalAPISaveValidation(t *testing.T) {
	svc := newTestService(t)
	validKey := mustGenerateExternalKey(t)

	cases := []struct {
		name    string
		enabled bool
		port    int
		apiKey  string
	}{
		{"enabled with zero port", true, 0, validKey},
		{"enabled with out-of-range port", true, 70000, validKey},
		{"enabled with empty key", true, 18765, ""},
		{"enabled with short key", true, 18765, "short-key"},
		{"enabled with whitespace key", true, 18765, "crk_key with space in it"},
		{"disabled with invalid port", false, 70000, validKey},
		{"disabled with short key", false, 0, "short"},
	}
	for _, tc := range cases {
		if _, err := svc.saveExternalAPISettings(tc.enabled, tc.port, tc.apiKey); err == nil {
			t.Fatalf("%s: expected validation error", tc.name)
		}
	}

	// 关闭态允许 port=0 + 空 key
	if _, err := svc.saveExternalAPISettings(false, 0, ""); err != nil {
		t.Fatalf("disabled empty config should be accepted: %v", err)
	}
}

func TestExternalAPIStartFromSettingsFailureDoesNotAbort(t *testing.T) {
	svc := newTestService(t)
	key := mustGenerateExternalKey(t)

	// 端口占用时启动失败：错误存入状态，但不 panic / 不阻塞
	blocker, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer blocker.Close()
	port := blocker.Addr().(*net.TCPAddr).Port
	settings, err := svc.readSettings()
	if err != nil {
		t.Fatal(err)
	}
	settings.ExternalAPI = externalAPISettings{Enabled: true, Port: port, APIKey: key}
	if err := svc.writeSettings(settings); err != nil {
		t.Fatal(err)
	}

	svc.startExternalAPIFromSettings()
	status := svc.externalAPI.status()
	if status.Running {
		t.Fatalf("service should not be running: %+v", status)
	}
	if status.Error == "" {
		t.Fatalf("bind failure should be recorded in status: %+v", status)
	}
	if !status.Enabled {
		t.Fatalf("enabled intent should be preserved: %+v", status)
	}

	// 端口释放后重试可以成功
	blocker.Close()
	if _, err := svc.saveExternalAPISettings(true, port, key); err != nil {
		t.Fatalf("retry after release failed: %v", err)
	}
	t.Cleanup(svc.stopExternalService)
	if status := svc.externalAPI.status(); !status.Running || status.Error != "" {
		t.Fatalf("retry status = %+v", status)
	}
}

func TestExternalAPIStartFromSettingsAutoEnable(t *testing.T) {
	svc := newTestService(t)
	key := mustGenerateExternalKey(t)
	port := freePort(t)
	// 走 save 落盘后关闭（模拟重启前的已保存配置）
	if _, err := svc.saveExternalAPISettings(true, port, key); err != nil {
		t.Fatal(err)
	}
	svc.stopExternalService()

	// 重新按 settings.json 启动（模拟 sidecar 启动流程）
	svc.startExternalAPIFromSettings()
	t.Cleanup(svc.stopExternalService)
	status := svc.externalAPI.status()
	if !status.Running || status.Port != port {
		t.Fatalf("auto start status = %+v", status)
	}
	newExternalAPIClient(t, port, key).get("/api/v1/health", http.StatusOK)
}

// ---- 3. 旧设置兼容 ----

func TestSaveGlobalSettingsPreservesExternalAPI(t *testing.T) {
	svc := newTestService(t)
	key := mustGenerateExternalKey(t)
	original := externalAPISettings{Enabled: true, Port: 18766, APIKey: key}

	settings, err := svc.readSettings()
	if err != nil {
		t.Fatal(err)
	}
	settings.ExternalAPI = original
	if err := svc.writeSettings(settings); err != nil {
		t.Fatal(err)
	}

	// 保存全局默认设置不得清空 ExternalAPI
	if _, err := svc.saveGlobalSettings("pwsh", closeModeCountdown, 20, runModeEmbedded, ownershipAttached); err != nil {
		t.Fatal(err)
	}
	// 自定义终端的增删同样不得清空
	fakeExe := filepath.Join(svc.dataDir, "fake-shell.exe")
	if err := os.WriteFile(fakeExe, []byte("stub"), 0o644); err != nil {
		t.Fatal(err)
	}
	updated, err := svc.addCustomShell("Fake", fakeExe, "{command}")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := svc.removeCustomShell(updated.CustomShells[0].ID); err != nil {
		t.Fatal(err)
	}

	settings, err = svc.readSettings()
	if err != nil {
		t.Fatal(err)
	}
	if settings.ExternalAPI != original {
		t.Fatalf("ExternalAPI overwritten: %+v, want %+v", settings.ExternalAPI, original)
	}
}

func TestLegacySettingsWithoutExternalAPI(t *testing.T) {
	svc := newTestService(t)
	legacy := `{
  "schemaVersion": 1,
  "dataVersion": 1,
  "defaultShellId": "cmd",
  "defaultCloseMode": "keep-open",
  "defaultCountdownSeconds": 10,
  "defaultRunMode": "console",
  "defaultProcessOwnership": "detached",
  "customShells": []
}`
	if err := os.WriteFile(svc.settingsPath(), []byte(legacy), 0o644); err != nil {
		t.Fatal(err)
	}
	settings, err := svc.readSettings()
	if err != nil {
		t.Fatal(err)
	}
	if settings.ExternalAPI.Enabled || settings.ExternalAPI.Port != 0 || settings.ExternalAPI.APIKey != "" {
		t.Fatalf("legacy settings should default external api off: %+v", settings.ExternalAPI)
	}
	// 全局保存后旧数据平滑保持关闭
	saved, err := svc.saveGlobalSettings("", closeModeImmediate, 0, "", "")
	if err != nil {
		t.Fatal(err)
	}
	if saved.ExternalAPI.Enabled {
		t.Fatalf("external api should stay disabled: %+v", saved.ExternalAPI)
	}
}

// ---- 4. CRUD 测试 ----

func TestExternalAPIReposCRUD(t *testing.T) {
	svc := newTestService(t)
	key := mustGenerateExternalKey(t)
	port := startTestExternalAPI(t, svc, key)
	client := newExternalAPIClient(t, port, key)

	dirA := filepath.Join(svc.dataDir, "repo-a")
	dirB := filepath.Join(svc.dataDir, "repo-b")
	for _, dir := range []string{dirA, dirB} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
	}

	// Create
	repoA := decodeExternal[repo](t, client.send(http.MethodPost, "/api/v1/repos",
		repoDraft{Name: "A", Path: dirA}, http.StatusCreated))
	if repoA.ID == "" || repoA.Name != "A" {
		t.Fatalf("created repo = %+v", repoA)
	}
	repoB := decodeExternal[repo](t, client.send(http.MethodPost, "/api/v1/repos",
		repoDraft{Name: "B", Path: dirB}, http.StatusCreated))

	// List
	list := decodeExternal[reposDoc](t, client.get("/api/v1/repos", http.StatusOK))
	if len(list.Repos) != 2 {
		t.Fatalf("repos = %+v", list.Repos)
	}

	// Get one / 404
	if got := decodeExternal[repo](t, client.get("/api/v1/repos/"+repoA.ID, http.StatusOK)); got.ID != repoA.ID {
		t.Fatalf("get repo = %+v", got)
	}
	payload := client.get("/api/v1/repos/repo-ghost", http.StatusNotFound)
	assertExternalError(t, payload, "not_found")

	// Update / 404
	updated := decodeExternal[repo](t, client.send(http.MethodPut, "/api/v1/repos/"+repoA.ID,
		repoDraft{Name: "A2", Path: dirA}, http.StatusOK))
	if updated.Name != "A2" {
		t.Fatalf("updated repo = %+v", updated)
	}
	client.send(http.MethodPut, "/api/v1/repos/repo-ghost", repoDraft{Name: "x", Path: dirA}, http.StatusNotFound)

	// Reorder
	client.send(http.MethodPost, "/api/v1/repos/reorder",
		map[string]any{"orderedIds": []string{repoB.ID, repoA.ID}}, http.StatusOK)
	reordered := decodeExternal[reposDoc](t, client.get("/api/v1/repos", http.StatusOK))
	if reordered.Repos[0].ID != repoB.ID {
		t.Fatalf("reorder not applied: %+v", reordered.Repos)
	}
	client.send(http.MethodPost, "/api/v1/repos/reorder",
		map[string]any{"orderedIds": []string{repoB.ID}}, http.StatusBadRequest)

	// Delete / 404
	deleted := decodeExternal[map[string]any](t, client.send(http.MethodDelete, "/api/v1/repos/"+repoB.ID, nil, http.StatusOK))
	if deleted["deleted"] != true || deleted["id"] != repoB.ID {
		t.Fatalf("delete result = %+v", deleted)
	}
	client.send(http.MethodDelete, "/api/v1/repos/"+repoB.ID, nil, http.StatusNotFound)
}

func TestExternalAPICommandsCRUD(t *testing.T) {
	svc := newTestService(t)
	key := mustGenerateExternalKey(t)
	port := startTestExternalAPI(t, svc, key)
	client := newExternalAPIClient(t, port, key)
	repoA := newExternalTestRepo(t, svc, "repo-a")
	repoB := newExternalTestRepo(t, svc, "repo-b")

	// Create
	cmdA := decodeExternal[command](t, client.send(http.MethodPost, "/api/v1/commands",
		commandDraft{RepoID: repoA.ID, Name: "build", Script: "echo build"}, http.StatusCreated))
	cmdB := decodeExternal[command](t, client.send(http.MethodPost, "/api/v1/commands",
		commandDraft{RepoID: repoB.ID, Name: "test", Script: "echo test"}, http.StatusCreated))
	if cmdA.ID == "" {
		t.Fatalf("created command = %+v", cmdA)
	}

	// List + repoId 过滤
	all := decodeExternal[map[string][]command](t, client.get("/api/v1/commands", http.StatusOK))
	if len(all["commands"]) != 2 {
		t.Fatalf("all commands = %+v", all)
	}
	filtered := decodeExternal[map[string][]command](t, client.get("/api/v1/commands?repoId="+repoA.ID, http.StatusOK))
	if len(filtered["commands"]) != 1 || filtered["commands"][0].ID != cmdA.ID {
		t.Fatalf("filtered commands = %+v", filtered)
	}

	// Get one / 404
	if got := decodeExternal[command](t, client.get("/api/v1/commands/"+cmdA.ID, http.StatusOK)); got.ID != cmdA.ID {
		t.Fatalf("get command = %+v", got)
	}
	client.get("/api/v1/commands/cmd-ghost", http.StatusNotFound)

	// Update 时省略 repoId 自动回填
	updated := decodeExternal[command](t, client.send(http.MethodPut, "/api/v1/commands/"+cmdA.ID,
		commandDraft{Name: "build", Script: "echo build2"}, http.StatusOK))
	if updated.Script != "echo build2" || updated.RepoID != repoA.ID {
		t.Fatalf("updated command = %+v", updated)
	}
	// 显式切换仓库仍按既有规则拒绝
	client.send(http.MethodPut, "/api/v1/commands/"+cmdA.ID,
		commandDraft{RepoID: repoB.ID, Name: "build", Script: "echo build2"}, http.StatusBadRequest)
	client.send(http.MethodPut, "/api/v1/commands/cmd-ghost",
		commandDraft{RepoID: repoA.ID, Name: "x", Script: "echo x"}, http.StatusNotFound)

	// Delete / 404
	deleted := decodeExternal[map[string]any](t, client.send(http.MethodDelete, "/api/v1/commands/"+cmdB.ID, nil, http.StatusOK))
	if deleted["deleted"] != true || deleted["id"] != cmdB.ID {
		t.Fatalf("delete result = %+v", deleted)
	}
	client.send(http.MethodDelete, "/api/v1/commands/"+cmdB.ID, nil, http.StatusNotFound)
}

func TestExternalAPICollectionsCRUD(t *testing.T) {
	svc := newTestService(t)
	key := mustGenerateExternalKey(t)
	port := startTestExternalAPI(t, svc, key)
	client := newExternalAPIClient(t, port, key)
	repoA := newExternalTestRepo(t, svc, "repo-a")
	repoB := newExternalTestRepo(t, svc, "repo-b")

	// Create：parentId 为空回落 repoId（仓库根）
	folder := decodeExternal[collectionNode](t, client.send(http.MethodPost, "/api/v1/collections",
		map[string]any{"repoId": repoA.ID, "name": "构建"}, http.StatusCreated))
	if folder.ID == "" || folder.Name != "构建" || folder.RepoID != repoA.ID {
		t.Fatalf("created folder = %+v", folder)
	}
	sub := decodeExternal[collectionNode](t, client.send(http.MethodPost, "/api/v1/collections",
		map[string]any{"repoId": repoA.ID, "parentId": folder.ID, "name": "发布"}, http.StatusCreated))
	cmdA := decodeExternal[command](t, client.send(http.MethodPost, "/api/v1/commands",
		commandDraft{RepoID: repoA.ID, Name: "a", Script: "echo a"}, http.StatusCreated))
	// 非法创建：父收藏夹不存在
	client.send(http.MethodPost, "/api/v1/collections",
		map[string]any{"repoId": repoA.ID, "parentId": "folder-ghost", "name": "x"}, http.StatusBadRequest)

	// List：可选 repoId 过滤
	all := decodeExternal[map[string]map[string]*collectionNode](t, client.get("/api/v1/collections", http.StatusOK))
	if _, ok := all["nodes"][repoA.ID]; !ok {
		t.Fatalf("repo root missing: %+v", all["nodes"])
	}
	if _, ok := all["nodes"][repoB.ID]; !ok {
		t.Fatalf("repoB root missing without filter: %+v", all["nodes"])
	}
	filtered := decodeExternal[map[string]map[string]*collectionNode](t, client.get("/api/v1/collections?repoId="+repoA.ID, http.StatusOK))
	if _, ok := filtered["nodes"][repoB.ID]; ok {
		t.Fatalf("repoB nodes leaked into filter: %+v", filtered["nodes"])
	}

	// Rename / 404
	renamed := decodeExternal[collectionNode](t, client.send(http.MethodPut, "/api/v1/collections/"+folder.ID,
		map[string]any{"name": "打包"}, http.StatusOK))
	if renamed.Name != "打包" {
		t.Fatalf("renamed folder = %+v", renamed)
	}
	client.send(http.MethodPut, "/api/v1/collections/folder-ghost", map[string]any{"name": "x"}, http.StatusNotFound)
	// 根节点不可重命名：业务错误
	client.send(http.MethodPut, "/api/v1/collections/"+repoA.ID, map[string]any{"name": "x"}, http.StatusBadRequest)

	// Move：命令移入收藏夹末尾（index 省略 = -1）
	client.send(http.MethodPost, "/api/v1/collections/move",
		map[string]any{"nodeId": cmdA.ID, "targetFolderId": folder.ID}, http.StatusOK)
	nodes := loadCollectionNodes(t, svc)
	assertChildren(t, nodes, folder.ID, sub.ID, cmdA.ID)
	// 显式 index
	client.send(http.MethodPost, "/api/v1/collections/move",
		map[string]any{"nodeId": cmdA.ID, "targetFolderId": repoA.ID, "index": float64(0)}, http.StatusOK)
	nodes = loadCollectionNodes(t, svc)
	assertChildren(t, nodes, repoA.ID, cmdA.ID, folder.ID)
	// 非法移动：跨仓库 / 未知节点
	client.send(http.MethodPost, "/api/v1/collections/move",
		map[string]any{"nodeId": folder.ID, "targetFolderId": repoB.ID}, http.StatusBadRequest)
	client.send(http.MethodPost, "/api/v1/collections/move",
		map[string]any{"nodeId": "cmd-ghost", "targetFolderId": repoA.ID}, http.StatusBadRequest)

	// Dissolve：子项原位上移
	deleted := decodeExternal[map[string]any](t, client.send(http.MethodDelete, "/api/v1/collections/"+folder.ID, nil, http.StatusOK))
	if deleted["deleted"] != true || deleted["id"] != folder.ID {
		t.Fatalf("dissolve result = %+v", deleted)
	}
	nodes = loadCollectionNodes(t, svc)
	if _, exists := nodes[folder.ID]; exists {
		t.Fatal("dissolved folder still exists")
	}
	if _, exists := nodes[sub.ID]; !exists {
		t.Fatal("sub folder should survive dissolve")
	}
	client.send(http.MethodDelete, "/api/v1/collections/"+folder.ID, nil, http.StatusNotFound)
	// 根节点不可删除：业务错误
	client.send(http.MethodDelete, "/api/v1/collections/"+repoA.ID, nil, http.StatusBadRequest)
}

func TestExternalAPIQuickRunsCRUD(t *testing.T) {
	svc := newTestService(t)
	key := mustGenerateExternalKey(t)
	port := startTestExternalAPI(t, svc, key)
	client := newExternalAPIClient(t, port, key)
	repoA := newExternalTestRepo(t, svc, "repo-a")
	cmdA := decodeExternal[command](t, client.send(http.MethodPost, "/api/v1/commands",
		commandDraft{RepoID: repoA.ID, Name: "a", Script: "echo a"}, http.StatusCreated))
	cmdB := decodeExternal[command](t, client.send(http.MethodPost, "/api/v1/commands",
		commandDraft{RepoID: repoA.ID, Name: "b", Script: "echo b"}, http.StatusCreated))

	// Create
	quick := decodeExternal[quickRun](t, client.send(http.MethodPost, "/api/v1/quick-runs",
		map[string]any{"name": "组合", "commandIds": []string{cmdA.ID, cmdB.ID}}, http.StatusCreated))
	if quick.ID == "" || len(quick.CommandIDs) != 2 {
		t.Fatalf("created quick run = %+v", quick)
	}
	// 非法创建：命令不存在
	client.send(http.MethodPost, "/api/v1/quick-runs",
		map[string]any{"name": "bad", "commandIds": []string{"cmd-ghost"}}, http.StatusBadRequest)

	// List / Get
	list := decodeExternal[map[string][]quickRun](t, client.get("/api/v1/quick-runs", http.StatusOK))
	if len(list["quickRuns"]) != 1 {
		t.Fatalf("quick runs = %+v", list)
	}
	if got := decodeExternal[quickRun](t, client.get("/api/v1/quick-runs/"+quick.ID, http.StatusOK)); got.ID != quick.ID {
		t.Fatalf("get quick run = %+v", got)
	}
	client.get("/api/v1/quick-runs/quickrun-ghost", http.StatusNotFound)

	// Update
	updated := decodeExternal[quickRun](t, client.send(http.MethodPut, "/api/v1/quick-runs/"+quick.ID,
		map[string]any{"name": "组合2", "commandIds": []string{cmdB.ID}}, http.StatusOK))
	if updated.Name != "组合2" || len(updated.CommandIDs) != 1 || updated.CommandIDs[0] != cmdB.ID {
		t.Fatalf("updated quick run = %+v", updated)
	}
	client.send(http.MethodPut, "/api/v1/quick-runs/quickrun-ghost",
		map[string]any{"name": "x", "commandIds": []string{cmdA.ID}}, http.StatusNotFound)

	// Delete / 404
	deleted := decodeExternal[map[string]any](t, client.send(http.MethodDelete, "/api/v1/quick-runs/"+quick.ID, nil, http.StatusOK))
	if deleted["deleted"] != true || deleted["id"] != quick.ID {
		t.Fatalf("delete result = %+v", deleted)
	}
	client.send(http.MethodDelete, "/api/v1/quick-runs/"+quick.ID, nil, http.StatusNotFound)
}

func TestExternalAPITerminalsAndHealth(t *testing.T) {
	svc := newTestService(t)
	key := mustGenerateExternalKey(t)
	port := startTestExternalAPI(t, svc, key)
	client := newExternalAPIClient(t, port, key)

	health := decodeExternal[map[string]any](t, client.get("/api/v1/health", http.StatusOK))
	if health["ok"] != true || health["time"] == "" {
		t.Fatalf("health = %+v", health)
	}

	terminals := decodeExternal[map[string][]shellInfo](t, client.get("/api/v1/terminals", http.StatusOK))
	if len(terminals["shells"]) == 0 {
		t.Fatal("terminals response is empty")
	}
	foundCmd := false
	for _, shell := range terminals["shells"] {
		if shell.ID == "cmd" {
			foundCmd = true
		}
	}
	if !foundCmd {
		t.Fatalf("builtin cmd shell missing: %+v", terminals)
	}
}

func TestExternalAPIJSONValidation(t *testing.T) {
	svc := newTestService(t)
	key := mustGenerateExternalKey(t)
	port := startTestExternalAPI(t, svc, key)
	client := newExternalAPIClient(t, port, key)

	// 非法 JSON：400
	request, err := http.NewRequest(http.MethodPost, client.base+"/api/v1/repos", strings.NewReader("{not-json"))
	if err != nil {
		t.Fatal(err)
	}
	request.Header.Set("Authorization", "Bearer "+key)
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	response.Body.Close()
	if response.StatusCode != http.StatusBadRequest {
		t.Fatalf("invalid json status = %d", response.StatusCode)
	}

	// 超大请求体：400（MaxBytesReader）
	oversized := strings.Repeat("a", externalAPIMaxBodyBytes+1)
	request, err = http.NewRequest(http.MethodPost, client.base+"/api/v1/repos", strings.NewReader(oversized))
	if err != nil {
		t.Fatal(err)
	}
	request.Header.Set("Authorization", "Bearer "+key)
	response, err = http.DefaultClient.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	response.Body.Close()
	if response.StatusCode != http.StatusBadRequest {
		t.Fatalf("oversized body status = %d", response.StatusCode)
	}
}

// ---- 5. data.changed 广播测试 ----

// externalEventCollector 并发安全地收集 data.changed 事件。
type externalEventCollector struct {
	mu     sync.Mutex
	events []map[string]any
}

func (c *externalEventCollector) record(event map[string]any) {
	if event["name"] != "data.changed" {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	c.events = append(c.events, event)
}

func (c *externalEventCollector) snapshot() []map[string]any {
	c.mu.Lock()
	defer c.mu.Unlock()
	return append([]map[string]any(nil), c.events...)
}

func (c *externalEventCollector) resources() []string {
	result := make([]string, 0)
	for _, event := range c.snapshot() {
		result = append(result, fmt.Sprintf("%v", event["resource"]))
	}
	return result
}

func TestExternalAPIEmitsDataChanged(t *testing.T) {
	svc := newTestService(t)
	key := mustGenerateExternalKey(t)
	port := startTestExternalAPI(t, svc, key)
	client := newExternalAPIClient(t, port, key)
	repoA := newExternalTestRepo(t, svc, "repo-a")
	otherDir := filepath.Join(svc.dataDir, "repo-b")
	if err := os.MkdirAll(otherDir, 0o755); err != nil {
		t.Fatal(err)
	}

	collector := &externalEventCollector{}
	svc.bus.observer = collector.record

	created := decodeExternal[repo](t, client.send(http.MethodPost, "/api/v1/repos",
		repoDraft{Name: "B", Path: otherDir}, http.StatusCreated))
	client.send(http.MethodPut, "/api/v1/repos/"+created.ID, repoDraft{Name: "B2", Path: otherDir}, http.StatusOK)
	client.send(http.MethodPost, "/api/v1/repos/reorder", map[string]any{"orderedIds": []string{created.ID, repoA.ID}}, http.StatusOK)

	cmdCreated := decodeExternal[command](t, client.send(http.MethodPost, "/api/v1/commands",
		commandDraft{RepoID: repoA.ID, Name: "a", Script: "echo a"}, http.StatusCreated))
	client.send(http.MethodPut, "/api/v1/commands/"+cmdCreated.ID,
		commandDraft{Name: "a", Script: "echo b"}, http.StatusOK)

	folder := decodeExternal[collectionNode](t, client.send(http.MethodPost, "/api/v1/collections",
		map[string]any{"repoId": repoA.ID, "name": "夹"}, http.StatusCreated))
	client.send(http.MethodPut, "/api/v1/collections/"+folder.ID, map[string]any{"name": "夹2"}, http.StatusOK)
	client.send(http.MethodPost, "/api/v1/collections/move",
		map[string]any{"nodeId": cmdCreated.ID, "targetFolderId": folder.ID}, http.StatusOK)

	quick := decodeExternal[quickRun](t, client.send(http.MethodPost, "/api/v1/quick-runs",
		map[string]any{"name": "q", "commandIds": []string{cmdCreated.ID}}, http.StatusCreated))
	client.send(http.MethodPut, "/api/v1/quick-runs/"+quick.ID,
		map[string]any{"name": "q2", "commandIds": []string{cmdCreated.ID}}, http.StatusOK)

	client.send(http.MethodDelete, "/api/v1/collections/"+folder.ID, nil, http.StatusOK)
	client.send(http.MethodDelete, "/api/v1/quick-runs/"+quick.ID, nil, http.StatusOK)
	client.send(http.MethodDelete, "/api/v1/commands/"+cmdCreated.ID, nil, http.StatusOK)
	client.send(http.MethodDelete, "/api/v1/repos/"+created.ID, nil, http.StatusOK)

	want := []string{
		"repos", "repos", "repos",
		"commands", "commands",
		"collections", "collections", "collections",
		"quickRuns", "quickRuns",
		"collections", "quickRuns", "commands", "repos",
	}
	got := collector.resources()
	if strings.Join(got, ",") != strings.Join(want, ",") {
		t.Fatalf("data.changed resources = %v, want %v", got, want)
	}
	for _, event := range collector.snapshot() {
		if event["source"] != "external-api" {
			t.Fatalf("unexpected event source: %+v", event)
		}
	}

	// 只读请求不广播
	before := len(collector.snapshot())
	client.get("/api/v1/repos", http.StatusOK)
	client.get("/api/v1/commands", http.StatusOK)
	client.get("/api/v1/collections", http.StatusOK)
	client.get("/api/v1/quick-runs", http.StatusOK)
	client.get("/api/v1/terminals", http.StatusOK)
	client.get("/api/v1/health", http.StatusOK)
	if after := len(collector.snapshot()); after != before {
		t.Fatalf("read-only requests emitted %d events", after-before)
	}

	// 失败的写入不广播
	client.send(http.MethodPut, "/api/v1/commands/cmd-ghost",
		commandDraft{RepoID: repoA.ID, Name: "x", Script: "echo x"}, http.StatusNotFound)
	client.send(http.MethodDelete, "/api/v1/repos/repo-ghost", nil, http.StatusNotFound)
	if after := len(collector.snapshot()); after != before {
		t.Fatalf("failed writes emitted %d events", after-before)
	}
}

// ---- 6. 安全边界测试 ----

func TestExternalAPIRejectsExecutionPaths(t *testing.T) {
	svc := newTestService(t)
	key := mustGenerateExternalKey(t)
	port := startTestExternalAPI(t, svc, key)
	client := newExternalAPIClient(t, port, key)
	repoA := newExternalTestRepo(t, svc, "repo-a")

	// 准备可被触发的命令与快捷运行，用于证明执行路径绝不可达
	cmdA := newEmbeddedTestCommand(t, svc, repoA.ID, "danger", "echo danger")
	quick, err := svc.createQuickRun("danger-quick", []string{cmdA.ID})
	if err != nil {
		t.Fatal(err)
	}
	collector := &runEventCollector{}
	svc.bus.observer = collector.record

	paths := []struct {
		method string
		path   string
	}{
		{http.MethodPost, "/api/v1/commands/" + cmdA.ID + "/run"},
		{http.MethodPost, "/api/v1/commands/run"},
		{http.MethodPost, "/api/v1/quick-runs/" + quick.ID + "/run"},
		{http.MethodPost, "/api/v1/quick-runs/run"},
		{http.MethodGet, "/api/v1/runs"},
		{http.MethodPost, "/api/v1/runs"},
		{http.MethodPost, "/api/v1/runs/run-1/stop"},
		{http.MethodPost, "/api/v1/runs/run-1/restart"},
		{http.MethodGet, "/api/v1/runs/run-1"},
	}
	for _, tc := range paths {
		payload := client.send(tc.method, tc.path, map[string]any{}, http.StatusNotFound)
		assertExternalError(t, payload, "not_found")
	}

	// 方法不匹配同样不可达（405）
	client.send(http.MethodDelete, "/api/v1/commands/"+cmdA.ID+"/run", nil, http.StatusNotFound)
	client.get("/api/v1/commands/"+cmdA.ID+"/run", http.StatusNotFound)

	// 无任何执行事件产生
	if events := collector.snapshot(); len(events) != 0 {
		t.Fatalf("execution was triggered via external api: %v", events)
	}
	if running := svc.runs.countByCommand(cmdA.ID); running != 0 {
		t.Fatalf("unexpected running instances: %d", running)
	}
}

// ---- 内部 RPC 行为 ----

func TestExternalAPIRPCSaveReturnsSettingsAndStatus(t *testing.T) {
	svc := newTestService(t)
	key := mustGenerateExternalKey(t)
	port := freePort(t)

	result, err := svc.dispatch("commandRunner.externalApi.save", mustJSON(t, map[string]any{
		"enabled": true, "port": port, "apiKey": key,
	}))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(svc.stopExternalService)
	saveResult := result.(map[string]any)
	settings, ok := saveResult["settings"].(appSettings)
	if !ok {
		t.Fatalf("settings type = %T", saveResult["settings"])
	}
	if settings.ExternalAPI.Enabled != true || settings.ExternalAPI.Port != port || settings.ExternalAPI.APIKey != key {
		t.Fatalf("settings in result = %+v", settings.ExternalAPI)
	}
	status, ok := saveResult["status"].(externalAPIStatus)
	if !ok || !status.Running || status.Port != port {
		t.Fatalf("status in result = %+v", saveResult["status"])
	}

	// status RPC 与 save 返回一致
	statusResult, err := svc.dispatch("commandRunner.externalApi.status", nil)
	if err != nil {
		t.Fatal(err)
	}
	if statusResult.(externalAPIStatus) != status {
		t.Fatalf("status rpc = %+v, save = %+v", statusResult, status)
	}

	// 落盘内容一致
	persisted, err := svc.readSettings()
	if err != nil {
		t.Fatal(err)
	}
	if persisted.ExternalAPI != settings.ExternalAPI {
		t.Fatalf("persisted = %+v, returned = %+v", persisted.ExternalAPI, settings.ExternalAPI)
	}
}

func TestExternalAPIRPCUnknownMethod(t *testing.T) {
	svc := newTestService(t)
	if _, err := svc.dispatch("commandRunner.externalApi.bogus", nil); err == nil {
		t.Fatal("expected unknown method error")
	}
}

func mustJSON(t *testing.T, value any) json.RawMessage {
	t.Helper()
	encoded, err := json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}
	return encoded
}
