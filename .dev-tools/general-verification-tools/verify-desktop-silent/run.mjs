#!/usr/bin/env node
// verify-desktop-silent：完整静默实机档桌面验收原子。
//
// 外层模式：定位或构建应用包，交给 eucli-inst 托管拉起
//   launch/eucli-inst-desktop.toml，再以 --inner 运行本脚本；结束后核验
//   protect: clean、内层报告标记、进程树零残留与 CDP 端口关闭。
// 内层模式（--inner）：校验 WebView2 CDP 目标，通过 PowerShell + user32.dll
//   硬验收静默隐藏窗口，接入真机 CDP 完成运行时与租约隔离断言，留存截图与报告。
//
// 所有等待均为带超时的条件轮询，不使用盲目 sleep；所有运行数据落在租约目录。

import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

const SCRIPT_PATH = fileURLToPath(import.meta.url)
const SCRIPT_DIR = path.dirname(SCRIPT_PATH)
// 从 .dev-tools/general-verification-tools/verify-desktop-silent/ 上溯 3 级即仓库根。
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..', '..', '..')
const MANIFEST_PATH = 'launch/eucli-inst-desktop.toml'
const REPORT_FILE = 'verify-desktop-silent.report.json'
const SCREENSHOT_FILE = 'verify-desktop-silent.png'
const APP_DIR_CANDIDATES = [
  'dist-app/v5-windows/package',
  'dist-app/v5-windows-dev/package',
]
const INFRA_WINDOW_CLASSES = new Set(['tao thread event target', 'ime', 'msctfime ui'])
const TAURI_WINDOW_CLASS = 'tauri window'
const INNER_PASS_MARKER = '[verify-desktop-silent] inner PASS'

const USAGE = [
  '用法：node .dev-tools/general-verification-tools/verify-desktop-silent/run.mjs [--app-dir <dir>] [--build-if-missing]',
  '  --app-dir <dir>       指定应用包目录（含 command-runner.exe）；缺省依次探测 dist-app 两个产物',
  '  --build-if-missing    两个探测目录都不存在时执行 pnpm run build:app:dev',
].join('\n')

class ToolError extends Error {
  constructor(message) {
    super(message)
    this.name = 'ToolError'
  }
}

// ---------------------------------------------------------------------------
// 通用工具
// ---------------------------------------------------------------------------

function log(message) {
  process.stdout.write(`[verify-desktop-silent] ${message}\n`)
}

function errorText(error) {
  return String(error?.message || error || '未知错误')
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function findOnPath(name) {
  const delimiter = process.platform === 'win32' ? ';' : ':'
  const extensions = process.platform === 'win32'
    ? ['', '.exe', '.cmd', '.bat']
    : ['']
  const pathValue = String(process.env.PATH || process.env.Path || '')
  for (const directory of pathValue.split(delimiter)) {
    if (!directory) continue
    for (const extension of extensions) {
      const candidate = path.join(directory, name + extension)
      try {
        if (fs.statSync(candidate).isFile()) return candidate
      } catch {
        // 继续查找下一个候选。
      }
    }
  }
  return ''
}

function resolveNodeCli(name) {
  if (process.platform !== 'win32') return { command: name, prefixArgs: [] }
  const shimPath = findOnPath(`${name}.cmd`) || findOnPath(`${name}.bat`)
  if (!shimPath) throw new ToolError(`无法在 PATH 中定位 ${name} 命令`)
  const shimDir = path.dirname(shimPath)
  const shimText = fs.readFileSync(shimPath, 'utf8')
  const match = shimText.match(/[%~]*dp0%?[\\/]+([^"'\r\n]+?\.(?:c?js|mjs))/i)
  if (!match) throw new ToolError(`${name} 的 shim 未暴露可解析的 JS 入口：${shimPath}`)
  const jsPath = path.join(shimDir, match[1].replaceAll('/', '\\'))
  if (!fs.existsSync(jsPath)) throw new ToolError(`${name} 的 JS 入口不存在：${jsPath}`)
  return { command: process.execPath, prefixArgs: [jsPath] }
}

function runTool(label, spec, args, options = {}) {
  const { cwd = REPO_ROOT, timeoutMs = 120_000 } = options
  const command = spec.command
  const commandArgs = [...spec.prefixArgs, ...args]
  const startedAt = Date.now()
  log(`执行「${label}」：${path.basename(command)} ${commandArgs.join(' ')}`)
  const result = spawnSync(command, commandArgs, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    timeout: timeoutMs,
    maxBuffer: 64 * 1024 * 1024,
    env: process.env,
  })
  const elapsedMs = Date.now() - startedAt
  if (result.stdout) process.stdout.write(result.stdout)
  if (result.stderr) process.stderr.write(result.stderr)
  if (result.error) throw new ToolError(`「${label}」无法执行：${errorText(result.error)}`)
  if (result.status !== 0) {
    throw new ToolError(`「${label}」失败（退出码 ${result.status ?? 'null'}，耗时 ${elapsedMs}ms）`)
  }
  log(`完成「${label}」（耗时 ${elapsedMs}ms）`)
  return { status: result.status, stdout: result.stdout || '', stderr: result.stderr || '' }
}

function runStreaming(label, command, args, options = {}) {
  const { cwd = REPO_ROOT } = options
  log(`执行「${label}」：${command} ${args.join(' ')}`)
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      env: process.env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', chunk => {
      stdout += chunk.toString()
      process.stdout.write(chunk)
    })
    child.stderr.on('data', chunk => {
      stderr += chunk.toString()
      process.stderr.write(chunk)
    })
    child.on('error', error => reject(new ToolError(`「${label}」无法执行：${errorText(error)}`)))
    child.on('close', code => resolve({ status: code, stdout, stderr, output: `${stdout}${stderr}` }))
  })
}

