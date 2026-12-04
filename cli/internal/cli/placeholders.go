package cli

import (
	"encoding/json"
	"fmt"
	"strings"

	"fast-window-command-runner-cli/internal/client"
)

// parsePlaceholdersJSON 解析 --placeholders-json 传入的占位符数组。
// 支持直接传 JSON 文件路径（以 .json 结尾或文件存在时）。
func parsePlaceholdersJSON(raw string) ([]client.Placeholder, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return []client.Placeholder{}, nil
	}
	var placeholders []client.Placeholder
	if err := json.Unmarshal([]byte(raw), &placeholders); err != nil {
		return nil, usageErrorf("--placeholders-json 不是合法的占位符数组 JSON: %v", err)
	}
	return placeholders, nil
}

// printPlaceholders 人类可读地输出占位符列表。
func printPlaceholders(a *App, placeholders []client.Placeholder) {
	if len(placeholders) == 0 {
		return
	}
	fmt.Fprintln(a.out, "占位符  :")
	for _, item := range placeholders {
		mode := item.ValueMode
		if mode == "" {
			mode = "select"
		}
		values := "-"
		if len(item.Values) > 0 {
			values = strings.Join(item.Values, ", ")
		}
		fmt.Fprintf(a.out, "  - {{%s}} [%s] 候选值: %s\n", item.Name, mode, values)
	}
}
