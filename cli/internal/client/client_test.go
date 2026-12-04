package client

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"strings"
	"testing"
)

// newTestClient 基于 httptest 服务器创建客户端，并把 host/port 拆开。
func newTestClient(t *testing.T, handler http.Handler) *Client {
	t.Helper()
	server := httptest.NewServer(handler)
	t.Cleanup(server.Close)
	parsed, err := url.Parse(server.URL)
	if err != nil {
		t.Fatal(err)
	}
	port, err := strconv.Atoi(parsed.Port())
	if err != nil {
		t.Fatal(err)
	}
	client, err := New(parsed.Hostname(), port, "crk_test_key_123456")
	if err != nil {
		t.Fatal(err)
	}
	return client
}

func TestNewValidatesArguments(t *testing.T) {
	if _, err := New("", 18765, "key"); err == nil {
		t.Fatal("空 host 应报错")
	}
	if _, err := New("127.0.0.1", 0, "key"); err == nil {
		t.Fatal("非法端口应报错")
	}
	if _, err := New("127.0.0.1", 18765, "  "); err == nil {
		t.Fatal("空 key 应报错")
	}
	client, err := New(" 127.0.0.1 ", 18765, " crk_x ")
	if err != nil {
		t.Fatal(err)
	}
	if client.BaseURL() != "http://127.0.0.1:18765/api/v1" {
		t.Fatalf("BaseURL = %s", client.BaseURL())
	}
}

func TestRequestSendsAuthHeaders(t *testing.T) {
	var authHeader, apiKeyHeader string
	client := newTestClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		authHeader = r.Header.Get("Authorization")
		apiKeyHeader = r.Header.Get("X-API-Key")
		_ = json.NewEncoder(w).Encode(Health{OK: true, Time: "now"})
	}))

	health, err := client.Health()
	if err != nil {
		t.Fatal(err)
	}
	if !health.OK || health.Time != "now" {
		t.Fatalf("health 响应不符: %+v", health)
	}
	if authHeader != "Bearer crk_test_key_123456" {
		t.Fatalf("Authorization = %q", authHeader)
	}
	if apiKeyHeader != "crk_test_key_123456" {
		t.Fatalf("X-API-Key = %q", apiKeyHeader)
	}
}

func TestAPIErrorParsing(t *testing.T) {
	client := newTestClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusNotFound)
		_, _ = w.Write([]byte(`{"error":{"code":"not_found","message":"未找到仓库: repo-1"}}`))
	}))

	_, err := client.GetRepo("repo-1")
	if err == nil {
		t.Fatal("应返回错误")
	}
	var apiErr *APIError
	if !errors.As(err, &apiErr) {
		t.Fatalf("错误类型不是 *APIError: %T", err)
	}
	if apiErr.StatusCode != http.StatusNotFound {
		t.Fatalf("StatusCode = %d", apiErr.StatusCode)
	}
	if apiErr.Code != "not_found" || apiErr.Message != "未找到仓库: repo-1" {
		t.Fatalf("错误内容不符: %+v", apiErr)
	}
	if !IsNotFound(err) {
		t.Fatal("IsNotFound 应为 true")
	}
}

func TestAPIErrorWithoutJSONBody(t *testing.T) {
	client := newTestClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Error(w, "boom", http.StatusInternalServerError)
	}))
	_, err := client.Health()
	var apiErr *APIError
	if !errors.As(err, &apiErr) {
		t.Fatalf("错误类型不是 *APIError: %T", err)
	}
	if apiErr.StatusCode != http.StatusInternalServerError {
		t.Fatalf("StatusCode = %d", apiErr.StatusCode)
	}
	if IsNotFound(err) {
		t.Fatal("IsNotFound 应为 false")
	}
}

func TestConnectionError(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {}))
	parsed, _ := url.Parse(server.URL)
	port, _ := strconv.Atoi(parsed.Port())
	server.Close() // 立即关闭，制造连接失败

	client, err := New(parsed.Hostname(), port, "crk_test_key_123456")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := client.Health(); err == nil {
		t.Fatal("连接失败应返回错误")
	}
}

func TestCRUDRequestShape(t *testing.T) {
	type recorded struct {
		method string
		path   string
		query  string
		body   map[string]any
	}
	var calls []recorded

	client := newTestClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		call := recorded{method: r.Method, path: r.URL.Path, query: r.URL.RawQuery}
		if r.Body != nil && r.ContentLength != 0 {
			_ = json.NewDecoder(r.Body).Decode(&call.body)
		}
		calls = append(calls, call)
		switch {
		case strings.HasSuffix(r.URL.Path, "/repos") && r.Method == http.MethodPost:
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(Repo{ID: "repo-1", Name: call.body["name"].(string)})
		case strings.HasSuffix(r.URL.Path, "/repos"):
			_ = json.NewEncoder(w).Encode(map[string]any{"repos": []Repo{{ID: "repo-1"}}})
		case strings.Contains(r.URL.Path, "/repos/"):
			_ = json.NewEncoder(w).Encode(Repo{ID: strings.TrimPrefix(r.URL.Path, "/api/v1/repos/")})
		case r.URL.Path == "/api/v1/commands":
			_ = json.NewEncoder(w).Encode(map[string]any{"commands": []Command{{ID: "cmd-1"}}})
		case strings.HasPrefix(r.URL.Path, "/api/v1/collections"):
			_ = json.NewEncoder(w).Encode(map[string]any{"nodes": map[string]any{}})
		case strings.HasPrefix(r.URL.Path, "/api/v1/quick-runs"):
			_ = json.NewEncoder(w).Encode(map[string]any{"quickRuns": []QuickRun{{ID: "qr-1"}}})
		default:
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": true})
		}
	}))

	if _, err := client.ListRepos(); err != nil {
		t.Fatal(err)
	}
	if _, err := client.CreateRepo(RepoDraft{Name: "demo", Path: "E:/demo"}); err != nil {
		t.Fatal(err)
	}
	if _, err := client.UpdateRepo("repo-1", RepoDraft{Name: "demo2", Path: "E:/demo"}); err != nil {
		t.Fatal(err)
	}
	if err := client.ReorderRepos([]string{"b", "a"}); err != nil {
		t.Fatal(err)
	}
	if _, err := client.ListCommands("repo-1"); err != nil {
		t.Fatal(err)
	}
	if _, err := client.ListCollections("repo-1"); err != nil {
		t.Fatal(err)
	}
	if _, err := client.ListQuickRuns(); err != nil {
		t.Fatal(err)
	}

	if len(calls) != 7 {
		t.Fatalf("请求次数 = %d, want 7", len(calls))
	}
	if calls[0].method != http.MethodGet || calls[0].path != "/api/v1/repos" {
		t.Fatalf("列表请求不符: %+v", calls[0])
	}
	if calls[1].method != http.MethodPost || calls[1].body["name"] != "demo" || calls[1].body["path"] != "E:/demo" {
		t.Fatalf("创建请求不符: %+v", calls[1])
	}
	if calls[2].method != http.MethodPut || calls[2].path != "/api/v1/repos/repo-1" {
		t.Fatalf("更新请求不符: %+v", calls[2])
	}
	if calls[3].body["orderedIds"] == nil {
		t.Fatalf("排序请求缺少 orderedIds: %+v", calls[3])
	}
	if calls[4].query != "repoId=repo-1" {
		t.Fatalf("命令过滤 query = %q", calls[4].query)
	}
	if calls[5].query != "repoId=repo-1" {
		t.Fatalf("收藏夹过滤 query = %q", calls[5].query)
	}
}
