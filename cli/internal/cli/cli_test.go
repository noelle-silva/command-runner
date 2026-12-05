package cli

import (
	"bytes"
	"encoding/json"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	"fast-window-command-runner-cli/internal/config"
)

const testAPIKey = "crk_test_key_0123456789abcdef"

// testEnv 是一次 CLI 测试的上下文。
type testEnv struct {
	t          *testing.T
	backend    *fakeBackend
	configPath string
}

// newTestEnv 启动假后端并写入指向它的配置文件。
func newTestEnv(t *testing.T) *testEnv {
	t.Helper()
	backend := newFakeBackend(testAPIKey)
	server := backend.Server()
	t.Cleanup(server.Close)
	parsed, err := url.Parse(server.URL)
	if err != nil {
		t.Fatal(err)
	}
	port, err := strconv.Atoi(parsed.Port())
	if err != nil {
		t.Fatal(err)
	}
	configPath := filepath.Join(t.TempDir(), "config.json")
	if err := config.Save(configPath, config.Config{Host: parsed.Hostname(), Port: port, APIKey: testAPIKey}); err != nil {
		t.Fatal(err)
	}
	return &testEnv{t: t, backend: backend, configPath: configPath}
}

// run 执行一次 CLI，返回 stdout、stderr 与退出码。
func (env *testEnv) run(args ...string) (string, string, int) {
	env.t.Helper()
	var stdout, stderr bytes.Buffer
	app := New(&stdout, &stderr)
	code := app.Run(append([]string{"--config", env.configPath}, args...))
	return stdout.String(), stderr.String(), code
}

// runOK 执行并要求退出码为 0。
func (env *testEnv) runOK(args ...string) string {
	env.t.Helper()
	stdout, stderr, code := env.run(args...)
	if code != ExitOK {
		env.t.Fatalf("命令 %v 退出码 = %d, want 0; stderr: %s", args, code, stderr)
	}
	return stdout
}

// runJSON 执行命令并解析 JSON 输出。
func (env *testEnv) runJSON(args ...string) any {
	env.t.Helper()
	output := env.runOK(append(args, "--json")...)
	var decoded any
	if err := json.Unmarshal([]byte(output), &decoded); err != nil {
		env.t.Fatalf("命令 %v 输出不是合法 JSON: %v\n输出: %s", args, err, output)
	}
	return decoded
}

func TestVersionAndHelp(t *testing.T) {
	env := newTestEnv(t)

	stdout := env.runOK("version")
	if !strings.Contains(stdout, "command-runner-cli") {
		t.Fatalf("version 输出不符: %s", stdout)
	}

	stdout = env.runOK("--version")
	if !strings.Contains(stdout, Version) {
		t.Fatalf("--version 输出不符: %s", stdout)
	}

	stdout = env.runOK("--help")
	for _, expected := range []string{"config", "health", "terminals", "repo", "command", "collection", "quick-run"} {
		if !strings.Contains(stdout, expected) {
			t.Fatalf("根帮助缺少 %q:\n%s", expected, stdout)
		}
	}
	if !strings.Contains(stdout, "不提供任何命令运行") {
		t.Fatalf("根帮助应说明安全边界:\n%s", stdout)
	}

	stdout = env.runOK("repo", "--help")
	if !strings.Contains(stdout, "reorder") {
		t.Fatalf("repo 帮助缺少 reorder:\n%s", stdout)
	}
}

func TestUsageErrorsExitCode2(t *testing.T) {
	env := newTestEnv(t)
	cases := [][]string{
		{"unknown-command"},
		{"repo", "unknown"},
		{"command", "add", "--repo", "repo-1"},
		{"repo", "get"},
		{"collection", "move", "node-1"},
		{"quick-run", "add", "--name", "x"},
	}
	for _, args := range cases {
		_, stderr, code := env.run(args...)
		if code != ExitUsage {
			t.Fatalf("命令 %v 退出码 = %d, want %d; stderr: %s", args, code, ExitUsage, stderr)
		}
		if !strings.Contains(stderr, "错误") {
			t.Fatalf("命令 %v 未输出错误信息: %s", args, stderr)
		}
	}
}