function requireFile(filePath, label) {
  let stats = null
  try {
    stats = fs.statSync(filePath)
  } catch {
    stats = null
  }
  if (!stats || !stats.isFile()) throw new ToolError(`${label}不存在：${filePath}`)
  return stats
}

function isDirectory(dirPath) {
  try {
    return fs.statSync(dirPath).isDirectory()
  } catch {
    return false
  }
}

async function waitFor(label, probe, timeoutMs = 45_000, intervalMs = 300) {
  const deadline = Date.now() + timeoutMs
  let lastDetail = ''
  while (Date.now() < deadline) {
    try {
      const result = await probe()
      if (result.ok) return result.value
      lastDetail = result.detail || ''
    } catch (error) {
      lastDetail = errorText(error)
    }
    await sleep(intervalMs)
  }
  throw new ToolError(`等待「${label}」超时（${timeoutMs}ms）${lastDetail ? `：${lastDetail}` : ''}`)
}

function parseJsonPayload(text, label) {
  try {
    return JSON.parse(text)
  } catch {
    throw new ToolError(`${label} 返回非法 JSON：${String(text).slice(0, 400)}`)
  }
}

async function fetchJson(url, label, timeoutMs = 10_000) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetch(url, { cache: 'no-store', signal: controller.signal })
    const text = await response.text()
    if (!response.ok) throw new ToolError(`${label} 返回 HTTP ${response.status}`)
    return parseJsonPayload(text, label)
  } finally {
    clearTimeout(timer)
  }
}

function isAppUrl(url) {
  return typeof url === 'string'
    && (url.startsWith('http://tauri.localhost') || url.startsWith('http://127.0.0.1'))
}

function isTcpClosed(port) {
  return new Promise(resolve => {
    const socket = net.connect({ host: '127.0.0.1', port })
    const finish = closed => {
      socket.destroy()
      resolve(closed)
    }
    socket.setTimeout(1000)
    socket.once('connect', () => finish(false))
    socket.once('error', () => finish(true))
    socket.once('timeout', () => finish(false))
  })
}

// ---------------------------------------------------------------------------
// PowerShell 探测
// ---------------------------------------------------------------------------

function runPowerShell(script, env) {
  // 用 -EncodedCommand 传入完整脚本：多行 here-string 无法经 stdin 的 -Command - 正确解析。
  const encoded = Buffer.from(script, 'utf16le').toString('base64')
  const result = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 60_000,
    maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, ...env },
  })
  if (result.error) throw new ToolError(`PowerShell 无法执行：${errorText(result.error)}`)
  const stdout = String(result.stdout || '')
  if (result.status !== 0) {
    throw new ToolError(`PowerShell 探测失败（退出码 ${result.status ?? 'null'}）：${String(result.stderr || stdout).slice(0, 800)}`)
  }
  const beginMarker = 'CR_JSON_BEGIN'
  const endMarker = 'CR_JSON_END'
  const begin = stdout.indexOf(beginMarker)
  const end = stdout.indexOf(endMarker, begin + beginMarker.length)
  if (begin < 0 || end < 0) throw new ToolError(`PowerShell 探测输出缺少 JSON 标记：${stdout.slice(0, 400)}`)
  return parseJsonPayload(stdout.slice(begin + beginMarker.length, end), 'PowerShell 探测')
}

