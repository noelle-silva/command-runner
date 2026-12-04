package cli

import (
	"fast-window-command-runner-cli/internal/client"
	"fast-window-command-runner-cli/internal/config"
)

// newClient 按 --config > 环境变量 > 默认路径读取配置，
// 叠加 --host/--port/--key 覆盖后构造 API 客户端。
func (a *App) newClient(opts globalOptions) (*client.Client, error) {
	path, err := config.ResolvePath(opts.configPath)
	if err != nil {
		return nil, err
	}
	cfg, err := config.Load(path)
	if err != nil {
		return nil, err
	}
	if opts.hostSet {
		cfg.Host = opts.host
	}
	if opts.portSet {
		cfg.Port = opts.port
	}
	if opts.keySet {
		cfg.APIKey = opts.key
	}
	cfg.Normalize()

	if cfg.APIKey == "" {
		return nil, usageErrorf("尚未配置访问 Key，请先运行: command-runner-cli config set --port <%d> --key <apiKey>", cfg.Port)
	}
	if err := config.ValidatePort(cfg.Port); err != nil {
		return nil, usageErrorf("%v", err)
	}
	api, err := client.New(cfg.Host, cfg.Port, cfg.APIKey)
	if err != nil {
		return nil, err
	}
	return api, nil
}
