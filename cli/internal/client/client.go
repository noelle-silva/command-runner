// Package client 封装 Command Runner 后端外部 HTTP API 的访问。
//
// 所有请求都必须携带 API Key；错误响应格式为
// {"error":{"code":"...","message":"..."}}。
package client

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
)

const (
	requestTimeout = 20 * time.Second
	maxBodySize    = 2 << 20
)

// APIError 表示服务端返回的业务错误（含 HTTP 状态码与错误码）。
type APIError struct {
	StatusCode int
	Code       string
	Message    string
}

func (e *APIError) Error() string {
	if e.Message == "" {
		return fmt.Sprintf("服务端返回错误 (HTTP %d)", e.StatusCode)
	}
	return fmt.Sprintf("%s (HTTP %d)", e.Message, e.StatusCode)
}

// IsNotFound 判断错误是否为 404。
func IsNotFound(err error) bool {
	var apiErr *APIError
	if errors.As(err, &apiErr) {
		return apiErr.StatusCode == http.StatusNotFound
	}
	return false
}

// Client 是外部 HTTP API 客户端。
type Client struct {
	baseURL string
	apiKey  string
	http    *http.Client
}

// New 创建客户端；host 可为 IP 或主机名，port 为 1-65535。
func New(host string, port int, apiKey string) (*Client, error) {
	host = strings.TrimSpace(host)
	if host == "" {
		return nil, errors.New("host 不能为空")
	}
	if port < 1 || port > 65535 {
		return nil, fmt.Errorf("端口必须在 1-65535 之间: %d", port)
	}
	if strings.TrimSpace(apiKey) == "" {
		return nil, errors.New("apiKey 不能为空")
	}
	addr := net.JoinHostPort(host, strconv.Itoa(port))
	return &Client{
		baseURL: "http://" + addr + "/api/v1",
		apiKey:  strings.TrimSpace(apiKey),
		http: &http.Client{
			Timeout: requestTimeout,
		},
	}, nil
}

// BaseURL 返回 API 根地址，便于错误信息展示。
func (c *Client) BaseURL() string {
	return c.baseURL
}

type errorEnvelope struct {
	Error struct {
		Code    string `json:"code"`
		Message string `json:"message"`
	} `json:"error"`
}

// do 执行一次请求并解码 JSON 响应；2xx 视为成功。
func (c *Client) do(method, path string, query url.Values, body any, out any) error {
	target := c.baseURL + path
	if len(query) > 0 {
		target += "?" + query.Encode()
	}

	var reader io.Reader
	if body != nil {
		bytesBody, err := json.Marshal(body)
		if err != nil {
			return fmt.Errorf("序列化请求失败: %w", err)
		}
		reader = bytes.NewReader(bytesBody)
	}

	req, err := http.NewRequest(method, target, reader)
	if err != nil {
		return fmt.Errorf("构造请求失败: %w", err)
	}
	req.Header.Set("Authorization", "Bearer "+c.apiKey)
	req.Header.Set("X-API-Key", c.apiKey)
	req.Header.Set("Accept", "application/json")
	if body != nil {
		req.Header.Set("Content-Type", "application/json; charset=utf-8")
	}

	resp, err := c.http.Do(req)
	if err != nil {
		return fmt.Errorf("无法连接 Command Runner (%s): %w", c.baseURL, err)
	}

	payload, readErr := io.ReadAll(io.LimitReader(resp.Body, maxBodySize))
	closeErr := resp.Body.Close()
	if readErr != nil {
		return fmt.Errorf("读取响应失败: %w", readErr)
	}
	if closeErr != nil {
		return fmt.Errorf("关闭响应体失败: %w", closeErr)
	}

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		apiErr := &APIError{StatusCode: resp.StatusCode, Code: http.StatusText(resp.StatusCode)}
		var envelope errorEnvelope
		if json.Unmarshal(payload, &envelope) == nil && envelope.Error.Message != "" {
			apiErr.Code = envelope.Error.Code
			apiErr.Message = envelope.Error.Message
		}
		return apiErr
	}

	if out == nil {
		return nil
	}
	if err := json.Unmarshal(payload, out); err != nil {
		return fmt.Errorf("解析响应失败: %w", err)
	}
	return nil
}

func (c *Client) get(path string, query url.Values, out any) error {
	return c.do(http.MethodGet, path, query, nil, out)
}

func (c *Client) post(path string, body, out any) error {
	return c.do(http.MethodPost, path, nil, body, out)
}

func (c *Client) put(path string, body, out any) error {
	return c.do(http.MethodPut, path, nil, body, out)
}

func (c *Client) delete(path string, out any) error {
	return c.do(http.MethodDelete, path, nil, nil, out)
}

// Health 检查服务连通性与 Key 有效性。
func (c *Client) Health() (Health, error) {
	var result Health
	err := c.get("/health", nil, &result)
	return result, err
}

// ListShells 获取可用终端列表。
func (c *Client) ListShells() ([]Shell, error) {
	var result struct {
		Shells []Shell `json:"shells"`
	}
	err := c.get("/terminals", nil, &result)
	return result.Shells, err
}

// ListRepos 获取全部仓库。
func (c *Client) ListRepos() ([]Repo, error) {
	var result struct {
		Repos []Repo `json:"repos"`
	}
	err := c.get("/repos", nil, &result)
	return result.Repos, err
}

// GetRepo 获取单个仓库。
func (c *Client) GetRepo(id string) (Repo, error) {
	var result Repo
	err := c.get("/repos/"+url.PathEscape(id), nil, &result)
	return result, err
}

