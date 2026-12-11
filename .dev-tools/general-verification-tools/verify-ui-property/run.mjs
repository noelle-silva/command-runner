#!/usr/bin/env node
// verify-ui-property：界面级随机属性探索原子。
//
// 外层模式：编译或接收最新后台可执行文件，交给 eucli-inst 托管拉起
//   launch/eucli-inst.toml，再以 --inner 运行本脚本；结束后核验
//   protect: clean、租约清零与随机探索证据。
// 内层模式（--inner）：以 EUCLI_INST_EVIDENCE_DIR 为工作目录，用无头
//   playwright-cli 驱动真实页面，按确定性 Mulberry32 伪随机序列连续执行
//   多步加权界面交互，逐步校验硬不变量；失败时留存故障截图、动作轨迹与
//   最小复现命令。
//
// 所有等待均为带超时的条件轮询，不使用盲目 sleep；全程不依赖时钟或
// Math.random() 选择动作；所有临时产物落在租约目录或系统临时目录。

import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

const SCRIPT_PATH = fileURLToPath(import.meta.url)
const SCRIPT_DIR = path.dirname(SCRIPT_PATH)
// 从 .dev-tools/general-verification-tools/verify-ui-property/ 上溯 3 级即仓库根。
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..', '..', '..')
const MANIFEST_PATH = 'launch/eucli-inst.toml'
const REPORT_FILE = 'verify-ui-property.report.json'
const FINAL_SCREENSHOT_FILE = 'ui-property-final.png'
const FAILURE_SCREENSHOT_FILE = 'ui-property-failure.png'
const DEFAULT_SEED = 20261210
const DEFAULT_STEPS = 24
const MIN_STEPS = 1
const MAX_STEPS = 500
const INITIAL_VIEWPORT = { width: 1280, height: 800 }
const VIEWPORT_PRESETS = [
  { width: 1280, height: 800 },
  { width: 1100, height: 720 },
  { width: 960, height: 640 },
  { width: 1440, height: 900 },
]
const NAVIGATION_KEYS = ['Escape', 'Tab', 'ArrowLeft', 'ArrowRight']
const REPO_NAME = '属性探索仓库-01'

const USAGE = [
  '用法：node .dev-tools/general-verification-tools/verify-ui-property/run.mjs [--seed <safeInt>] [--steps <1..500>] [--backend-exe <path>]',
  '  --seed <safeInt>      伪随机种子（默认 20261210），同一种子产生同一动作序列',
  `  --steps <1..${MAX_STEPS}>      随机交互步数（默认 ${DEFAULT_STEPS}）`,
  '  --backend-exe <path>  复用已编译的 command-runner-backend.exe；缺省时现场 go build 到系统临时目录',
  '  -h, --help            显示本帮助',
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
  process.stdout.write(`[verify-ui-property] ${message}\n`)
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
// 确定性伪随机源与加权动作选择
// ---------------------------------------------------------------------------

// mulberry32 是纯整数运算的 32 位伪随机生成器：同一种子必然产生同一序列，
// 与时钟、进程状态和宿主环境无关。
function mulberry32(seed) {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let value = state
    value = Math.imul(value ^ (value >>> 15), value | 1)
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61)
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296
  }
}

function pickWeighted(rng, actions) {
  const total = actions.reduce((sum, action) => sum + action.weight, 0)
  let ticket = rng() * total
  for (const action of actions) {
    ticket -= action.weight
    if (ticket < 0) return action
  }
  return actions[actions.length - 1]
}

// ---------------------------------------------------------------------------
// 内层：真实页面随机探索
// ---------------------------------------------------------------------------

const INSTALL_EXCEPTION_HOOKS = "() => { window.__crVerify = { errors: [], rejections: [] }; "
  + "window.addEventListener('error', event => { window.__crVerify.errors.push(String(event.message || event.error || 'error')) }); "
  + "window.addEventListener('unhandledrejection', event => { window.__crVerify.rejections.push(String(event.reason || 'rejection')) }); "
  + 'return true }'

const READY_STATE_EXPRESSION = "() => ({"
  + ' readyState: document.readyState,'
  + " topbar: Boolean(document.querySelector('header.cr-topbar')),"
  + " main: Boolean(document.querySelector('.cr-repo-grid, .cr-repo-page')),"
  + " servicePanel: Boolean(document.querySelector('.cr-service-panel'))"
  + ' })'