func TestMissingKeyIsUsageError(t *testing.T) {
	configPath := filepath.Join(t.TempDir(), "empty.json")
	var stdout, stderr bytes.Buffer
	app := New(&stdout, &stderr)
	code := app.Run([]string{"--config", configPath, "health"})
	if code != ExitUsage {
		t.Fatalf("缺少 Key 时退出码 = %d, want %d", code, ExitUsage)
	}
	if !strings.Contains(stderr.String(), "config set") {
		t.Fatalf("缺少 Key 的提示不清晰: %s", stderr.String())
	}
}

func TestWrongKeyIsBusinessError(t *testing.T) {
	env := newTestEnv(t)
	_, stderr, code := env.run("health", "--key", "crk_wrong_key_000000000000")
	if code != ExitError {
		t.Fatalf("错误 Key 时退出码 = %d, want %d", code, ExitError)
	}
	if !strings.Contains(stderr, "invalid or missing api key") {
		t.Fatalf("错误 Key 信息不符: %s", stderr)
	}
}

func TestHealth(t *testing.T) {
	env := newTestEnv(t)
	stdout := env.runOK("health")
	if !strings.Contains(stdout, "服务正常") {
		t.Fatalf("health 输出不符: %s", stdout)
	}
	result, ok := env.runJSON("health").(map[string]any)
	if !ok || result["ok"] != true {
		t.Fatalf("health JSON 不符: %+v", result)
	}
}

func TestConfigCommands(t *testing.T) {
	env := newTestEnv(t)

	stdout := env.runOK("config", "path")
	if strings.TrimSpace(stdout) != env.configPath {
		t.Fatalf("config path = %q, want %q", strings.TrimSpace(stdout), env.configPath)
	}

	// 位置写法。
	stdout = env.runOK("config", "set", "port", "19999", "key", "crk_positional_key_1234")
	if !strings.Contains(stdout, "19999") {
		t.Fatalf("config set 输出不符: %s", stdout)
	}
	cfg, err := config.Load(env.configPath)
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Port != 19999 || cfg.APIKey != "crk_positional_key_1234" {
		t.Fatalf("位置写法未生效: %+v", cfg)
	}

	// flag 写法。
	env.runOK("config", "set", "--port", "18888", "--key", "crk_flag_key_5678")
	cfg, err = config.Load(env.configPath)
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Port != 18888 || cfg.APIKey != "crk_flag_key_5678" {
		t.Fatalf("flag 写法未生效: %+v", cfg)
	}

	// show 打码。
	stdout = env.runOK("config", "show")
	if !strings.Contains(stdout, "crk_") || strings.Contains(stdout, "crk_flag_key_5678") {
		t.Fatalf("config show 未打码: %s", stdout)
	}
	view, ok := env.runJSON("config", "show").(map[string]any)
	if !ok {
		t.Fatal("config show --json 输出不是对象")
	}
	if view["apiKey"] == "crk_flag_key_5678" {
		t.Fatalf("config show --json 泄露了完整 Key: %+v", view)
	}
	if !strings.HasPrefix(view["apiKey"].(string), "crk_") {
		t.Fatalf("config show 打码应保留前缀: %+v", view)
	}

	// 非法端口。
	_, _, code := env.run("config", "set", "--port", "70000", "--key", "x")
	if code != ExitUsage {
		t.Fatalf("非法端口退出码 = %d", code)
	}
}