const WINDOW_PROBE_SCRIPT = `$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

public static class CrWindowProbe {
    public delegate bool EnumDesktopProc([MarshalAs(UnmanagedType.LPWStr)] string name, IntPtr lParam);
    public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern IntPtr OpenWindowStation(string name, bool inherit, uint access);

    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern bool EnumDesktops(IntPtr hWinSta, EnumDesktopProc lpEnumFunc, IntPtr lParam);

    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern IntPtr OpenDesktop(string name, uint flags, bool inherit, uint access);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern bool EnumDesktopWindows(IntPtr hDesktop, EnumWindowsProc lpEnumFunc, IntPtr lParam);

    [DllImport("user32.dll")]
    public static extern bool IsWindowVisible(IntPtr hWnd);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    public static extern int GetClassName(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);

    [DllImport("user32.dll")]
    public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);

    [DllImport("user32.dll")]
    public static extern bool CloseDesktop(IntPtr hDesktop);

    [DllImport("user32.dll")]
    public static extern bool CloseWindowStation(IntPtr hWinSta);

    // 验证进程可能与被测应用运行在同一窗口站的不同桌面上；
    // 因此遍历窗口站内的全部桌面，而不是只看当前线程所在桌面。
    public static string[] List(uint pid) {
        var items = new List<string>();
        const uint WINSTA_ENUMDESKTOPS = 0x0002;
        const uint WINSTA_READATTRIBUTES = 0x0001;
        const uint DESKTOP_ENUMERATE = 0x0001;
        const uint DESKTOP_READOBJECTS = 0x0002;
        var hWinSta = OpenWindowStation("WinSta0", false, WINSTA_ENUMDESKTOPS | WINSTA_READATTRIBUTES);
        if (hWinSta == IntPtr.Zero) return items.ToArray();
        try {
            EnumDesktops(hWinSta, (name, lParam) => {
                var hDesk = OpenDesktop(name, 0, false, DESKTOP_ENUMERATE | DESKTOP_READOBJECTS);
                if (hDesk == IntPtr.Zero) return true;
                try {
                    EnumDesktopWindows(hDesk, (hWnd, l) => {
                        uint windowPid;
                        GetWindowThreadProcessId(hWnd, out windowPid);
                        if (windowPid == pid) {
                            var cls = new StringBuilder(256);
                            GetClassName(hWnd, cls, cls.Capacity);
                            var title = new StringBuilder(512);
                            GetWindowText(hWnd, title, title.Capacity);
                            items.Add(hWnd.ToInt64().ToString() + "|" + (IsWindowVisible(hWnd) ? "1" : "0") + "|" + cls.ToString() + "|" + title.ToString().Replace("|", " "));
                        }
                        return true;
                    }, IntPtr.Zero);
                } finally {
                    CloseDesktop(hDesk);
                }
                return true;
            }, IntPtr.Zero);
        } finally {
            CloseWindowStation(hWinSta);
        }
        return items.ToArray();
    }
}
'@
$appDir = [Environment]::GetEnvironmentVariable('CR_VERIFY_APP_DIR')
if (-not $appDir) { throw 'CR_VERIFY_APP_DIR is required' }
$appDir = $appDir.Replace('/', [System.IO.Path]::DirectorySeparatorChar)
$procs = @(Get-CimInstance Win32_Process -Filter "Name = 'command-runner.exe'" | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($appDir, [System.StringComparison]::OrdinalIgnoreCase) })
$items = @()
foreach ($procInfo in $procs) {
    $process = Get-Process -Id $procInfo.ProcessId -ErrorAction SilentlyContinue
    $mainHandle = 0
    if ($process) { $mainHandle = [int64]$process.MainWindowHandle }
    $windows = @()
    foreach ($raw in [CrWindowProbe]::List([uint32]$procInfo.ProcessId)) {
        $parts = $raw.Split('|')
        $windows += [pscustomobject]@{
            hwnd = [int64]$parts[0]
            visible = ($parts[1] -eq '1')
            className = $parts[2]
            title = $parts[3]
        }
    }
    $items += [pscustomobject]@{
        pid = $procInfo.ProcessId
        executablePath = $procInfo.ExecutablePath
        mainWindowHandle = $mainHandle
        windows = @($windows)
    }
}
Write-Output ('CR_JSON_BEGIN' + (ConvertTo-Json -InputObject ([pscustomobject]@{ items = @($items) }) -Depth 8 -Compress) + 'CR_JSON_END')
`

const WEBVIEW_PROBE_SCRIPT = `$ErrorActionPreference = 'Stop'
$dataDir = [Environment]::GetEnvironmentVariable('CR_VERIFY_DATA_DIR')
if (-not $dataDir) { throw 'CR_VERIFY_DATA_DIR is required' }
$dataDir = $dataDir.Replace('/', [System.IO.Path]::DirectorySeparatorChar)
$procs = @(Get-CimInstance Win32_Process -Filter "Name = 'msedgewebview2.exe'")
$matches = @($procs | Where-Object { $_.CommandLine -and $_.CommandLine.IndexOf($dataDir, [System.StringComparison]::OrdinalIgnoreCase) -ge 0 })
$payload = [pscustomobject]@{
    total = $procs.Count
    matched = $matches.Count
    sample = @($matches | Select-Object -First 1 -ExpandProperty CommandLine)
}
Write-Output ('CR_JSON_BEGIN' + (ConvertTo-Json -InputObject $payload -Depth 4 -Compress) + 'CR_JSON_END')
`

