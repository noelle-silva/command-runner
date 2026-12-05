// Package config 负责 CLI 便携连接配置的定位、读写与校验。
//
// 纯便携配置：配置永远跟随可执行文件，不使用用户主目录或系统配置目录。
// 配置文件解析优先级：
//  1. 显式传入的路径（--config <path>）
//  2. <可执行文件所在目录>/config.json
package config

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

const (
	// DefaultHost 是未指定 host 时的连接主机。
	DefaultHost = "127.0.0.1"
	// DefaultPort 是未指定 port 时的连接端口，与后端外部控制默认端口一致。
	DefaultPort = 18765

	configFileName = "config.json"
	dirPerm        = 0o700
	filePerm       = 0o600
)

// executablePath 指向获取当前可执行文件路径的函数，测试可替换以验证便携路径解析。
var executablePath = os.Executable

// Config 是 CLI 持久化的连接配置。
type Config struct {
	Host   string `json:"host"`
	Port   int    `json:"port"`
	APIKey string `json:"apiKey"`
}

// Normalize 补全默认值并去除首尾空白。
func (c *Config) Normalize() {
	c.Host = strings.TrimSpace(c.Host)
	if c.Host == "" {
		c.Host = DefaultHost
	}
	c.APIKey = strings.TrimSpace(c.APIKey)
}

// Validate 校验配置是否足以发起请求。
func (c Config) Validate() error {
	if strings.TrimSpace(c.Host) == "" {
		return errors.New("host 不能为空")
	}
	return ValidatePort(c.Port)
}

// ValidatePort 校验端口取值范围 1-65535。
func ValidatePort(port int) error {
	if port < 1 || port > 65535 {
		return fmt.Errorf("端口必须在 1-65535 之间: %d", port)
	}
	return nil
}

// MaskKey 对 Key 打码，仅保留首尾各 4 个字符；过短的 Key 全部打码。
func MaskKey(key string) string {
	if key == "" {
		return ""
	}
	const edge = 4
	if len(key) <= edge*2 {
		return strings.Repeat("*", len(key))
	}
	return key[:edge] + strings.Repeat("*", len(key)-edge*2) + key[len(key)-edge:]
}

// ResolvePath 按优先级解析配置文件路径：显式 --config 优先，否则回落到可执行文件旁的 config.json。
func ResolvePath(flagPath string) (string, error) {
	if path := strings.TrimSpace(flagPath); path != "" {
		return filepath.Abs(path)
	}
	return DefaultPath()
}

// DefaultPath 返回便携模式下的默认配置文件路径：<可执行文件所在目录>/config.json。
func DefaultPath() (string, error) {
	exe, err := executablePath()
	if err != nil {
		return "", fmt.Errorf("无法定位可执行文件路径: %w", err)
	}
	if resolved, err := filepath.EvalSymlinks(exe); err == nil {
		exe = resolved
	}
	abs, err := filepath.Abs(exe)
	if err != nil {
		return "", fmt.Errorf("无法解析可执行文件目录: %w", err)
	}
	return filepath.Join(filepath.Dir(abs), configFileName), nil
}

// Load 读取配置文件；文件不存在时返回带默认值的空配置且不报错。
func Load(path string) (Config, error) {
	cfg := Config{Host: DefaultHost, Port: DefaultPort}
	bytes, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return cfg, nil
		}
		return cfg, fmt.Errorf("读取配置文件失败: %w", err)
	}
	if len(bytes) == 0 {
		return cfg, nil
	}
	if err := json.Unmarshal(bytes, &cfg); err != nil {
		return cfg, fmt.Errorf("配置文件格式错误: %w", err)
	}
	cfg.Normalize()
	if cfg.Port == 0 {
		cfg.Port = DefaultPort
	}
	return cfg, nil
}

// Save 以收紧的权限写入配置文件（目录 0700、文件 0600）。
func Save(path string, cfg Config) error {
	cfg.Normalize()
	if err := os.MkdirAll(filepath.Dir(path), dirPerm); err != nil {
		return fmt.Errorf("创建配置目录失败: %w", err)
	}
	bytes, err := json.MarshalIndent(cfg, "", "  ")
	if err != nil {
		return fmt.Errorf("序列化配置失败: %w", err)
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, append(bytes, '\n'), filePerm); err != nil {
		return fmt.Errorf("写入配置失败: %w", err)
	}
	if err := os.Rename(tmp, path); err != nil {
		return fmt.Errorf("保存配置失败: %w", err)
	}
	return nil
}
