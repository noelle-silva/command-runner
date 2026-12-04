package cli

import (
	"errors"
	"strconv"
	"strings"
)

// errHelpRequested 由参数解析器在遇到 -h/--help 时返回。
var errHelpRequested = errors.New("help requested")

type flagKind int

const (
	kindString flagKind = iota
	kindInt
	kindBool
)

type flagSpec struct {
	name        string
	kind        flagKind
	stringValue *string
	intValue    *int
	boolValue   *bool
}

// flagSet 是支持任意位置混写参数/位置参数的极简解析器。
// 相比标准库 flag 包，它不会在遇到第一个位置参数时停止解析，
// 并且通过 Changed/Visit 精确记录哪些参数被显式传入（布尔参数亦支持 --flag=false）。
type flagSet struct {
	specs       map[string]*flagSpec
	order       []string
	changed     map[string]bool
	positionals []string
}

func newFlagSet() *flagSet {
	return &flagSet{specs: map[string]*flagSpec{}, changed: map[string]bool{}}
}

func (f *flagSet) register(spec *flagSpec) {
	f.specs[spec.name] = spec
	f.order = append(f.order, spec.name)
}

// String 注册字符串参数并返回取值指针。
func (f *flagSet) String(name, def string) *string {
	value := def
	f.register(&flagSpec{name: name, kind: kindString, stringValue: &value})
	return &value
}

// Int 注册整数参数并返回取值指针。
func (f *flagSet) Int(name string, def int) *int {
	value := def
	f.register(&flagSpec{name: name, kind: kindInt, intValue: &value})
	return &value
}

// Bool 注册布尔参数并返回取值指针。
func (f *flagSet) Bool(name string) *bool {
	value := false
	f.register(&flagSpec{name: name, kind: kindBool, boolValue: &value})
	return &value
}

// Parse 解析参数；支持 --name value、--name=value、-name value 与 --。
func (f *flagSet) Parse(args []string) error {
	f.changed = map[string]bool{}
	f.positionals = nil
	for index := 0; index < len(args); index++ {
		arg := args[index]
		if arg == "--" {
			f.positionals = append(f.positionals, args[index+1:]...)
			return nil
		}
		if arg == "-h" || arg == "--help" {
			return errHelpRequested
		}
		name, value, hasValue, isFlag := splitFlag(arg)
		if !isFlag {
			f.positionals = append(f.positionals, arg)
			continue
		}
		spec, ok := f.specs[name]
		if !ok {
			return usageErrorf("未知参数: %s", arg)
		}
		if spec.kind == kindBool {
			if !hasValue {
				*spec.boolValue = true
			} else {
				parsed, err := strconv.ParseBool(value)
				if err != nil {
					return usageErrorf("参数 --%s 需要布尔值 (true/false): %s", name, value)
				}
				*spec.boolValue = parsed
			}
		} else {
			if !hasValue {
				if index+1 >= len(args) {
					return usageErrorf("参数 --%s 缺少值", name)
				}
				index++
				value = args[index]
			}
			switch spec.kind {
			case kindString:
				*spec.stringValue = value
			case kindInt:
				parsed, err := strconv.Atoi(value)
				if err != nil {
					return usageErrorf("参数 --%s 需要整数: %s", name, value)
				}
				*spec.intValue = parsed
			}
		}
		f.changed[name] = true
	}
	return nil
}

// Changed 判断参数是否被显式传入。
func (f *flagSet) Changed(name string) bool {
	return f.changed[name]
}

// Visit 按注册顺序遍历被显式传入的参数。
func (f *flagSet) Visit(fn func(name string)) {
	for _, name := range f.order {
		if f.changed[name] {
			fn(name)
		}
	}
}

// AnyChanged 判断给定参数中是否有任意一个被显式传入。
func (f *flagSet) AnyChanged(names ...string) bool {
	for _, name := range names {
		if f.changed[name] {
			return true
		}
	}
	return false
}

// Args 返回位置参数。
func (f *flagSet) Args() []string {
	return f.positionals
}

// splitFlag 识别 --name、--name=value、-name 与 -name=value。
func splitFlag(arg string) (name, value string, hasValue, ok bool) {
	if len(arg) < 2 || arg[0] != '-' {
		return "", "", false, false
	}
	trimmed := arg[1:]
	if strings.HasPrefix(trimmed, "-") {
		trimmed = trimmed[1:]
	}
	if trimmed == "" || trimmed == "-" {
		return "", "", false, false
	}
	if index := strings.IndexByte(trimmed, '='); index >= 0 {
		return trimmed[:index], trimmed[index+1:], true, true
	}
	return trimmed, "", false, true
}