const RESIDUAL_PROBE_SCRIPT = `$ErrorActionPreference = 'Stop'
$appPrefix = [Environment]::GetEnvironmentVariable('CR_VERIFY_APP_PREFIX')
$dataDir = [Environment]::GetEnvironmentVariable('CR_VERIFY_DATA_DIR')
if (-not $appPrefix) { throw 'CR_VERIFY_APP_PREFIX is required' }
if (-not $dataDir) { throw 'CR_VERIFY_DATA_DIR is required' }
$appPrefix = $appPrefix.Replace('/', [System.IO.Path]::DirectorySeparatorChar)
$dataDir = $dataDir.Replace('/', [System.IO.Path]::DirectorySeparatorChar)
$items = @(Get-CimInstance Win32_Process | Where-Object {
    ($_.ExecutablePath -and $_.ExecutablePath.StartsWith($appPrefix, [System.StringComparison]::OrdinalIgnoreCase)) -or
    ($_.CommandLine -and $_.CommandLine.IndexOf($dataDir, [System.StringComparison]::OrdinalIgnoreCase) -ge 0)
})
$samples = @($items | Select-Object -First 5 | ForEach-Object {
    [pscustomobject]@{ pid = $_.ProcessId; name = $_.Name; executablePath = $_.ExecutablePath }
})
$payload = [pscustomobject]@{
    count = $items.Count
    items = @($samples)
}
Write-Output ('CR_JSON_BEGIN' + (ConvertTo-Json -InputObject $payload -Depth 5 -Compress) + 'CR_JSON_END')
`

async function verifySilentWindows(appDir) {
  if (process.platform !== 'win32') throw new ToolError('静默隐藏窗口硬验收仅支持 Windows')
  return waitFor('静默隐藏窗口形态', async () => {
    const result = runPowerShell(WINDOW_PROBE_SCRIPT, { CR_VERIFY_APP_DIR: `${appDir}${path.sep}` })
    const items = Array.isArray(result?.items) ? result.items : []
    if (items.length === 0) {
      return { ok: false, detail: `未找到位于租约应用副本内的 command-runner.exe：${appDir}` }
    }

    let visibleAppWindows = 0
    let tauriWindows = 0
    let visibleTauriWindows = 0
    const observedClasses = new Set()
    for (const item of items) {
      const windows = Array.isArray(item.windows) ? item.windows : []
      for (const windowInfo of windows) {
        const className = String(windowInfo.className || '')
        const normalized = className.toLowerCase()
        observedClasses.add(className)
        if (windowInfo.visible && !INFRA_WINDOW_CLASSES.has(normalized)) visibleAppWindows += 1
        if (normalized === TAURI_WINDOW_CLASS) {
          tauriWindows += 1
          if (windowInfo.visible) visibleTauriWindows += 1
        }
      }
      const mainWindowHandle = Number(item.mainWindowHandle || 0)
      if (mainWindowHandle !== 0) {
        const mainWindow = windows.find(windowInfo => Number(windowInfo.hwnd) === mainWindowHandle)
        if (!mainWindow || !INFRA_WINDOW_CLASSES.has(String(mainWindow.className || '').toLowerCase())) {
          return {
            ok: false,
            detail: `MainWindowHandle 未指向基础设施窗口：pid=${item.pid} handle=${mainWindowHandle} class=${mainWindow?.className ?? '未知'}`,
          }
        }
      }
    }
    if (visibleAppWindows !== 0) {
      return { ok: false, detail: `检测到 ${visibleAppWindows} 个可见应用窗口，静默隐藏验收失败` }
    }
    if (tauriWindows < 1) {
      return { ok: false, detail: `未找到 Tauri Window；已见窗口类：${[...observedClasses].join('、') || '无'}` }
    }
    if (visibleTauriWindows !== 0) {
      return { ok: false, detail: `Tauri Window 可见（${visibleTauriWindows} 个）` }
    }
    const summary = { processCount: items.length, visibleAppWindows, tauriWindows, visibleTauriWindows }
    log(`静默窗口验收通过：进程 ${items.length} 个，可见应用窗口 0 个，Tauri Window ${tauriWindows} 个且全部隐藏`)
    return { ok: true, value: summary }
  }, 20_000, 500)
}

function verifyWebView2DataDir(dataDir) {
  if (process.platform !== 'win32') throw new ToolError('WebView2 进程核验仅支持 Windows')
  const result = runPowerShell(WEBVIEW_PROBE_SCRIPT, { CR_VERIFY_DATA_DIR: dataDir })
  const total = Number(result?.total || 0)
  const matched = Number(result?.matched || 0)
  if (total < 1) throw new ToolError('未找到 msedgewebview2.exe 进程')
  if (matched < 1) {
    throw new ToolError(`msedgewebview2.exe 命令行未指向本次租约数据目录：${dataDir}`)
  }
  log(`WebView2 进程核验通过：${matched}/${total} 个进程命令行命中租约数据目录`)
  return { total, matched }
}

