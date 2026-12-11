#!/usr/bin/env node
// verify-ui-light：轻量快检档界面自动化验收原子。
//
// 外层模式：编译或接收最新后台可执行文件，交给 eucli-inst 托管拉起
//   launch/eucli-inst.toml，再以 --inner 运行本脚本；结束后核验
//   protect: clean、租约清零与证据文件。
// 内层模式（--inner）：在工作租约的证据目录内用无头 playwright-cli 驱动真实页面，
//   完成开发桥接端点校验、注册仓库与创建命令的真实交互回环、reload 持久化回环、
//   控制台与未捕获异常断言，并保存截图与报告。
//
// 所有等待均为带超时的条件轮询，不使用盲目 sleep；所有临时产物落在租约目录或
// 系统临时目录，绝不污染源码工作区。

import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

const SCRIPT_PATH = fileURLToPath(import.meta.url)
const SCRIPT_DIR = path.dirname(SCRIPT_PATH)
// 从 .dev-tools/general-verification-tools/verify-ui-light/ 上溯 3 级即仓库根。
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..', '..', '..')
const MANIFEST_PATH = 'launch/eucli-inst.toml'
const REPORT_FILE = 'verify-ui-light.report.json'
const SCREENSHOT_FILE = 'ui-light-verified.png'
const REPO_NAME = '烟测仓库-01'
const COMMAND_NAME = '只读示例命令'
const COMMAND_SCRIPT = 'echo ok'
const VIEWPORT = { width: 1280, height: 800 }

const USAGE = [
  '用法：node .dev-tools/general-verification-tools/verify-ui-light/run.mjs [--backend-exe <path>]',
  '  --backend-exe <path>  复用已编译的 command-runner-backend.exe；缺省时现场 go build 到系统临时目录',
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
  process.stdout.write(`[verify-ui-light] ${message}\n`)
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

// resolveNodeCli 在 Windows 上解析 npm 生成的 .cmd shim 指向的 JS 入口，
// 用 node 直接执行以完整保留 Unicode 参数；其他平台直接按 PATH 调用。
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
  const { cwd = REPO_ROOT, timeoutMs = 0 } = options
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
    let settled = false
    const timer = timeoutMs > 0
      ? setTimeout(() => {
        if (settled) return
        settled = true
        child.kill()
        reject(new ToolError(`「${label}」超时（${timeoutMs}ms）`))
      }, timeoutMs)
      : null

    child.stdout.on('data', chunk => {
      stdout += chunk.toString()
      process.stdout.write(chunk)
    })
    child.stderr.on('data', chunk => {
      stderr += chunk.toString()
      process.stderr.write(chunk)
    })
    child.on('error', error => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      reject(new ToolError(`「${label}」无法执行：${errorText(error)}`))
    })
    child.on('close', code => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      resolve({ status: code, stdout, stderr, output: `${stdout}${stderr}` })
    })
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

function samePath(left, right) {
  const a = path.resolve(left)
  const b = path.resolve(right)
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}

// ---------------------------------------------------------------------------
// playwright-cli 驱动
// ---------------------------------------------------------------------------

function playwright(session, args, options = {}) {
  return runTool(
    `playwright-cli ${args[0]}`,
    resolveNodeCli('playwright-cli'),
    [`-s=${session}`, ...args],
    { cwd: process.cwd(), ...options },
  )
}