func TestRepoLifecycle(t *testing.T) {
	env := newTestEnv(t)

	created := env.runJSON("repo", "add", "--name", "demo", "--path", "E:/demo",
		"--close-mode", "countdown", "--countdown", "5", "--run-mode", "embedded",
		"--ownership", "attached",
		"--placeholders-json", `[{"name":"env","valueMode":"select","values":["dev","prod"]}]`)
	repo := created.(map[string]any)
	repoID := repo["id"].(string)
	if repo["name"] != "demo" || repo["closeMode"] != "countdown" {
		t.Fatalf("创建结果不符: %+v", repo)
	}

	stdout := env.runOK("repo", "list")
	if !strings.Contains(stdout, repoID) || !strings.Contains(stdout, "demo") {
		t.Fatalf("repo list 输出不符: %s", stdout)
	}

	stdout = env.runOK("repo", "get", repoID)
	if !strings.Contains(stdout, "E:/demo") {
		t.Fatalf("repo get 输出不符: %s", stdout)
	}

	// 局部更新：只改名字，其余字段保留。
	updated := env.runJSON("repo", "edit", repoID, "--name", "demo-renamed")
	repo = updated.(map[string]any)
	if repo["name"] != "demo-renamed" {
		t.Fatalf("rename 未生效: %+v", repo)
	}
	if repo["path"] != "E:/demo" || repo["closeMode"] != "countdown" ||
		repo["runMode"] != "embedded" || repo["processOwnership"] != "attached" {
		t.Fatalf("未传字段被覆盖: %+v", repo)
	}
	if countdown, _ := repo["countdownSeconds"].(float64); countdown != 5 {
		t.Fatalf("countdownSeconds 被覆盖: %+v", repo)
	}
	if placeholders, _ := repo["placeholders"].([]any); len(placeholders) != 1 {
		t.Fatalf("placeholders 被覆盖: %+v", repo)
	}

	if env.runOK("repo", "reorder", repoID) == "" {
		t.Fatal("repo reorder 无输出")
	}

	env.runOK("repo", "delete", repoID)
	list := env.runJSON("repo", "list").(map[string]any)
	if repos, _ := list["repos"].([]any); len(repos) != 0 {
		t.Fatalf("删除后仍有仓库: %+v", list)
	}
}

func TestCommandLifecycleAndPartialEdit(t *testing.T) {
	env := newTestEnv(t)
	repoID := env.runJSON("repo", "add", "--name", "demo", "--path", "E:/demo").(map[string]any)["id"].(string)

	created := env.runJSON("command", "add", "--repo", repoID, "--name", "build",
		"--script", "pnpm build", "--note", "构建", "--shell", "cmd",
		"--close-mode", "keep-open", "--run-mode", "console", "--ownership", "detached",
		"--confirm-run", "--notify").(map[string]any)
	commandID := created["id"].(string)
	if created["confirmBeforeRun"] != true || created["notifyOnComplete"] != true {
		t.Fatalf("布尔参数未生效: %+v", created)
	}
	if created["script"] != "pnpm build" {
		t.Fatalf("脚本未生效: %+v", created)
	}

	// 局部更新：只改 note，并显式关闭 confirm-run。
	updated := env.runJSON("command", "edit", commandID, "--note", "新备注", "--confirm-run=false").(map[string]any)
	if updated["note"] != "新备注" {
		t.Fatalf("note 未更新: %+v", updated)
	}
	if updated["confirmBeforeRun"] != false {
		t.Fatalf("--confirm-run=false 未清除布尔值: %+v", updated)
	}
	if updated["name"] != "build" || updated["script"] != "pnpm build" || updated["shellId"] != "cmd" {
		t.Fatalf("未传字段被覆盖: %+v", updated)
	}
	if updated["notifyOnComplete"] != true {
		t.Fatalf("未传布尔字段被覆盖: %+v", updated)
	}

	// --script-file。
	scriptPath := filepath.Join(t.TempDir(), "script.txt")
	if err := os.WriteFile(scriptPath, []byte("echo hi"), 0o600); err != nil {
		t.Fatal(err)
	}
	updated = env.runJSON("command", "edit", commandID, "--script-file", scriptPath).(map[string]any)
	if updated["script"] != "echo hi" {
		t.Fatalf("--script-file 未生效: %+v", updated)
	}

	// repo 过滤。
	filtered := env.runJSON("command", "list", "--repo", repoID).(map[string]any)
	if commands, _ := filtered["commands"].([]any); len(commands) != 1 {
		t.Fatalf("命令过滤结果不符: %+v", filtered)
	}

	env.runOK("command", "delete", commandID)
	_, stderr, code := env.run("command", "get", commandID)
	if code != ExitError || !strings.Contains(stderr, "未找到命令") {
		t.Fatalf("删除后 get 应返回业务错误: code=%d stderr=%s", code, stderr)
	}
}