async function verifyNoResidualProcesses(tempDir, dataDir) {
  const appPrefix = `${path.join(tempDir, 'app')}${path.sep}`
  return waitFor('进程树零残留', async () => {
    const result = runPowerShell(RESIDUAL_PROBE_SCRIPT, {
      CR_VERIFY_APP_PREFIX: appPrefix,
      CR_VERIFY_DATA_DIR: dataDir,
    })
    const count = Number(result?.count || 0)
    if (count === 0) return { ok: true, value: result }
    return { ok: false, detail: JSON.stringify(result?.items || []) }
  }, 15_000, 500)
}

async function waitForTcpClosed(port) {
  return waitFor(`CDP 端口 ${port} 关闭`, async () => {
    const closed = await isTcpClosed(port)
    return closed ? { ok: true, value: true } : { ok: false, detail: '端口仍可建连' }
  }, 15_000, 500)
}

// ---------------------------------------------------------------------------
// 驱动：优先 playwright-cli，失败回退 chrome-devtools
// ---------------------------------------------------------------------------

function playwright(session, args, options = {}) {
  return runTool(
    `playwright-cli ${args[0]}`,
    resolveNodeCli('playwright-cli'),
    [`-s=${session}`, ...args],
    { cwd: process.cwd(), ...options },
  )
}