function parseEvalResult(stdout) {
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

function evalJson(session, expression, options = {}) {
  const { stdout } = playwright(session, ['eval', expression], options)
  return parseEvalResult(stdout)
}

function consoleErrorCount(session) {
  const { stdout } = playwright(session, ['console', 'error'])
  const match = stdout.match(/Errors:\s*(\d+)/)
  if (!match) throw new ToolError(`无法解析 playwright-cli console 输出：${stdout.slice(0, 400)}`)
  return Number(match[1])
}

function snapshotItems(session) {
  const { stdout } = playwright(session, ['snapshot'])
  const fenced = stdout.match(/```yaml\r?\n([\s\S]*?)```/)
  const text = fenced ? fenced[1] : stdout
  const items = []
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/^\s*-\s+(\w+)\s+"((?:[^"\\]|\\.)*)"[^\n]*?\[ref=(e\d+)\]/)
    if (match) items.push({ role: match[1], name: match[2].replace(/\\"/g, '"'), ref: match[3] })
  }
  return items
}

function findRef(items, role, name) {
  const hit = items.find(item => item.role === role && item.name === name)
  if (!hit) {
    const visible = items.map(item => `${item.role}:${item.name}`).join('、')
    throw new ToolError(`页面中找不到 ${role}「${name}」；当前可交互项：${visible || '无'}`)
  }
  return hit.ref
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

// ---------------------------------------------------------------------------
// 内层：真实页面交互
// ---------------------------------------------------------------------------

const INSTALL_EXCEPTION_HOOKS = "() => { window.__crVerify = { errors: [], rejections: [] }; "
  + "window.addEventListener('error', event => { window.__crVerify.errors.push(String(event.message || event.error || 'error')) }); "
  + "window.addEventListener('unhandledrejection', event => { window.__crVerify.rejections.push(String(event.reason || 'rejection')) }); "
  + 'return true }'

async function waitForAppReady(session) {
  return waitFor('主界面就绪', async () => {
    const state = evalJson(
      session,
      "() => ({ panel: Boolean(document.querySelector('.cr-service-panel')), grid: Boolean(document.querySelector('.cr-repo-grid')), "
      + 'text: document.body.innerText.slice(0, 300) })',
    )
    if (state.grid && !state.panel) return { ok: true, value: state }
    return { ok: false, detail: JSON.stringify(state) }
  }, 60_000)
}

async function registerRepo(session, tempDir) {
  const addRef = findRef(snapshotItems(session), 'button', '注册仓库')
  playwright(session, ['click', addRef])
  await waitFor('注册仓库弹窗', async () => {
    const state = evalJson(session, "() => ({ inputs: document.querySelectorAll('[role=dialog] input').length })")
    return state.inputs >= 2 ? { ok: true, value: state } : { ok: false, detail: JSON.stringify(state) }
  }, 15_000)

  const items = snapshotItems(session)
  playwright(session, ['fill', findRef(items, 'textbox', '仓库名称'), REPO_NAME])
  playwright(session, ['fill', findRef(items, 'textbox', '仓库目录'), tempDir])
  playwright(session, ['click', '[role=dialog] button[type=submit]'])

  await waitFor('仓库写入列表', async () => {
    const state = evalJson(
      session,
      "() => ({ names: Array.from(document.querySelectorAll('.cr-repo-grid h2')).map(node => node.textContent || '') })",
    )
    return state.names.includes(REPO_NAME)
      ? { ok: true, value: state }
      : { ok: false, detail: JSON.stringify(state) }
  }, 30_000)
}

async function createCommand(session) {
  playwright(session, ['click', `text=${REPO_NAME}`])
  await waitFor('进入仓库页', async () => {
    const state = evalJson(session, "() => ({ repoPage: Boolean(document.querySelector('.cr-repo-page')) })")
    return state.repoPage ? { ok: true, value: state } : { ok: false, detail: JSON.stringify(state) }
  }, 15_000)

  playwright(session, ['click', 'text=新建命令'])
  await waitFor('新建命令弹窗', async () => {
    const state = evalJson(session, "() => ({ inputs: document.querySelectorAll('[role=dialog] input').length })")
    return state.inputs >= 2 ? { ok: true, value: state } : { ok: false, detail: JSON.stringify(state) }
  }, 15_000)

  const items = snapshotItems(session)
  playwright(session, ['fill', findRef(items, 'textbox', '命令名称'), COMMAND_NAME])
  playwright(session, ['fill', findRef(items, 'textbox', '命令脚本'), COMMAND_SCRIPT])
  playwright(session, ['click', '[role=dialog] button[type=submit]'])

  await waitFor('命令写入列表', async () => {
    const state = evalJson(session, "() => ({ text: document.body.innerText })")
    return state.text.includes(COMMAND_NAME) ? { ok: true, value: { text: true } } : { ok: false, detail: '命令名称未出现在页面' }
  }, 30_000)
}

async function runInner() {
  const evidenceDir = String(process.env.EUCLI_INST_EVIDENCE_DIR || '').trim()
  const dataDir = String(process.env.EUCLI_INST_DATA_DIR || '').trim()
  const tempDir = String(process.env.EUCLI_INST_TEMP_DIR || '').trim()
  const webPort = String(process.env.EUCLI_INST_PORT_WEB || '').trim()
  const leaseId = String(process.env.EUCLI_INST_LEASE_ID || '').trim()
  for (const [name, value] of Object.entries({
    EUCLI_INST_EVIDENCE_DIR: evidenceDir,
    EUCLI_INST_DATA_DIR: dataDir,
    EUCLI_INST_TEMP_DIR: tempDir,
    EUCLI_INST_PORT_WEB: webPort,
    EUCLI_INST_LEASE_ID: leaseId,
  })) {
    if (!value) throw new ToolError(`内层缺少必需环境变量 ${name}`)
  }
  if (!Number.isInteger(Number(webPort)) || Number(webPort) < 1 || Number(webPort) > 65535) {
    throw new ToolError(`EUCLI_INST_PORT_WEB 不是合法端口：${webPort}`)
  }
  if (!fs.existsSync(tempDir)) throw new ToolError(`租约临时目录不存在：${tempDir}`)
  fs.mkdirSync(evidenceDir, { recursive: true })
  process.chdir(evidenceDir)

  const session = `ui-light-${leaseId.replace(/[^A-Za-z0-9_-]/g, '-')}`
  log(`内层启动：lease=${leaseId} webPort=${webPort}`)
  log(`证据目录：${evidenceDir}`)

  let opened = false
  try {
    const endpointUrl = `http://127.0.0.1:${webPort}/__command_runner_dev_endpoint`
    const response = await fetch(endpointUrl, { cache: 'no-store' })
    const endpointText = await response.text()
    if (response.status !== 200) throw new ToolError(`开发桥接端点返回 HTTP ${response.status}`)
    const cacheControl = String(response.headers.get('cache-control') || '')
    if (!cacheControl.toLowerCase().includes('no-store')) {
      throw new ToolError(`开发桥接端点缺少 Cache-Control: no-store（实际：${cacheControl || '空'}）`)
    }
    let endpoint = null
    try {
      endpoint = JSON.parse(endpointText)
    } catch {
      throw new ToolError(`开发桥接端点返回非法 JSON：${endpointText.slice(0, 200)}`)
    }
    if (typeof endpoint?.url !== 'string' || !endpoint.url.startsWith('ws://127.0.0.1:')) {
      throw new ToolError(`开发桥接端点 url 不合法：${String(endpoint?.url)}`)
    }
    if (typeof endpoint?.token !== 'string' || !endpoint.token) {
      throw new ToolError('开发桥接端点 token 缺失')
    }
    if (typeof endpoint?.dataDir !== 'string' || !samePath(endpoint.dataDir, dataDir)) {
      throw new ToolError(`开发桥接端点 dataDir 与租约数据目录不一致：${String(endpoint?.dataDir)} != ${dataDir}`)
    }
    log('开发桥接端点校验通过')

    playwright(session, ['open'])
    opened = true
    // 浏览器默认会请求 favicon.ico，这是与页面逻辑无关的固定噪声；
    // 在首次导航前用最小 SVG 应答，保证 console error 断言只反映真实页面错误。
    playwright(session, [
      'route', '**/favicon.ico',
      '--status', '200',
      '--content-type', 'image/svg+xml',
      '--body', '<svg xmlns="http://www.w3.org/2000/svg"/>',
    ])
    playwright(session, ['resize', String(VIEWPORT.width), String(VIEWPORT.height)])
    playwright(session, ['goto', `http://127.0.0.1:${webPort}/`])
    playwright(session, ['eval', INSTALL_EXCEPTION_HOOKS])
    await waitForAppReady(session)
    log('主界面就绪')

    await registerRepo(session, tempDir)
    log(`仓库已注册并渲染：${REPO_NAME}`)

    await createCommand(session)
    log(`命令已创建并渲染：${COMMAND_NAME}`)

    const consoleErrorsBeforeReload = consoleErrorCount(session)
    if (consoleErrorsBeforeReload > 0) {
      throw new ToolError(`reload 前出现 console error：${consoleErrorsBeforeReload} 条`)
    }

    playwright(session, ['reload'])
    await waitFor('刷新后页面可执行', async () => {
      try {
        const state = evalJson(session, "() => ({ ready: document.readyState })")
        return { ok: true, value: state }
      } catch (error) {
        return { ok: false, detail: errorText(error) }
      }
    }, 30_000)
    playwright(session, ['eval', INSTALL_EXCEPTION_HOOKS])
    await waitForAppReady(session)
    log('刷新后主界面重新就绪')

    const persisted = await waitFor('刷新后仓库持久化', async () => {
      const state = evalJson(
        session,
        "() => ({ names: Array.from(document.querySelectorAll('.cr-repo-grid h2')).map(node => node.textContent || '') })",
      )
      return state.names.includes(REPO_NAME)
        ? { ok: true, value: state }
        : { ok: false, detail: JSON.stringify(state) }
    }, 30_000)

    playwright(session, ['click', `text=${REPO_NAME}`])
    const commandPersisted = await waitFor('刷新后命令持久化', async () => {
      const state = evalJson(session, "() => ({ text: document.body.innerText })")
      return state.text.includes(COMMAND_NAME) ? { ok: true, value: { text: true } } : { ok: false, detail: '命令名称未出现在页面' }
    }, 30_000)

    const consoleErrorsAfterReload = consoleErrorCount(session)
    if (consoleErrorsAfterReload > 0) {
      throw new ToolError(`reload 后出现 console error：${consoleErrorsAfterReload} 条`)
    }
    const pageExceptions = evalJson(session, '() => ({ errors: window.__crVerify.errors, rejections: window.__crVerify.rejections })')
    if (pageExceptions.errors.length > 0 || pageExceptions.rejections.length > 0) {
      throw new ToolError(`页面存在未捕获异常：errors=${JSON.stringify(pageExceptions.errors)} rejections=${JSON.stringify(pageExceptions.rejections)}`)
    }

    playwright(session, ['screenshot', '--filename', SCREENSHOT_FILE])
    const screenshotPath = path.join(evidenceDir, SCREENSHOT_FILE)
    const screenshotStats = requireFile(screenshotPath, '界面截图')
    if (screenshotStats.size <= 1024) {
      throw new ToolError(`界面截图过小（${screenshotStats.size} 字节）：${screenshotPath}`)
    }

    const report = {
      ok: true,
      leaseId,
      webPort: Number(webPort),
      dataDir,
      tempDir,
      repoName: REPO_NAME,
      commandName: COMMAND_NAME,
      repoPersistedAfterReload: persisted.names.includes(REPO_NAME),
      commandPersistedAfterReload: commandPersisted.text,
      consoleErrorsBeforeReload,
      consoleErrorsAfterReload,
      pageErrors: pageExceptions.errors.length,
      pageRejections: pageExceptions.rejections.length,
      screenshot: SCREENSHOT_FILE,
      screenshotBytes: screenshotStats.size,
      checkedAt: new Date().toISOString(),
    }
    fs.writeFileSync(path.join(evidenceDir, REPORT_FILE), `${JSON.stringify(report, null, 2)}\n`)
    log('PASS：轻量快检档界面自动化验收通过')
  } finally {
    if (opened) {
      try {
        playwright(session, ['close'])
      } catch (error) {
        log(`回收无头浏览器失败（忽略）：${errorText(error)}`)
      }
    }
  }
}

// ---------------------------------------------------------------------------
// 外层：托管运行与硬核验
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const options = { inner: false, backendExe: '' }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--inner') {
      options.inner = true
      continue
    }
    if (arg === '--backend-exe') {
      const value = argv[index + 1]
      if (value === undefined || value.startsWith('--')) {
        throw new ToolError(`参数 --backend-exe 缺少取值\n${USAGE}`)
      }
      options.backendExe = value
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

async function verifyLeaseReclaimed(leaseId) {
  const result = runTool('eucli-inst ls', { command: 'eucli-inst', prefixArgs: [] }, ['ls', '--json'], { timeoutMs: 30_000 })
  let payload = null
  try {
    payload = JSON.parse(result.stdout)
  } catch {
    throw new ToolError(`eucli-inst ls --json 返回非法 JSON：${result.stdout.slice(0, 300)}`)
  }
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
  requireFile(reportPath, '界面验收报告')
  const screenshotStats = requireFile(screenshotPath, '界面截图')
  if (screenshotStats.size <= 1024) {
    throw new ToolError(`界面截图过小（${screenshotStats.size} 字节）：${screenshotPath}`)
  }
  let report = null
  try {
    report = JSON.parse(fs.readFileSync(reportPath, 'utf8'))
  } catch {
    throw new ToolError(`界面验收报告不是合法 JSON：${reportPath}`)
  }
  if (report?.ok !== true) throw new ToolError('界面验收报告未标记 ok=true')
  if (report.leaseId !== leaseId) {
    throw new ToolError(`界面验收报告的租约与本次运行不一致：${String(report.leaseId)} != ${leaseId}`)
  }
  log(`证据核验通过：${reportPath}（截图 ${screenshotStats.size} 字节）`)
}

async function runOuter(options) {
  let backendExe = options.backendExe ? path.resolve(options.backendExe) : ''
  let tempBuildDir = ''
  try {
    if (backendExe) {
      requireFile(backendExe, '指定的后台可执行文件')
      log(`复用后台可执行文件：${backendExe}`)
    } else {
      tempBuildDir = fs.mkdtempSync(path.join(os.tmpdir(), 'command-runner-ui-light-'))
      backendExe = path.join(tempBuildDir, 'command-runner-backend.exe')
      log(`现场编译后台到系统临时目录：${backendExe}`)
      runTool(
        'go build backend',
        { command: 'go', prefixArgs: [] },
        ['-C', 'backend-go', 'build', '-trimpath', '-ldflags', '-s -w', '-o', backendExe, '.'],
        { timeoutMs: 300_000 },
      )
    }

    const result = await runStreaming(
      'eucli-inst run',
      'eucli-inst',
      ['run', '--manifest', MANIFEST_PATH, '--var', `backend_exe=${backendExe}`, '--', 'node', SCRIPT_PATH, '--inner'],
    )
    if (result.status !== 0) {
      throw new ToolError(`eucli-inst run 失败（退出码 ${result.status ?? 'null'}）`)
    }
    if (!result.output.includes('protect: clean')) {
      throw new ToolError('eucli-inst run 输出未包含 protect: clean')
    }
    const evidenceDir = parseEvidenceDir(result.output)
    const leaseId = parseLeaseId(result.output)
    log(`本次租约：${leaseId}`)
    log(`证据目录：${evidenceDir}`)

    await verifyLeaseReclaimed(leaseId)
    verifyEvidence(evidenceDir, leaseId)
    log('PASS：轻量快检档托管验收通过')
  } finally {
    if (tempBuildDir) {
      fs.rmSync(tempBuildDir, { recursive: true, force: true })
      log(`已清理临时后台编译目录：${tempBuildDir}`)
    }
  }
}

// ---------------------------------------------------------------------------
// 入口
// ---------------------------------------------------------------------------

try {
  const options = parseArgs(process.argv.slice(2))
  if (options.inner) {
    await runInner()
  } else {
    await runOuter(options)
  }
} catch (error) {
  process.stderr.write(`[verify-ui-light] 错误：${errorText(error)}\n`)
  process.exitCode = 1
}