func TestCommandEditRequiresChanges(t *testing.T) {
	env := newTestEnv(t)
	_, _, code := env.run("command", "edit", "cmd-1")
	if code != ExitUsage {
		t.Fatalf("无修改参数退出码 = %d", code)
	}
	// 所属仓库与树位置在编辑语义下不可变，应作为用法错误明确拒绝。
	for _, args := range [][]string{
		{"command", "edit", "cmd-1", "--repo", "repo-1"},
		{"command", "edit", "cmd-1", "--parent", "folder-1"},
		{"command", "edit", "cmd-1", "--script", "a", "--script-file", "b"},
	} {
		_, _, code := env.run(args...)
		if code != ExitUsage {
			t.Fatalf("命令 %v 应以用法错误退出，实际 %d", args, code)
		}
	}
}

func TestCollectionLifecycle(t *testing.T) {
	env := newTestEnv(t)
	repoID := env.runJSON("repo", "add", "--name", "demo", "--path", "E:/demo").(map[string]any)["id"].(string)

	folder := env.runJSON("collection", "add", "--repo", repoID, "--name", "工具").(map[string]any)
	folderID := folder["id"].(string)
	if folder["name"] != "工具" {
		t.Fatalf("创建收藏夹结果不符: %+v", folder)
	}

	renamed := env.runJSON("collection", "rename", folderID, "--name", "常用工具").(map[string]any)
	if renamed["name"] != "常用工具" {
		t.Fatalf("重命名未生效: %+v", renamed)
	}

	env.runOK("collection", "move", folderID, "--target", repoID, "--index", "0")

	list := env.runJSON("collection", "list", "--repo", repoID).(map[string]any)
	nodes, _ := list["nodes"].(map[string]any)
	if _, ok := nodes[folderID]; !ok {
		t.Fatalf("收藏夹列表缺少节点: %+v", list)
	}

	env.runOK("collection", "delete", folderID)
	list = env.runJSON("collection", "list", "--repo", repoID).(map[string]any)
	nodes, _ = list["nodes"].(map[string]any)
	if _, ok := nodes[folderID]; ok {
		t.Fatalf("删除后节点仍存在: %+v", list)
	}
}

func TestQuickRunLifecycle(t *testing.T) {
	env := newTestEnv(t)
	repoID := env.runJSON("repo", "add", "--name", "demo", "--path", "E:/demo").(map[string]any)["id"].(string)
	cmdA := env.runJSON("command", "add", "--repo", repoID, "--name", "a", "--script", "echo a").(map[string]any)["id"].(string)
	cmdB := env.runJSON("command", "add", "--repo", repoID, "--name", "b", "--script", "echo b").(map[string]any)["id"].(string)

	created := env.runJSON("quick-run", "add", "--name", "全部", "--commands", cmdA+","+cmdB).(map[string]any)
	quickRunID := created["id"].(string)
	ids, _ := created["commandIds"].([]any)
	if len(ids) != 2 {
		t.Fatalf("命令引用数量不符: %+v", created)
	}

	// 局部更新：只改名称。
	updated := env.runJSON("quick-run", "edit", quickRunID, "--name", "重命名").(map[string]any)
	if updated["name"] != "重命名" {
		t.Fatalf("名称未更新: %+v", updated)
	}
	if refs, _ := updated["commandIds"].([]any); len(refs) != 2 {
		t.Fatalf("未传的命令引用被覆盖: %+v", updated)
	}

	// 只改命令引用。
	updated = env.runJSON("quick-run", "edit", quickRunID, "--commands", cmdA).(map[string]any)
	if refs, _ := updated["commandIds"].([]any); len(refs) != 1 || refs[0] != cmdA {
		t.Fatalf("命令引用未更新: %+v", updated)
	}
	if updated["name"] != "重命名" {
		t.Fatalf("未传的名称被覆盖: %+v", updated)
	}

	env.runOK("quick-run", "delete", quickRunID)
	list := env.runJSON("quick-run", "list").(map[string]any)
	if items, _ := list["quickRuns"].([]any); len(items) != 0 {
		t.Fatalf("删除后仍有条目: %+v", list)
	}
}