function parsePlaywrightEval(stdout) {
  const marker = '### Result'
  const index = stdout.indexOf(marker)
  if (index < 0) throw new ToolError(`playwright-cli eval 输出缺少结果段：${stdout.slice(0, 400)}`)
  const afterMarker = stdout.slice(index + marker.length)
  const nextSection = afterMarker.indexOf('### Ran Playwright code')
  const resultText = (nextSection >= 0 ? afterMarker.slice(0, nextSection) : afterMarker).trim()
  if (!resultText) throw new ToolError('playwright-cli eval 结果为空')
  let value = null
  try {
    value = JSON.parse(resultText)
  } catch {
    // playwright-cli 对普通字符串结果按原文输出，不额外套 JSON 引号。
    return resultText
  }
  if (typeof value === 'string' && /^[[{"]/.test(value.trim())) {
    try {
      return JSON.parse(value)
    } catch {
      return value
    }
  }
  return value
}

function createPlaywrightDriver(session, cdpHttpUrl) {
  playwright(session, ['attach', '--cdp', cdpHttpUrl])
  const href = parsePlaywrightEval(playwright(session, ['eval', '() => location.href']).stdout)
  if (!isAppUrl(href)) throw new ToolError(`playwright 附加到的页面不是应用页面：${String(href)}`)
  return {
    kind: 'playwright',
    evalJson(expression) {
      return parsePlaywrightEval(playwright(session, ['eval', expression]).stdout)
    },
    consoleErrorCount() {
      const { stdout } = playwright(session, ['console', 'error'])
      const match = stdout.match(/Errors:\s*(\d+)/)
      if (!match) throw new ToolError(`无法解析 playwright-cli console 输出：${stdout.slice(0, 400)}`)
      return Number(match[1])
    },
    screenshot(filePath) {
      playwright(session, ['screenshot', '--filename', filePath])
    },
    dispose() {
      try {
        playwright(session, ['detach'])
      } catch (error) {
        log(`playwright detach 失败（忽略）：${errorText(error)}`)
      }
    },
  }
}

function chromeDevtools(args, options = {}) {
  return runTool(`chrome-devtools ${args[0]}`, resolveNodeCli('chrome-devtools'), args, options)
}

function parseChromeDevtoolsEval(stdout) {
  const payload = parseJsonPayload(stdout, 'chrome-devtools evaluate_script')
  const message = String(payload?.message || '')
  const fenced = message.match(/```json\r?\n([\s\S]*?)```/)
  const raw = fenced ? fenced[1].trim() : message.trim()
  if (!raw) throw new ToolError('chrome-devtools evaluate_script 结果为空')
  return JSON.parse(raw)
}

function createChromeDevtoolsDriver(cdpHttpUrl) {
  chromeDevtools(['start', '-u', cdpHttpUrl], { timeoutMs: 60_000 })
  try {
    const list = parseJsonPayload(chromeDevtools(['list_pages', '--output-format', 'json']).stdout, 'chrome-devtools list_pages')
    const pages = Array.isArray(list?.pages) ? list.pages : []
    const page = pages.find(item => isAppUrl(item.url))
    if (!page) throw new ToolError(`chrome-devtools 未发现应用页面：${JSON.stringify(pages)}`)
    log(`chrome-devtools 回退驱动已连接页面 ${page.id}：${page.url}`)
    const pageId = String(page.id)
    return {
      kind: 'chrome-devtools',
      evalJson(expression) {
        return parseChromeDevtoolsEval(chromeDevtools([
          'evaluate_script', expression, '--pageId', pageId, '--output-format', 'json',
        ]).stdout)
      },
      consoleErrorCount() {
        const payload = parseJsonPayload(
          chromeDevtools(['list_console_messages', pageId, '--output-format', 'json']).stdout,
          'chrome-devtools list_console_messages',
        )
        const messages = Array.isArray(payload?.consoleMessages) ? payload.consoleMessages : []
        return messages.filter(item => item.type === 'error').length
      },
      screenshot(filePath) {
        chromeDevtools(['take_screenshot', pageId, '--filePath', filePath])
      },
      dispose() {
        try {
          chromeDevtools(['stop'])
        } catch (error) {
          log(`chrome-devtools stop 失败（忽略）：${errorText(error)}`)
        }
      },
    }
  } catch (error) {
    try {
      chromeDevtools(['stop'])
    } catch {
      // 回退清理失败时保留原始错误。
    }
    throw error
  }
}

function attachDriver(session, cdpHttpUrl) {
  try {
    return createPlaywrightDriver(session, cdpHttpUrl)
  } catch (error) {
    log(`playwright attach 失败，自动回退 chrome-devtools：${errorText(error)}`)
    try {
      playwright(session, ['detach'])
    } catch {
      // 未建立会话时忽略。
    }
    return createChromeDevtoolsDriver(cdpHttpUrl)
  }
}

// ---------------------------------------------------------------------------
// 内层：真机运行时与隔离断言
// ---------------------------------------------------------------------------

const INSTALL_EXCEPTION_HOOKS = "() => { window.__crVerify = { errors: [], rejections: [] }; "
  + "window.addEventListener('error', event => { window.__crVerify.errors.push(String(event.message || event.error || 'error')) }); "
  + "window.addEventListener('unhandledrejection', event => { window.__crVerify.rejections.push(String(event.reason || 'rejection')) }); "
  + 'return true }'

async function waitForAppReady(driver) {
  return waitFor('真机主界面就绪', async () => {
    const state = driver.evalJson(
      "() => ({ panel: Boolean(document.querySelector('.cr-service-panel')), grid: Boolean(document.querySelector('.cr-repo-grid')), "
      + 'text: document.body.innerText.slice(0, 300) })',
    )
    if (state.grid && !state.panel) return { ok: true, value: state }
    return { ok: false, detail: JSON.stringify(state) }
  }, 60_000)
}

async function runInner() {
  const cdpPort = String(process.env.EUCLI_INST_PORT_CDP || '').trim()
  const dataDir = String(process.env.EUCLI_INST_DATA_DIR || '').trim()
  const tempDir = String(process.env.EUCLI_INST_TEMP_DIR || '').trim()
  const evidenceDir = String(process.env.EUCLI_INST_EVIDENCE_DIR || '').trim()
  const leaseId = String(process.env.EUCLI_INST_LEASE_ID || '').trim()
  const instance = String(process.env.EUCLI_INST_INSTANCE || '').trim()
  for (const [name, value] of Object.entries({
    EUCLI_INST_PORT_CDP: cdpPort,
    EUCLI_INST_DATA_DIR: dataDir,
    EUCLI_INST_TEMP_DIR: tempDir,
    EUCLI_INST_EVIDENCE_DIR: evidenceDir,
    EUCLI_INST_LEASE_ID: leaseId,
    EUCLI_INST_INSTANCE: instance,
  })) {
    if (!value) throw new ToolError(`内层缺少必需环境变量 ${name}`)
  }
  const port = Number(cdpPort)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new ToolError(`EUCLI_INST_PORT_CDP 不是合法端口：${cdpPort}`)
  }
  if (process.platform !== 'win32') throw new ToolError('完整静默实机档验收仅支持 Windows')
  fs.mkdirSync(evidenceDir, { recursive: true })
  process.chdir(evidenceDir)

  const appDir = path.join(tempDir, 'app')
  if (!isDirectory(appDir)) throw new ToolError(`租约应用副本不存在：${appDir}`)
  const cdpHttpUrl = `http://127.0.0.1:${port}`
  const session = `desktop-${leaseId.replace(/[^A-Za-z0-9_-]/g, '-')}`
  log(`内层启动：lease=${leaseId} instance=${instance} cdpPort=${port}`)
  log(`证据目录：${evidenceDir}`)

  const versionInfo = await waitFor('WebView2 CDP 版本端点', async () => {
    try {
      const payload = await fetchJson(`${cdpHttpUrl}/json/version`, 'CDP /json/version')
      return payload && typeof payload === 'object' ? { ok: true, value: payload } : { ok: false, detail: '响应不是对象' }
    } catch (error) {
      return { ok: false, detail: errorText(error) }
    }
  }, 30_000)
  log(`CDP 版本端点就绪：${String(versionInfo.Browser || versionInfo.browser || 'unknown')}`)

  const targets = await waitFor('WebView2 应用页面目标', async () => {
    try {
      const payload = await fetchJson(`${cdpHttpUrl}/json/list`, 'CDP /json/list')
      const list = Array.isArray(payload) ? payload : []
      const page = list.find(target => target?.type === 'page' && isAppUrl(target.url))
      if (page) return { ok: true, value: page }
      return { ok: false, detail: JSON.stringify(list.map(target => ({ type: target?.type, url: target?.url }))) }
    } catch (error) {
      return { ok: false, detail: errorText(error) }
    }
  }, 30_000)
  log(`应用页面目标：${targets.url}`)

  const windowCheck = await verifySilentWindows(appDir)

  let driver = null
  try {
    driver = attachDriver(session, cdpHttpUrl)
    log(`CDP 驱动已就绪：${driver.kind}`)
    driver.evalJson(INSTALL_EXCEPTION_HOOKS)

    const tauriInternals = driver.evalJson('() => typeof window.__TAURI_INTERNALS__')
    if (tauriInternals !== 'object') {
      throw new ToolError(`window.__TAURI_INTERNALS__ 类型不是 object：${String(tauriInternals)}`)
    }
    log('Tauri 运行时注入校验通过')

    await waitForAppReady(driver)
    log('真机主界面就绪（仓库总览已渲染，无服务面板报错态）')

    const webviewCheck = verifyWebView2DataDir(dataDir)

    const consoleErrors = driver.consoleErrorCount()
    const exceptions = driver.evalJson('() => ({ errors: window.__crVerify.errors, rejections: window.__crVerify.rejections })')
    if (consoleErrors > 0) throw new ToolError(`console error 数量不为 0：${consoleErrors}`)
    if (exceptions.errors.length > 0 || exceptions.rejections.length > 0) {
      throw new ToolError(
        `页面存在未捕获异常：errors=${JSON.stringify(exceptions.errors)} rejections=${JSON.stringify(exceptions.rejections)}`,
      )
    }

    driver.screenshot(path.join(evidenceDir, SCREENSHOT_FILE))
    const screenshotPath = path.join(evidenceDir, SCREENSHOT_FILE)
    const screenshotStats = requireFile(screenshotPath, '真机截图')
    if (screenshotStats.size <= 1024) {
      throw new ToolError(`真机截图过小（${screenshotStats.size} 字节）：${screenshotPath}`)
    }

    const report = {
      ok: true,
      leaseId,
      instance,
      cdpPort: port,
      dataDir,
      tempDir,
      appDir,
      driver: driver.kind,
      targetUrl: targets.url,
      consoleErrors,
      pageErrors: exceptions.errors.length,
      pageRejections: exceptions.rejections.length,
      windowCheck,
      webviewCheck,
      screenshot: SCREENSHOT_FILE,
      screenshotBytes: screenshotStats.size,
      checkedAt: new Date().toISOString(),
    }
    fs.writeFileSync(path.join(evidenceDir, REPORT_FILE), `${JSON.stringify(report, null, 2)}\n`)
    log(`inner PASS：完整静默实机档验收通过（driver=${driver.kind}）`)
  } finally {
    driver?.dispose()
  }
}

// ---------------------------------------------------------------------------
// 外层：托管运行与硬核验
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const options = { inner: false, appDir: '', buildIfMissing: false }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--inner') {
      options.inner = true
      continue
    }
    if (arg === '--build-if-missing') {
      options.buildIfMissing = true
      continue
    }
    if (arg === '--app-dir') {
      const value = argv[index + 1]
      if (value === undefined || value.startsWith('--')) {
        throw new ToolError(`参数 --app-dir 缺少取值\n${USAGE}`)
      }
      options.appDir = value
      index += 1
      continue
    }
    throw new ToolError(`未知参数：${arg}\n${USAGE}`)
  }
  return options
}