// CreateRepo 创建仓库。
func (c *Client) CreateRepo(draft RepoDraft) (Repo, error) {
	var result Repo
	err := c.post("/repos", draft, &result)
	return result, err
}

// UpdateRepo 更新仓库。
func (c *Client) UpdateRepo(id string, draft RepoDraft) (Repo, error) {
	var result Repo
	err := c.put("/repos/"+url.PathEscape(id), draft, &result)
	return result, err
}

// DeleteRepo 删除仓库。
func (c *Client) DeleteRepo(id string) (Deleted, error) {
	var result Deleted
	err := c.delete("/repos/"+url.PathEscape(id), &result)
	return result, err
}

// ReorderRepos 按给定顺序重排仓库。
func (c *Client) ReorderRepos(orderedIDs []string) error {
	body := struct {
		OrderedIDs []string `json:"orderedIds"`
	}{OrderedIDs: orderedIDs}
	return c.post("/repos/reorder", body, nil)
}

// ListCommands 获取命令列表；repoID 非空时按仓库过滤。
func (c *Client) ListCommands(repoID string) ([]Command, error) {
	var query url.Values
	if repoID != "" {
		query = url.Values{"repoId": {repoID}}
	}
	var result struct {
		Commands []Command `json:"commands"`
	}
	err := c.get("/commands", query, &result)
	return result.Commands, err
}

// GetCommand 获取单条命令。
func (c *Client) GetCommand(id string) (Command, error) {
	var result Command
	err := c.get("/commands/"+url.PathEscape(id), nil, &result)
	return result, err
}

// CreateCommand 创建命令。
func (c *Client) CreateCommand(draft CommandDraft) (Command, error) {
	var result Command
	err := c.post("/commands", draft, &result)
	return result, err
}

// UpdateCommand 更新命令。
func (c *Client) UpdateCommand(id string, draft CommandDraft) (Command, error) {
	var result Command
	err := c.put("/commands/"+url.PathEscape(id), draft, &result)
	return result, err
}

// DeleteCommand 删除命令。
func (c *Client) DeleteCommand(id string) (Deleted, error) {
	var result Deleted
	err := c.delete("/commands/"+url.PathEscape(id), &result)
	return result, err
}

// ListCollections 获取收藏夹节点；repoID 非空时按仓库过滤。
func (c *Client) ListCollections(repoID string) (map[string]CollectionNode, error) {
	var query url.Values
	if repoID != "" {
		query = url.Values{"repoId": {repoID}}
	}
	var result struct {
		Nodes map[string]CollectionNode `json:"nodes"`
	}
	err := c.get("/collections", query, &result)
	return result.Nodes, err
}

// CreateCollection 创建收藏夹。
func (c *Client) CreateCollection(repoID, parentID, name string) (CollectionNode, error) {
	body := struct {
		RepoID   string `json:"repoId"`
		ParentID string `json:"parentId"`
		Name     string `json:"name"`
	}{RepoID: repoID, ParentID: parentID, Name: name}
	var result CollectionNode
	err := c.post("/collections", body, &result)
	return result, err
}

// RenameCollection 重命名收藏夹。
func (c *Client) RenameCollection(id, name string) (CollectionNode, error) {
	body := struct {
		Name string `json:"name"`
	}{Name: name}
	var result CollectionNode
	err := c.put("/collections/"+url.PathEscape(id), body, &result)
	return result, err
}

// DeleteCollection 解散收藏夹。
func (c *Client) DeleteCollection(id string) (Deleted, error) {
	var result Deleted
	err := c.delete("/collections/"+url.PathEscape(id), &result)
	return result, err
}

// MoveCollection 移动收藏夹或命令节点。
func (c *Client) MoveCollection(req MoveRequest) error {
	return c.post("/collections/move", req, nil)
}

// ListQuickRuns 获取全部快捷运行条目。
func (c *Client) ListQuickRuns() ([]QuickRun, error) {
	var result struct {
		QuickRuns []QuickRun `json:"quickRuns"`
	}
	err := c.get("/quick-runs", nil, &result)
	return result.QuickRuns, err
}

// GetQuickRun 获取单个快捷运行条目。
func (c *Client) GetQuickRun(id string) (QuickRun, error) {
	var result QuickRun
	err := c.get("/quick-runs/"+url.PathEscape(id), nil, &result)
	return result, err
}

// CreateQuickRun 创建快捷运行条目。
func (c *Client) CreateQuickRun(name string, commandIDs []string) (QuickRun, error) {
	body := struct {
		Name       string   `json:"name"`
		CommandIDs []string `json:"commandIds"`
	}{Name: name, CommandIDs: commandIDs}
	var result QuickRun
	err := c.post("/quick-runs", body, &result)
	return result, err
}

// UpdateQuickRun 更新快捷运行条目。
func (c *Client) UpdateQuickRun(id, name string, commandIDs []string) (QuickRun, error) {
	body := struct {
		Name       string   `json:"name"`
		CommandIDs []string `json:"commandIds"`
	}{Name: name, CommandIDs: commandIDs}
	var result QuickRun
	err := c.put("/quick-runs/"+url.PathEscape(id), body, &result)
	return result, err
}

// DeleteQuickRun 删除快捷运行条目。
func (c *Client) DeleteQuickRun(id string) (Deleted, error) {
	var result Deleted
	err := c.delete("/quick-runs/"+url.PathEscape(id), &result)
	return result, err
}
