package cli

import (
	"encoding/json"
	"fmt"
	"io"
	"strings"
)

// printWriter 收敛 CLI 人类可读输出的写入口：首次写入失败后停止继续写入，
// 并保留错误，由 App.Run 在返回前统一转成退出码，避免在每个输出点重复错误分支。
type printWriter struct {
	w   io.Writer
	err error
}

func newPrintWriter(w io.Writer) *printWriter {
	return &printWriter{w: w}
}

// printf 输出格式化文本；写入失败时记录错误并停止后续输出。
func (p *printWriter) printf(format string, args ...any) {
	if p.err != nil {
		return
	}
	_, p.err = fmt.Fprintf(p.w, format, args...)
}

// println 输出一行文本；写入失败时记录错误并停止后续输出。
func (p *printWriter) println(args ...any) {
	if p.err != nil {
		return
	}
	_, p.err = fmt.Fprintln(p.w, args...)
}

// writeJSON 输出标准格式化 JSON。
func (a *App) writeJSON(value any) error {
	encoder := json.NewEncoder(a.out.w)
	encoder.SetIndent("", "  ")
	encoder.SetEscapeHTML(false)
	return encoder.Encode(value)
}

// table 是一个极简的等宽列对齐表格。
type table struct {
	headers []string
	rows    [][]string
}

// addRow 追加一行。
func (t *table) addRow(cells ...string) {
	t.rows = append(t.rows, cells)
}

// render 以稳定的列宽输出表格。
func (t *table) render(w *printWriter) {
	widths := make([]int, len(t.headers))
	for index, header := range t.headers {
		widths[index] = displayWidth(header)
	}
	for _, row := range t.rows {
		for index, cell := range row {
			if index < len(widths) {
				if cellWidth := displayWidth(cell); cellWidth > widths[index] {
					widths[index] = cellWidth
				}
			}
		}
	}
	writeLine := func(cells []string) {
		parts := make([]string, 0, len(cells))
		for index, cell := range cells {
			if index >= len(widths) {
				parts = append(parts, cell)
				continue
			}
			padding := widths[index] - displayWidth(cell)
			if index == len(cells)-1 {
				parts = append(parts, cell)
			} else {
				parts = append(parts, cell+strings.Repeat(" ", padding))
			}
		}
		w.println(strings.TrimRight(strings.Join(parts, "  "), " "))
	}
	writeLine(t.headers)
	separator := make([]string, len(t.headers))
	for index, width := range widths {
		separator[index] = strings.Repeat("-", width)
	}
	writeLine(separator)
	for _, row := range t.rows {
		writeLine(row)
	}
}

// displayWidth 估算终端显示宽度：CJK 与全角字符按 2 列计。
func displayWidth(text string) int {
	width := 0
	for _, r := range text {
		if isWideRune(r) {
			width += 2
			continue
		}
		width++
	}
	return width
}

func isWideRune(r rune) bool {
	switch {
	case r >= 0x1100 && r <= 0x115F, // Hangul Jamo
		r >= 0x2E80 && r <= 0xA4CF, // CJK 部首、汉字、假名等
		r >= 0xAC00 && r <= 0xD7A3, // Hangul 音节
		r >= 0xF900 && r <= 0xFAFF, // CJK 兼容汉字
		r >= 0xFE30 && r <= 0xFE4F, // CJK 兼容形式
		r >= 0xFF00 && r <= 0xFF60, // 全角形式
		r >= 0xFFE0 && r <= 0xFFE6:
		return true
	}
	return false
}

// dashIfEmpty 在人类可读输出中把空值显示为 "-"。
func dashIfEmpty(value string) string {
	if value == "" {
		return "-"
	}
	return value
}

// boolText 把布尔值转换为中文文案。
func boolText(value bool) string {
	if value {
		return "是"
	}
	return "否"
}