const INVARIANT_STATE_EXPRESSION = "() => ({"
  + ' readyState: document.readyState,'
  + " topbar: Boolean(document.querySelector('header.cr-topbar')),"
  + " main: Boolean(document.querySelector('.cr-repo-grid, .cr-repo-page')),"
  + " servicePanel: Boolean(document.querySelector('.cr-service-panel')),"
  + " dialogCount: document.querySelectorAll('[role=dialog]').length,"
  + " menuItemCount: document.querySelectorAll('[role=menuitem]').length,"
  + ' probe: window.__crVerify'
  + '   ? { errors: window.__crVerify.errors.slice(), rejections: window.__crVerify.rejections.slice() }'
  + '   : null'
  + ' })'

const DIALOG_STATE_EXPRESSION = "() => ({"
  + " dialogs: document.querySelectorAll('[role=dialog]').length,"
  + " title: (document.querySelector('#cr-dialog-title h2')?.textContent || '').trim()"
  + ' })'

async function waitForMainReady(session, timeoutMs = 60_000) {
  return waitFor('主界面就绪', async () => {
    const state = evalJson(session, READY_STATE_EXPRESSION)
    const ready = state.readyState === 'complete' && state.topbar && state.main && !state.servicePanel
    return ready ? { ok: true, value: state } : { ok: false, detail: JSON.stringify(state) }
  }, timeoutMs)
}

async function waitForNoDialog(session, timeoutMs = 15_000) {
  return waitFor('弹窗关闭', async () => {
    const state = evalJson(session, DIALOG_STATE_EXPRESSION)
    return state.dialogs === 0
      ? { ok: true, value: state }
      : { ok: false, detail: `仍有 ${state.dialogs} 个弹窗（标题：${state.title || '未知'}）` }
  }, timeoutMs)
}

async function collectInvariants(session) {
  const state = evalJson(session, INVARIANT_STATE_EXPRESSION)
  const consoleErrors = consoleErrorCount(session)
  const probe = state.probe
  return {
    consoleErrors,
    probeInstalled: Boolean(probe),
    pageErrors: probe ? probe.errors.length : -1,
    pageRejections: probe ? probe.rejections.length : -1,
    pageErrorDetails: probe ? probe.errors.slice(0, 5) : [],
    pageRejectionDetails: probe ? probe.rejections.slice(0, 5) : [],
    readyState: state.readyState,
    topbarMounted: state.topbar,
    mainMounted: state.main,
    servicePanel: state.servicePanel,
    dialogCount: state.dialogCount,
    menuItemCount: state.menuItemCount,
  }
}

function assertInvariants(invariants) {
  if (!invariants.topbarMounted) throw new ToolError('顶部导航未持续挂载')
  if (!invariants.mainMounted) throw new ToolError('主内容区未持续挂载')
  if (invariants.servicePanel) throw new ToolError('页面退回 .cr-service-panel 断开报错态')
  if (invariants.readyState !== 'complete') throw new ToolError(`页面未完成加载：${invariants.readyState}`)
  if (!invariants.probeInstalled) throw new ToolError('页面异常探针未安装')
  if (invariants.consoleErrors !== 0) throw new ToolError(`存在 console error ${invariants.consoleErrors} 条`)
  if (invariants.pageErrors !== 0) {
    throw new ToolError(`存在未捕获异常 ${invariants.pageErrors} 条：${invariants.pageErrorDetails.join('；')}`)
  }
  if (invariants.pageRejections !== 0) {
    throw new ToolError(`存在未处理 rejection ${invariants.pageRejections} 条：${invariants.pageRejectionDetails.join('；')}`)
  }
}

