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
		consumed, err := spec.apply(args, index, value, hasValue)
		if err != nil {
			return err
		}
		index += consumed
		f.changed[name] = true
	}
	return nil
}

// apply 解析一个已识别的 flag，返回额外消费的后续参数个数（0 或 1）。
func (spec *flagSpec) apply(args []string, index int, value string, hasValue bool) (int, error) {
	if spec.kind == kindBool {
		return 0, spec.applyBool(value, hasValue)
	}
	if !hasValue {
		if index+1 >= len(args) {
			return 0, usageErrorf("参数 --%s 缺少值", spec.name)
		}
		value = args[index+1]
	}
	if err := spec.applyValue(value); err != nil {
		return 0, err
	}
	if hasValue {
		return 0, nil
	}
	return 1, nil
}

// applyBool 写入布尔参数：裸 --flag 视为 true，--flag=false 走显式解析。
func (spec *flagSpec) applyBool(value string, hasValue bool) error {
	if !hasValue {
		*spec.boolValue = true
		return nil
	}
	parsed, err := strconv.ParseBool(value)
	if err != nil {
		return usageErrorf("参数 --%s 需要布尔值 (true/false): %s", spec.name, value)
	}
	*spec.boolValue = parsed
	return nil
}

// applyValue 把字符串值写入字符串或整数参数。
func (spec *flagSpec) applyValue(value string) error {
	switch spec.kind {
	case kindString:
		*spec.stringValue = value
	case kindInt:
		parsed, err := strconv.Atoi(value)
		if err != nil {
			return usageErrorf("参数 --%s 需要整数: %s", spec.name, value)
		}
		*spec.intValue = parsed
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
	trimmed := strings.TrimPrefix(arg[1:], "-")
	if trimmed == "" || trimmed == "-" {
		return "", "", false, false
	}
	if index := strings.IndexByte(trimmed, '='); index >= 0 {
		return trimmed[:index], trimmed[index+1:], true, true
	}
	return trimmed, "", false, true
}
