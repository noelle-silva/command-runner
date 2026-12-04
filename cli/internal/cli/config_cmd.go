package cli

import (
	"fmt"
	"strconv"
	"strings"

	"fast-window-command-runner-cli/internal/config"
)

// configView 是 config show 的输出结构（Key 已打码）。
type configView struct {
	Path   string `json:"path"`
	Host   string `json:"host"`
	Port   int    `json:"port"`
	APIKey string `json:"apiKey"`
}

// runConfig 处理 config 子命令；globalConfigPath 是命令名前 --config 指定的路径。
func (a *App) runConfig(globalConfigPath string, args []string) error {
	if len(args) == 0 {
		a.printConfigHelp(a.out)
		return nil
	}
	switch args[0] {
	case "-h", "--help":
		a.printConfigHelp(a.out)
		return nil
	case "set":
		return a.runConfigSet(globalConfigPath, args[1:])
	case "show":
		return a.runConfigShow(globalConfigPath, args[1:])
	case "path":
		return a.runConfigPath(globalConfigPath, args[1:])
	default:
		return usageErrorf("未知的 config 子命令: %s", args[0])
	}
}

// runConfigSet 支持两种等价写法：
//
//	config set --port <port> --key <key> [--host <host>] [--config <path>]
//	config set port <port> | config set key <key> | config set host <host>
func (a *App) runConfigSet(globalConfigPath string, args []string) error {
	fs := newFlagSet()
	configPath := fs.String("config", "")
	host := fs.String("host", "")
	port := fs.Int("port", 0)
	key := fs.String("key", "")
	if err := a.parseFlags(fs, args, a.printConfigSetHelp); err != nil {
		return err
	}

	// 位置写法：config set <字段> <值>，可连续多组；与 flag 写法等价。
	positionals := fs.Args()
	if len(positionals)%2 != 0 {
		return usageErrorf("位置参数必须成对出现: config set <host|port|key> <值>")
	}
	for index := 0; index < len(positionals); index += 2 {
		name, value := positionals[index], positionals[index+1]
		switch name {
		case "host":
			*host = value
		case "key":
			*key = value
		case "port":
			parsed, err := strconv.Atoi(value)
			if err != nil {
				return usageErrorf("端口必须是整数: %s", value)
			}
			*port = parsed
		default:
			return usageErrorf("未知的配置字段: %s（可用: host / port / key）", name)
		}
	}
	// 统一两种写法：任一来源显式指定该字段即视为修改。
	specified := func(field string) bool {
		return fs.Changed(field) || hasPositionalField(positionals, field)
	}
	if !specified("host") && !specified("port") && !specified("key") {
		return usageErrorf("请至少指定一个要修改的字段（--host / --port / --key）")
	}

	resolvedPath, err := resolveConfigPath(globalConfigPath, *configPath)
	if err != nil {
		return err
	}
	cfg, err := config.Load(resolvedPath)
	if err != nil {
		return err
	}
	if specified("host") {
		cfg.Host = strings.TrimSpace(*host)
	}
	if specified("port") {
		if err := config.ValidatePort(*port); err != nil {
			return usageErrorf("%v", err)
		}
		cfg.Port = *port
	}
	if specified("key") {
		cfg.APIKey = strings.TrimSpace(*key)
	}
	if err := cfg.Validate(); err != nil {
		return usageErrorf("%v", err)
	}
	if err := config.Save(resolvedPath, cfg); err != nil {
		return err
	}

	fmt.Fprintf(a.out, "已保存配置: %s\n", resolvedPath)
	fmt.Fprintf(a.out, "  host: %s\n", cfg.Host)
	fmt.Fprintf(a.out, "  port: %d\n", cfg.Port)
	fmt.Fprintf(a.out, "  key : %s\n", maskedKeyText(config.MaskKey(cfg.APIKey)))
	return nil
}

func (a *App) runConfigShow(globalConfigPath string, args []string) error {
	fs := newFlagSet()
	configPath := fs.String("config", "")
	jsonOut := fs.Bool("json")
	if err := a.parseFlags(fs, args, a.printConfigShowHelp); err != nil {
		return err
	}
	if len(fs.Args()) > 0 {
		return usageErrorf("config show 不接受位置参数: %s", strings.Join(fs.Args(), " "))
	}

	resolvedPath, err := resolveConfigPath(globalConfigPath, *configPath)
	if err != nil {
		return err
	}
	cfg, err := config.Load(resolvedPath)
	if err != nil {
		return err
	}
	view := configView{
		Path:   resolvedPath,
		Host:   cfg.Host,
		Port:   cfg.Port,
		APIKey: config.MaskKey(cfg.APIKey),
	}
	if *jsonOut {
		return a.writeJSON(view)
	}
	fmt.Fprintf(a.out, "配置文件: %s\n", view.Path)
	fmt.Fprintf(a.out, "host    : %s\n", view.Host)
	fmt.Fprintf(a.out, "port    : %d\n", view.Port)
	fmt.Fprintf(a.out, "apiKey  : %s\n", maskedKeyText(view.APIKey))
	return nil
}

func (a *App) runConfigPath(globalConfigPath string, args []string) error {
	fs := newFlagSet()
	configPath := fs.String("config", "")
	if err := a.parseFlags(fs, args, a.printConfigPathHelp); err != nil {
		return err
	}
	if len(fs.Args()) > 0 {
		return usageErrorf("config path 不接受位置参数: %s", strings.Join(fs.Args(), " "))
	}
	resolvedPath, err := resolveConfigPath(globalConfigPath, *configPath)
	if err != nil {
		return err
	}
	fmt.Fprintln(a.out, resolvedPath)
	return nil
}

// resolveConfigPath 处理 config 子命令内外的 --config 路径：子命令参数优先于命令名前参数。
func resolveConfigPath(globalPath, localPath string) (string, error) {
	path := localPath
	if path == "" {
		path = globalPath
	}
	return config.ResolvePath(path)
}

// hasPositionalField 判断位置写法中是否指定了某个字段。
func hasPositionalField(positionals []string, field string) bool {
	for index := 0; index < len(positionals); index += 2 {
		if positionals[index] == field {
			return true
		}
	}
	return false
}

func maskedKeyText(masked string) string {
	if masked == "" {
		return "(未配置)"
	}
	return masked
}
