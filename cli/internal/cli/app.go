// Package cli 实现 command-runner-cli 的命令行路由、参数解析与输出。
package cli

import (
	"errors"
	"fmt"
	"io"
)

// Version 是 CLI 版本号，可在构建时通过 -ldflags "-X .../internal/cli.Version=..." 覆盖。
var Version = "0.1.0"

// 进程退出码约定。
const (
	ExitOK    = 0
	ExitError = 1
	ExitUsage = 2
)

// errHelpShown 表示帮助信息已输出，调用方应按成功处理。
var errHelpShown = errors.New("help shown")

// UsageError 表示参数或用法错误（退出码 2）。
type UsageError struct {
	Message string
}

func (e *UsageError) Error() string {
	return e.Message
}

func usageErrorf(format string, args ...any) error {
	return &UsageError{Message: fmt.Sprintf(format, args...)}
}

// App 承载一次 CLI 调用的输入输出流；不直接依赖 os.Stdout，便于测试。
type App struct {
	out    *printWriter
	errOut *printWriter
}

// New 创建 CLI 应用实例。
func New(out, errOut io.Writer) *App {
	return &App{out: newPrintWriter(out), errOut: newPrintWriter(errOut)}
}

// Run 执行一次命令行调用并返回退出码。
// 标准输出写入失败属于真实错误：命令成功或已输出帮助但内容没能完整交付时，
// 同样必须以非零退出，因此统一在退出码为成功时复查写错误。
func (a *App) Run(args []string) int {
	code := a.run(args)
	if code == ExitOK {
		if err := a.outputError(); err != nil {
			return a.reportError(err)
		}
	}
	return code
}

func (a *App) run(args []string) int {
	opts, rest, err := extractLeadingGlobals(args)
	if err != nil {
		return a.reportError(err)
	}
	if len(rest) == 0 {
		a.printRootHelp(a.errOut)
		a.errOut.println("\n提示: 运行 'command-runner-cli --help' 查看完整用法。")
		return ExitUsage
	}

	command, body := rest[0], rest[1:]
	switch command {
	case "-h", "--help", "help":
		if command == "help" && len(body) > 0 {
			return a.run(append(append([]string{}, body...), "--help"))
		}
		a.printRootHelp(a.out)
		return ExitOK
	case "-v", "--version", "version":
		a.out.printf("command-runner-cli %s\n", Version)
		return ExitOK
	case "config":
		// config 是配置管理命令，--host/--port/--key 属于它自己的字段参数，
		// 不做全局参数提取，避免语义冲突；仅沿用前置 --config 指定的配置文件。
		if opts.hostSet || opts.portSet || opts.keySet || opts.json {
			err = usageErrorf("config 命令不支持前置全局参数，请把 --host/--port/--key 放在 config set 之后")
		} else {
			err = a.runConfig(opts.configPath, body)
		}
	default:
		// 业务子命令允许全局覆盖参数出现在任意位置。
		var embedded globalOptions
		embedded, body, err = extractGlobalOptions(body)
		if err == nil {
			opts = opts.merge(embedded)
			switch command {
			case "health":
				err = a.runHealth(opts, body)
			case "terminals", "terminal":
				err = a.runTerminals(opts, body)
			case "repo", "repos":
				err = a.runRepo(opts, body)
			case "command", "commands", "cmd":
				err = a.runCommand(opts, body)
			case "collection", "collections", "folder":
				err = a.runCollection(opts, body)
			case "quick-run", "quick-runs", "qr":
				err = a.runQuickRun(opts, body)
			default:
				err = usageErrorf("未知命令: %s", command)
			}
		}
	}

	if err == nil || errors.Is(err, errHelpShown) {
		return ExitOK
	}
	return a.reportError(err)
}

// outputError 把标准输出写失败转换成真实错误。
func (a *App) outputError() error {
	if a.out.err == nil {
		return nil
	}
	return fmt.Errorf("写出输出失败: %w", a.out.err)
}

// reportError 输出错误并按错误类型返回退出码。
func (a *App) reportError(err error) int {
	var usageErr *UsageError
	if errors.As(err, &usageErr) {
		a.errOut.printf("错误: %s\n", usageErr.Message)
		a.errOut.println("提示: 运行 'command-runner-cli --help' 查看用法。")
		return ExitUsage
	}
	a.errOut.printf("错误: %v\n", err)
	return ExitError
}

// extractLeadingGlobals 提取命令名之前的全局参数（如 --config / --json）。
func extractLeadingGlobals(args []string) (globalOptions, []string, error) {
	var opts globalOptions
	index := 0
	for index < len(args) {
		name, value, hasValue, isFlag := splitFlag(args[index])
		if !isFlag || !isGlobalFlag(name) {
			break
		}
		consumed, err := applyGlobalFlag(&opts, name, value, hasValue, args, index)
		if err != nil {
			return opts, nil, err
		}
		index += consumed
	}
	return opts, args[index:], nil
}

// parseFlags 解析子命令参数，并把 -h/--help 转换为统一的帮助输出。
func (a *App) parseFlags(fs *flagSet, args []string, printHelp func(*printWriter)) error {
	err := fs.Parse(args)
	if err == nil {
		return nil
	}
	if errors.Is(err, errHelpRequested) {
		printHelp(a.out)
		return errHelpShown
	}
	return err
}
