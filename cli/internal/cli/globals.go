package cli

import "strconv"

// globalOptions 是所有业务子命令共享的全局覆盖参数。
type globalOptions struct {
	configPath string
	host       string
	hostSet    bool
	port       int
	portSet    bool
	key        string
	keySet     bool
	json       bool
}

// merge 用后解析的全局参数覆盖先前的值。
func (o globalOptions) merge(other globalOptions) globalOptions {
	if other.configPath != "" {
		o.configPath = other.configPath
	}
	if other.hostSet {
		o.host = other.host
		o.hostSet = true
	}
	if other.portSet {
		o.port = other.port
		o.portSet = true
	}
	if other.keySet {
		o.key = other.key
		o.keySet = true
	}
	if other.json {
		o.json = true
	}
	return o
}

func isGlobalFlag(name string) bool {
	switch name {
	case "config", "host", "port", "key", "json":
		return true
	}
	return false
}

// applyGlobalFlag 把一个全局参数写入 opts，返回消费掉的参数个数（1 或 2）。
func applyGlobalFlag(opts *globalOptions, name, value string, hasValue bool, args []string, index int) (int, error) {
	if name == "json" {
		if !hasValue {
			opts.json = true
			return 1, nil
		}
		parsed, err := strconv.ParseBool(value)
		if err != nil {
			return 0, usageErrorf("参数 --json 需要布尔值 (true/false): %s", value)
		}
		opts.json = parsed
		return 1, nil
	}
	if !hasValue {
		if index+1 >= len(args) {
			return 0, usageErrorf("参数 --%s 缺少值", name)
		}
		value = args[index+1]
	}
	switch name {
	case "config":
		opts.configPath = value
	case "host":
		opts.host = value
		opts.hostSet = true
	case "port":
		port, err := strconv.Atoi(value)
		if err != nil {
			return 0, usageErrorf("参数 --port 需要整数: %s", value)
		}
		opts.port = port
		opts.portSet = true
	case "key":
		opts.key = value
		opts.keySet = true
	}
	if hasValue {
		return 1, nil
	}
	return 2, nil
}

// extractGlobalOptions 从任意位置提取全局参数，返回剩余参数。
// 非全局参数原样保留，交由各子命令的参数解析器处理。
func extractGlobalOptions(args []string) (globalOptions, []string, error) {
	var opts globalOptions
	rest := make([]string, 0, len(args))
	for index := 0; index < len(args); index++ {
		arg := args[index]
		if arg == "--" {
			rest = append(rest, args[index:]...)
			break
		}
		name, value, hasValue, isFlag := splitFlag(arg)
		if !isFlag || !isGlobalFlag(name) {
			rest = append(rest, arg)
			continue
		}
		consumed, err := applyGlobalFlag(&opts, name, value, hasValue, args, index)
		if err != nil {
			return opts, nil, err
		}
		index += consumed - 1
	}
	return opts, rest, nil
}