async function registerRepo(session, tempDir) {
  const addRef = findRef(snapshotItems(session), 'button', '注册仓库')
  playwright(session, ['click', addRef])
  await waitFor('注册仓库弹窗', async () => {
    const state = evalJson(session, DIALOG_STATE_EXPRESSION)
    return state.dialogs === 1 && state.title === '注册仓库'
      ? { ok: true, value: state }
      : { ok: false, detail: JSON.stringify(state) }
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

const ACTIONS = [
  {
    name: 'switch_top_nav_view',
    weight: 6,
    plan(rng) {
      return { menuKind: rng() < 0.5 ? 'repo' : 'space', itemPick: rng() }
    },
    async run({ session }, params) {
      const menuIndex = params.menuKind === 'repo' ? 1 : 2
      playwright(session, [
        'click',
        `header.cr-topbar > button[aria-haspopup="menu"]:nth-of-type(${menuIndex})`,
      ])
      const labels = await waitFor('顶部菜单展开', async () => {
        const state = evalJson(
          session,
          "() => Array.from(document.querySelectorAll('[role=menuitem]')).map(node => (node.textContent || '').trim())",
        )
        return state.length > 0 ? { ok: true, value: state } : { ok: false, detail: '菜单无条目' }
      }, 15_000)
      const itemIndex = Math.floor(params.itemPick * labels.length) % labels.length
      playwright(session, ['click', `[role=menuitem]:nth-of-type(${itemIndex + 1})`])
      await waitFor('顶部菜单收起', async () => {
        const state = evalJson(session, "() => document.querySelectorAll('[role=menuitem]').length")
        return state === 0 ? { ok: true, value: state } : { ok: false, detail: `${state} 个菜单项仍展开` }
      }, 15_000)
      await waitForMainReady(session)
      params.itemIndex = itemIndex
      params.itemLabel = labels[itemIndex]
      return params
    },
  },
  {
    name: 'open_and_close_repo_dialog',
    weight: 4,
    plan() {
      return {}
    },
    async run({ session }, params) {
      playwright(session, ['click', 'header.cr-topbar button[aria-label="注册仓库"]'])
      await waitFor('注册仓库弹窗展开', async () => {
        const state = evalJson(session, DIALOG_STATE_EXPRESSION)
        return state.dialogs === 1 && state.title === '注册仓库'
          ? { ok: true, value: state }
          : { ok: false, detail: JSON.stringify(state) }
      }, 15_000)
      playwright(session, ['click', '[role=dialog] button[aria-label="关闭"]'])
      await waitForNoDialog(session)
      await waitForMainReady(session)
      return params
    },
  },
  {
    name: 'open_and_close_settings_dialog',
    weight: 3,
    plan() {
      return {}
    },
    async run({ session }, params) {
      playwright(session, ['click', 'header.cr-topbar button[aria-label="设置"]'])
      await waitFor('设置弹窗展开', async () => {
        const state = evalJson(session, DIALOG_STATE_EXPRESSION)
        return state.dialogs === 1 && state.title === 'Command Runner 设置'
          ? { ok: true, value: state }
          : { ok: false, detail: JSON.stringify(state) }
      }, 15_000)
      playwright(session, ['click', '[role=dialog] button[aria-label="关闭"]'])
      await waitForNoDialog(session)
      await waitForMainReady(session)
      return params
    },
  },
  {
    name: 'press_navigation_key',
    weight: 4,
    plan(rng) {
      return { key: NAVIGATION_KEYS[Math.floor(rng() * NAVIGATION_KEYS.length)] }
    },
    async run({ session }, params) {
      playwright(session, ['press', params.key])
      await waitForMainReady(session)
      return params
    },
  },
  {
    name: 'resize_viewport',
    weight: 2,
    plan(rng) {
      const preset = VIEWPORT_PRESETS[Math.floor(rng() * VIEWPORT_PRESETS.length)]
      return { width: preset.width, height: preset.height }
    },
    async run({ session }, params) {
      playwright(session, ['resize', String(params.width), String(params.height)])
      await waitForMainReady(session)
      return params
    },
  },
  {
    name: 'reload_page',
    weight: 1,
    plan() {
      return {}
    },
    async run({ session }, params) {
      playwright(session, ['reload'])
      await waitForMainReady(session)
      playwright(session, ['eval', INSTALL_EXCEPTION_HOOKS])
      return params
    },
  },
]

function reproduceCommand(seed, steps) {
  return `node .dev-tools/general-verification-tools/verify-ui-property/run.mjs --seed ${seed} --steps ${steps}`
}

function writeReport(evidenceDir, report) {
  fs.writeFileSync(path.join(evidenceDir, REPORT_FILE), `${JSON.stringify(report, null, 2)}\n`)
}

async function runInner(options) {
  const { seed, steps } = options
  const evidenceDir = String(process.env.EUCLI_INST_EVIDENCE_DIR || '').trim()
  const tempDir = String(process.env.EUCLI_INST_TEMP_DIR || '').trim()
  const webPort = String(process.env.EUCLI_INST_PORT_WEB || '').trim()
  const leaseId = String(process.env.EUCLI_INST_LEASE_ID || '').trim()
  for (const [name, value] of Object.entries({
    EUCLI_INST_EVIDENCE_DIR: evidenceDir,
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

  const session = `ui-property-${leaseId.replace(/[^A-Za-z0-9_-]/g, '-')}`
  const rng = mulberry32(seed)
  const trace = []
  let currentStep = 0
  let currentAction = ''
  log(`内层启动：lease=${leaseId} seed=${seed} steps=${steps}`)
  log(`证据目录：${evidenceDir}`)

  try {
    try {
      playwright(session, ['open'])
      // 浏览器默认会请求 favicon.ico，这是与页面逻辑无关的固定噪声；
      // 在首次导航前用最小 SVG 应答，保证 console error 断言只反映真实页面错误。
      playwright(session, [
        'route', '**/favicon.ico',
        '--status', '200',
        '--content-type', 'image/svg+xml',
        '--body', '<svg xmlns="http://www.w3.org/2000/svg"/>',
      ])
      playwright(session, ['resize', String(INITIAL_VIEWPORT.width), String(INITIAL_VIEWPORT.height)])
      playwright(session, ['goto', `http://127.0.0.1:${webPort}/`])
      playwright(session, ['eval', INSTALL_EXCEPTION_HOOKS])
      await waitForMainReady(session)
      log('主界面就绪')

      await registerRepo(session, tempDir)
      log(`仓库已注册：${REPO_NAME}`)

      const baseline = await collectInvariants(session)
      assertInvariants(baseline)
      log('基线不变量校验通过')

      const context = { session }
      for (let step = 1; step <= steps; step += 1) {
        currentStep = step
        const action = pickWeighted(rng, ACTIONS)
        currentAction = action.name
        const record = { step, action: action.name, params: action.plan(rng) }
        try {
          await action.run(context, record.params)
          const invariants = await collectInvariants(session)
          assertInvariants(invariants)
          record.invariants = invariants
          trace.push(record)
        } catch (error) {
          record.error = errorText(error)
          trace.push(record)
          throw error
        }
        log(`第 ${step}/${steps} 步通过：${action.name} ${JSON.stringify(record.params)}`)
      }

      playwright(session, ['screenshot', '--filename', FINAL_SCREENSHOT_FILE])
      const screenshotStats = requireFile(path.join(evidenceDir, FINAL_SCREENSHOT_FILE), '终态截图')
      if (screenshotStats.size <= 1024) {
        throw new ToolError(`终态截图过小（${screenshotStats.size} 字节）：${FINAL_SCREENSHOT_FILE}`)
      }

      const report = {
        ok: true,
        seed,
        steps,
        leaseId,
        baseline,
        trace,
        finalScreenshot: FINAL_SCREENSHOT_FILE,
        finalScreenshotBytes: screenshotStats.size,
        checkedAt: new Date().toISOString(),
      }
      writeReport(evidenceDir, report)
      log('PASS：界面级随机属性探索通过')
      return
    } catch (error) {
      const message = errorText(error)
      try {
        playwright(session, ['screenshot', '--filename', FAILURE_SCREENSHOT_FILE])
        log(`故障截图已留存：${FAILURE_SCREENSHOT_FILE}`)
      } catch (screenshotError) {
        log(`故障截图留存失败（忽略）：${errorText(screenshotError)}`)
      }
      const command = reproduceCommand(seed, steps)
      const report = {
        ok: false,
        seed,
        steps,
        failedStep: currentStep,
        failedAction: currentAction,
        error: message,
        leaseId,
        trace,
        reproduceCommand: command,
        failureScreenshot: FAILURE_SCREENSHOT_FILE,
        checkedAt: new Date().toISOString(),
      }
      writeReport(evidenceDir, report)
      process.stderr.write(`[verify-ui-property] 第 ${currentStep} 步失败：${message}\n`)
      process.stderr.write(`[verify-ui-property] 复现命令：${command}\n`)
      throw error instanceof ToolError ? error : new ToolError(message)
    }
  } finally {
    // finally 始终尝试关闭会话：浏览器未成功建立时该调用失败可安全忽略。
    try {
      playwright(session, ['close'])
    } catch (error) {
      log(`回收无头浏览器失败（忽略）：${errorText(error)}`)
    }
  }
}

// ---------------------------------------------------------------------------
// 外层：托管运行与硬核验
// ---------------------------------------------------------------------------

function parseSafeInteger(name, raw) {
  if (!/^-?\d+$/.test(raw)) throw new ToolError(`参数 ${name} 不是整数：${raw}\n${USAGE}`)
  const value = Number(raw)
  if (!Number.isSafeInteger(value)) throw new ToolError(`参数 ${name} 超出安全整数范围：${raw}\n${USAGE}`)
  return value
}

function parseArgs(argv) {
  const options = { inner: false, help: false, seed: DEFAULT_SEED, steps: DEFAULT_STEPS, backendExe: '' }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--inner') {
      options.inner = true
      continue
    }
    if (arg === '-h' || arg === '--help') {
      options.help = true
      continue
    }
    if (arg === '--seed' || arg === '--steps' || arg === '--backend-exe') {
      const value = argv[index + 1]
      if (value === undefined || value.startsWith('--')) {
        throw new ToolError(`参数 ${arg} 缺少取值\n${USAGE}`)
      }
      if (arg === '--seed') options.seed = parseSafeInteger(arg, value)
      if (arg === '--steps') {
        const steps = parseSafeInteger(arg, value)
        if (steps < MIN_STEPS || steps > MAX_STEPS) {
          throw new ToolError(`参数 --steps 必须在 ${MIN_STEPS} 到 ${MAX_STEPS} 之间：${value}\n${USAGE}`)
        }
        options.steps = steps
      }
      if (arg === '--backend-exe') options.backendExe = value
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

function verifyTrace(trace, steps) {
  if (!Array.isArray(trace)) throw new ToolError('属性探索报告缺少 trace 数组')
  if (trace.length !== steps) throw new ToolError(`属性探索报告 trace 长度 ${trace.length} != 步数 ${steps}`)
  trace.forEach((entry, index) => {
    if (entry?.step !== index + 1) throw new ToolError(`trace 第 ${index + 1} 项步号不连续`)
    if (typeof entry?.action !== 'string' || !entry.action) {
      throw new ToolError(`trace 第 ${index + 1} 项缺少动作名称`)
    }
    const invariants = entry.invariants
    if (!invariants) throw new ToolError(`trace 第 ${index + 1} 项缺少不变量快照`)
    if (invariants.consoleErrors !== 0) throw new ToolError(`trace 第 ${index + 1} 步存在 console error`)
    if (invariants.pageErrors !== 0) throw new ToolError(`trace 第 ${index + 1} 步存在未捕获异常`)
    if (invariants.pageRejections !== 0) throw new ToolError(`trace 第 ${index + 1} 步存在未处理 rejection`)
    if (!invariants.topbarMounted || !invariants.mainMounted) {
      throw new ToolError(`trace 第 ${index + 1} 步主界面未持续挂载`)
    }
    if (invariants.servicePanel) throw new ToolError(`trace 第 ${index + 1} 步退回本地服务面板状态`)
  })
}

function verifyEvidence(evidenceDir, leaseId, seed, steps) {
  const reportPath = path.join(evidenceDir, REPORT_FILE)
  requireFile(reportPath, '属性探索报告')
  const screenshotStats = requireFile(path.join(evidenceDir, FINAL_SCREENSHOT_FILE), '属性探索终态截图')
  if (screenshotStats.size <= 1024) {
    throw new ToolError(`属性探索终态截图过小（${screenshotStats.size} 字节）`)
  }
  let report = null
  try {
    report = JSON.parse(fs.readFileSync(reportPath, 'utf8'))
  } catch {
    throw new ToolError(`属性探索报告不是合法 JSON：${reportPath}`)
  }
  if (report?.ok !== true) throw new ToolError('属性探索报告未标记 ok=true')
  if (report.seed !== seed) throw new ToolError(`属性探索报告的种子不一致：${report.seed} != ${seed}`)
  if (report.steps !== steps) throw new ToolError(`属性探索报告的步数不一致：${report.steps} != ${steps}`)
  if (report.leaseId !== leaseId) {
    throw new ToolError(`属性探索报告的租约与本次运行不一致：${String(report.leaseId)} != ${leaseId}`)
  }
  verifyTrace(report.trace, steps)
  log(`证据核验通过：${reportPath}（截图 ${screenshotStats.size} 字节，trace ${steps} 步）`)
}

async function runOuter(options) {
  const { seed, steps } = options
  let backendExe = options.backendExe ? path.resolve(options.backendExe) : ''
  let tempBuildDir = ''
  try {
    if (backendExe) {
      requireFile(backendExe, '指定的后台可执行文件')
      log(`复用后台可执行文件：${backendExe}`)
    } else {
      tempBuildDir = fs.mkdtempSync(path.join(os.tmpdir(), 'command-runner-ui-property-'))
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
      [
        'run', '--manifest', MANIFEST_PATH, '--var', `backend_exe=${backendExe}`,
        '--', 'node', SCRIPT_PATH, '--inner', '--seed', String(seed), '--steps', String(steps),
      ],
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
    verifyEvidence(evidenceDir, leaseId, seed, steps)
    log(`PASS：界面级随机属性探索托管验收通过（seed=${seed} steps=${steps}）`)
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
  if (options.help) {
    process.stdout.write(`${USAGE}\n`)
  } else if (options.inner) {
    await runInner(options)
  } else {
    await runOuter(options)
  }
} catch (error) {
  process.stderr.write(`[verify-ui-property] 错误：${errorText(error)}\n`)
  process.exitCode = 1
}