function parseEvidenceDir(output) {
  const match = output.match(/^\s*evidence:\s*(.+?)\s*$/m)
  if (!match) throw new ToolError('eucli-inst 输出中缺少 evidence 目录')
  return match[1]
}

function parseLeaseId(output) {
  const match = output.match(/run finished:\s*lease\s+(\S+)/)
  if (!match) throw new ToolError('eucli-inst 输出中缺少本次租约标识')
  return match[1]
}

async function resolveAppDir(options) {
  if (options.appDir) {
    const explicit = path.resolve(options.appDir)
    if (!isDirectory(explicit)) throw new ToolError(`指定的应用包目录不存在：${explicit}`)
    requireFile(path.join(explicit, 'command-runner.exe'), '应用包内的 command-runner.exe')
    return explicit
  }
  for (const candidate of APP_DIR_CANDIDATES) {
    const absolute = path.join(REPO_ROOT, candidate)
    if (isDirectory(absolute) && fs.existsSync(path.join(absolute, 'command-runner.exe'))) return absolute
  }
  if (!options.buildIfMissing) {
    throw new ToolError(
      `未找到应用包（已探测 ${APP_DIR_CANDIDATES.join('、')}）；` +
      '请先构建或传入 --app-dir / --build-if-missing。',
    )
  }
  log('未找到应用包，执行 pnpm run build:app:dev')
  const spec = resolveNodeCli('pnpm')
  const result = await runStreaming('pnpm build:app:dev', spec.command, [...spec.prefixArgs, 'run', 'build:app:dev'])
  if (result.status !== 0) throw new ToolError(`pnpm run build:app:dev 失败（退出码 ${result.status ?? 'null'}）`)
  for (const candidate of APP_DIR_CANDIDATES) {
    const absolute = path.join(REPO_ROOT, candidate)
    if (isDirectory(absolute) && fs.existsSync(path.join(absolute, 'command-runner.exe'))) return absolute
  }
  throw new ToolError(`构建完成后仍未找到应用包（已探测 ${APP_DIR_CANDIDATES.join('、')}）`)
}

