package config

import (
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestMaskKey(t *testing.T) {
	cases := []struct {
		key  string
		want string
	}{
		{"", ""},
		{"short", "*****"},
		{"12345678", "********"},
		{"crk_0123456789abcdef", "crk_************cdef"},
	}
	for _, testCase := range cases {
		if got := MaskKey(testCase.key); got != testCase.want {
			t.Fatalf("MaskKey(%q) = %q, want %q", testCase.key, got, testCase.want)
		}
	}
}

func TestValidatePort(t *testing.T) {
	for _, port := range []int{0, -1, 65536} {
		if err := ValidatePort(port); err == nil {
			t.Fatalf("ValidatePort(%d) 应返回错误", port)
		}
	}
	for _, port := range []int{1, 18765, 65535} {
		if err := ValidatePort(port); err != nil {
			t.Fatalf("ValidatePort(%d) = %v", port, err)
		}
	}
}

func TestLoadMissingFileReturnsDefaults(t *testing.T) {
	path := filepath.Join(t.TempDir(), "missing", "config.json")
	cfg, err := Load(path)
	if err != nil {
		t.Fatalf("Load 返回错误: %v", err)
	}
	if cfg.Host != DefaultHost || cfg.Port != DefaultPort || cfg.APIKey != "" {
		t.Fatalf("默认配置不符: %+v", cfg)
	}
}

func TestLoadNormalizesAndFillsDefaults(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "config.json")
	content := `{"host":"  192.168.1.2  ","port":0,"apiKey":"  crk_test  "}`
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
	cfg, err := Load(path)
	if err != nil {
		t.Fatalf("Load 返回错误: %v", err)
	}
	if cfg.Host != "192.168.1.2" {
		t.Fatalf("host 未去空白: %q", cfg.Host)
	}
	if cfg.Port != DefaultPort {
		t.Fatalf("port=0 应回落默认端口，实际 %d", cfg.Port)
	}
	if cfg.APIKey != "crk_test" {
		t.Fatalf("apiKey 未去空白: %q", cfg.APIKey)
	}
}

func TestLoadInvalidJSON(t *testing.T) {
	path := filepath.Join(t.TempDir(), "config.json")
	if err := os.WriteFile(path, []byte("{bad json"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := Load(path); err == nil {
		t.Fatal("非法 JSON 应返回错误")
	}
}

func TestSaveRoundTripAndPermissions(t *testing.T) {
	path := filepath.Join(t.TempDir(), "nested", "dir", "config.json")
	cfg := Config{Host: " 10.0.0.1 ", Port: 18765, APIKey: "crk_secret_value_123456"}
	if err := Save(path, cfg); err != nil {
		t.Fatalf("Save 返回错误: %v", err)
	}

	loaded, err := Load(path)
	if err != nil {
		t.Fatalf("Load 返回错误: %v", err)
	}
	if loaded.Host != "10.0.0.1" || loaded.Port != 18765 || loaded.APIKey != "crk_secret_value_123456" {
		t.Fatalf("往返结果不符: %+v", loaded)
	}

	if runtime.GOOS != "windows" {
		info, err := os.Stat(path)
		if err != nil {
			t.Fatal(err)
		}
		if perm := info.Mode().Perm(); perm != 0o600 {
			t.Fatalf("配置文件权限 = %o, want 600", perm)
		}
		dirInfo, err := os.Stat(filepath.Dir(path))
		if err != nil {
			t.Fatal(err)
		}
		if perm := dirInfo.Mode().Perm(); perm != 0o700 {
			t.Fatalf("配置目录权限 = %o, want 700", perm)
		}
	}

	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var decoded map[string]any
	if err := json.Unmarshal(raw, &decoded); err != nil {
		t.Fatalf("保存结果不是合法 JSON: %v", err)
	}
	if _, exists := decoded["apiKey"]; !exists {
		t.Fatal("保存的 JSON 缺少 apiKey 字段")
	}
}

func TestResolvePathPriority(t *testing.T) {
	flagPath := filepath.Join(t.TempDir(), "flag.json")
	envPath := filepath.Join(t.TempDir(), "env.json")
	t.Setenv(EnvConfigPath, envPath)

	got, err := ResolvePath(flagPath)
	if err != nil {
		t.Fatal(err)
	}
	if got != flagPath {
		t.Fatalf("--config 优先失败: got %s", got)
	}

	got, err = ResolvePath("")
	if err != nil {
		t.Fatal(err)
	}
	if got != envPath {
		t.Fatalf("环境变量优先失败: got %s", got)
	}

	t.Setenv(EnvConfigPath, "")
	got, err = ResolvePath("")
	if err != nil {
		t.Fatal(err)
	}
	defaultPath, err := DefaultPath()
	if err != nil {
		t.Fatal(err)
	}
	if got != defaultPath {
		t.Fatalf("默认路径解析失败: got %s, want %s", got, defaultPath)
	}
	if !strings.HasSuffix(got, filepath.Join(".command-runner-cli", "config.json")) &&
		!strings.HasSuffix(got, filepath.Join("command-runner-cli", "config.json")) {
		t.Fatalf("默认路径不符合预期: %s", got)
	}
}

func TestDefaultPathUsesXdgOnNonWindows(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Windows 使用 USERPROFILE")
	}
	base := filepath.Join(t.TempDir(), "xdg")
	t.Setenv("XDG_CONFIG_HOME", base)
	got, err := DefaultPath()
	if err != nil {
		t.Fatal(err)
	}
	want := filepath.Join(base, ".command-runner-cli", "config.json")
	if got != want {
		t.Fatalf("默认路径 = %s, want %s", got, want)
	}
}
