package cli

func (a *App) runHealth(opts globalOptions, args []string) error {
	fs := newFlagSet()
	if err := a.parseFlags(fs, args, a.printHealthHelp); err != nil {
		return err
	}
	if len(fs.Args()) > 0 {
		return usageErrorf("health 不接受位置参数")
	}

	api, err := a.newClient(opts)
	if err != nil {
		return err
	}
	health, err := api.Health()
	if err != nil {
		return err
	}
	if opts.json {
		return a.writeJSON(health)
	}
	a.out.printf("服务正常\n  地址: %s\n  时间: %s\n", api.BaseURL(), health.Time)
	return nil
}