func TestTerminalsList(t *testing.T) {
	env := newTestEnv(t)
	stdout := env.runOK("terminal", "list")
	if !strings.Contains(stdout, "cmd") || !strings.Contains(stdout, "pwsh") {
		t.Fatalf("终端列表输出不符: %s", stdout)
	}
	result := env.runJSON("terminals", "list").(map[string]any)
	shells, _ := result["shells"].([]any)
	if len(shells) != 2 {
		t.Fatalf("终端数量不符: %+v", result)
	}
}

func TestGlobalFlagsOverrideConfig(t *testing.T) {
	env := newTestEnv(t)
	// 配置文件里的 Key 正确，但显式覆盖为错误 Key 应导致鉴权失败。
	_, _, code := env.run("repo", "list", "--key", "crk_wrong_key_1111111111")
	if code != ExitError {
		t.Fatalf("显式覆盖 Key 后退出码 = %d", code)
	}

	// 显式覆盖端口为不可用端口应导致网络错误。
	_, stderr, code := env.run("repo", "list", "--port", "1")
	if code != ExitError {
		t.Fatalf("显式覆盖端口后退出码 = %d; stderr: %s", code, stderr)
	}
	if !strings.Contains(stderr, "无法连接") {
		t.Fatalf("网络错误信息不符: %s", stderr)
	}
}

func TestGlobalFlagAfterSubcommand(t *testing.T) {
	env := newTestEnv(t)
	// --json 位于子命令之后也应生效。
	stdout, stderr, code := env.run("repo", "list", "--json")
	if code != ExitOK {
		t.Fatalf("退出码 = %d; stderr: %s", code, stderr)
	}
	var decoded map[string]any
	if err := json.Unmarshal([]byte(stdout), &decoded); err != nil {
		t.Fatalf("--json 未生效: %v\n%s", err, stdout)
	}
}

func TestPortableDefaultConfigPath(t *testing.T) {
	var stdout, stderr bytes.Buffer
	app := New(&stdout, &stderr)
	if code := app.Run([]string{"config", "path"}); code != ExitOK {
		t.Fatalf("config path 失败: code=%d stderr=%s", code, stderr.String())
	}
	want, err := config.DefaultPath()
	if err != nil {
		t.Fatal(err)
	}
	got := strings.TrimSpace(stdout.String())
	if got != want {
		t.Fatalf("默认便携配置路径 = %q, want %q", got, want)
	}
	if filepath.Base(got) != "config.json" {
		t.Fatalf("默认便携配置文件名应为 config.json，实际: %s", got)
	}
}

func TestNoExecutionCommandsExist(t *testing.T) {
	env := newTestEnv(t)
	// CLI 不允许存在 run / stop / restart 等执行类入口。
	for _, candidate := range [][]string{
		{"run", "cmd-1"},
		{"stop", "run-1"},
		{"restart", "run-1"},
		{"command", "run", "cmd-1"},
		{"quick-run", "run", "qr-1"},
	} {
		_, _, code := env.run(candidate...)
		if code != ExitUsage {
			t.Fatalf("执行类命令 %v 不应被识别，退出码 = %d", candidate, code)
		}
	}
}