async function verifyLeaseReclaimed(leaseId) {
  const result = runTool('eucli-inst ls', { command: 'eucli-inst', prefixArgs: [] }, ['ls', '--json'], { timeoutMs: 30_000 })
  const payload = parseJsonPayload(result.stdout, 'eucli-inst ls --json')
  if (payload?.ok !== true) throw new ToolError('eucli-inst ls --json 未返回 ok=true')
  const leases = Array.isArray(payload.data) ? payload.data : []
  if (JSON.stringify(leases).includes(leaseId)) {
    throw new ToolError(`本次租约未被回收：${leaseId}`)
  }
  log(`租约已彻底回收：${leaseId}（当前活跃租约 ${leases.length} 个）`)
}

function verifyEvidence(evidenceDir, leaseId) {
  const reportPath = path.join(evidenceDir, REPORT_FILE)
  const screenshotPath = path.join(evidenceDir, SCREENSHOT_FILE)
  requireFile(reportPath, '桌面验收报告')
  const screenshotStats = requireFile(screenshotPath, '真机截图')
  if (screenshotStats.size <= 1024) {
    throw new ToolError(`真机截图过小（${screenshotStats.size} 字节）：${screenshotPath}`)
  }
  let report = null
  try {
    report = JSON.parse(fs.readFileSync(reportPath, 'utf8'))
  } catch {
    throw new ToolError(`桌面验收报告不是合法 JSON：${reportPath}`)
  }
  if (report?.ok !== true) throw new ToolError('桌面验收报告未标记 ok=true')
  if (report.leaseId !== leaseId) {
    throw new ToolError(`桌面验收报告的租约与本次运行不一致：${String(report.leaseId)} != ${leaseId}`)
  }
  const cdpPort = Number(report.cdpPort)
  if (!Number.isInteger(cdpPort) || cdpPort < 1 || cdpPort > 65535) {
    throw new ToolError(`桌面验收报告的 CDP 端口不合法：${String(report.cdpPort)}`)
  }
  if (!report.tempDir || !report.dataDir) throw new ToolError('桌面验收报告缺少租约目录信息')
  log(`证据核验通过：${reportPath}（截图 ${screenshotStats.size} 字节）`)
  return { report, screenshotStats }
}

async function runOuter(options) {
  const appDir = await resolveAppDir(options)
  log(`应用包目录：${appDir}`)

  const result = await runStreaming(
    'eucli-inst run',
    'eucli-inst',
    ['run', '--manifest', MANIFEST_PATH, '--var', `app_dir=${appDir}`, '--', 'node', SCRIPT_PATH, '--inner'],
  )
  if (result.status !== 0) throw new ToolError(`eucli-inst run 失败（退出码 ${result.status ?? 'null'}）`)
  if (!result.output.includes('protect: clean')) throw new ToolError('eucli-inst run 输出未包含 protect: clean')
  if (!result.output.includes(INNER_PASS_MARKER)) throw new ToolError('eucli-inst run 输出未包含内层报告标记')

  const evidenceDir = parseEvidenceDir(result.output)
  const leaseId = parseLeaseId(result.output)
  log(`本次租约：${leaseId}`)
  log(`证据目录：${evidenceDir}`)

  await verifyLeaseReclaimed(leaseId)
  const { report } = verifyEvidence(evidenceDir, leaseId)

  const residual = await verifyNoResidualProcesses(report.tempDir, report.dataDir)
  log(`进程树零残留：命中 0 个进程（扫描前缀 ${path.join(report.tempDir, 'app')}${path.sep}）`)

  await waitForTcpClosed(Number(report.cdpPort))
  log(`CDP 端口已关闭：127.0.0.1:${report.cdpPort}`)
  log(`残留进程扫描样本：${JSON.stringify(residual.items || [])}`)
  log('PASS：完整静默实机档桌面验收通过')
}

// ---------------------------------------------------------------------------
// 入口
// ---------------------------------------------------------------------------

try {
  const options = parseArgs(process.argv.slice(2))
  if (options.inner) {
    await runInner()
  } else {
    if (process.platform !== 'win32') throw new ToolError('完整静默实机档验收仅支持 Windows')
    await runOuter(options)
  }
} catch (error) {
  process.stderr.write(`[verify-desktop-silent] 错误：${errorText(error)}\n`)
  process.exitCode = 1
}
