#!/usr/bin/env node
// verify-testdata：command-runner 测试数据生成器端到端验收原子。
//
// 场景 A：在 eucli-inst 命名租约内用 eucli-testdata 灌入 showcase 预设，
// 再以 --append --topics custom-inject 追加定向数据；通过 eucli-inst up 拉起
// 真实轻量托管实例（真实 command-runner-backend.exe + Vite），读取开发桥接
// 端点并经真实 WebSocket RPC 逐项核验仓库、命令、收藏夹、快捷执行与设置，
// 最后断言 down 的 protectReport.clean 与租约释放。
//
// 场景 B：用冻结异常样本对真实侧车做反证：future-version 启动必须显式失败，
// corrupt-repos 读取必须显式失败，且损坏文件字节绝不被静默覆盖；最后验证
// eucli-testdata clean 的安全回收与非生成器目录拒绝。
//
// 协议对齐 backend-go/main.go：WebSocket 地址来自 ready 帧的 ipc.url，
// 鉴权令牌是启动时注入的会话令牌；请求帧 { id, type: "request", method, params }；
// 响应帧 { id, type: "response", ok, result?, error? }。
//
// 全程零源码工作区污染：侧车编译到系统临时目录，所有租约在 finally 中回收。

import { spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath, pathToFileURL } from 'node:url'

const SCRIPT_PATH = fileURLToPath(import.meta.url)
const SCRIPT_DIR = path.dirname(SCRIPT_PATH)
// 从 .dev-tools/general-verification-tools/verify-testdata/ 上溯 3 级即仓库根。
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..', '..', '..')
const TESTDATA_CLI = path.join(REPO_ROOT, '.dev-tools', 'eucli-testdata', 'cli.mjs')
const DEV_BRIDGE_PATH = '/__command_runner_dev_endpoint'

const BACKEND_BUILD_TIMEOUT_MS = 300000
const INST_UP_TIMEOUT_MS = 180000
const INST_DOWN_TIMEOUT_MS = 60000
const INST_COMMAND_TIMEOUT_MS = 60000
const SIDECAR_EXIT_TIMEOUT_MS = 30000
const DEV_ENDPOINT_TIMEOUT_MS = 15000
const DEV_ENDPOINT_REQUEST_TIMEOUT_MS = 5000
const RPC_CONNECT_TIMEOUT_MS = 10000
const RPC_REQUEST_TIMEOUT_MS = 10000
const POLL_INTERVAL_MS = 250

const INJECTED_REPO_NAME = 'e2e 注入仓库'
const INJECTED_REPO_PATH = 'workspaces/e2e-injected'
const INJECTED_FOLDER_NAME = 'e2e 注入分组'
const INJECTED_COMMAND_NAME = 'e2e 注入命令'
const INJECTED_COMMAND_SCRIPT = 'echo e2e-injected'
const INJECTED_SHELL_NAME = 'e2e 注入终端'
const INJECTED_SHELL_PATH = 'tools/e2e-injected-shell'
const INJECTED_COUNTDOWN_SECONDS = 17

const CUSTOM_INJECT_SPEC = {
  repos: [{
    name: INJECTED_REPO_NAME,
    path: INJECTED_REPO_PATH,
    closeMode: 'keep-open',
    runMode: 'console',
    processOwnership: 'detached',
  }],
  collections: [{
    repo: INJECTED_REPO_NAME,
    name: INJECTED_FOLDER_NAME,
  }],
  commands: [{
    repo: INJECTED_REPO_NAME,
    name: INJECTED_COMMAND_NAME,
    script: INJECTED_COMMAND_SCRIPT,
    parent: INJECTED_FOLDER_NAME,
  }],
  settings: {
    defaultCountdownSeconds: INJECTED_COUNTDOWN_SECONDS,
    customShells: [{
      name: INJECTED_SHELL_NAME,
      exePath: INJECTED_SHELL_PATH,
      argsTemplate: '/c {command}',
    }],
  },
}

// ---------------------------------------------------------------------------
// 通用工具
// ---------------------------------------------------------------------------

function log(message) {
  process.stdout.write(`[verify-testdata] ${message}\n`)
}

function warn(message) {
  process.stderr.write(`[verify-testdata] ${message}\n`)
}

function errorText(error) {
  return String(error?.message || error || '未知错误')
}

function compactOutput(text, limit = 3000) {
  const value = String(text || '').trim()
  return value.length > limit ? `${value.slice(0, limit)}…（已截断）` : value
}

function assert(condition, message) {
  if (!condition) throw new Error(message)
}

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds))
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function normalizedPathForCompare(value) {
  const resolved = path.resolve(String(value || ''))
  try {
    return fs.realpathSync.native(resolved)
  } catch {
    return resolved
  }
}

function samePath(left, right) {
  const leftPath = normalizedPathForCompare(left)
  const rightPath = normalizedPathForCompare(right)
  return process.platform === 'win32'
    ? leftPath.toLowerCase() === rightPath.toLowerCase()
    : leftPath === rightPath
}

async function pollUntil(description, probe, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  let lastObservation = null
  while (Date.now() <= deadline) {
    try {
      const value = await probe()
      if (value !== undefined) return value
      lastObservation = value
    } catch (error) {
      lastObservation = { error: errorText(error) }
    }
    await delay(POLL_INTERVAL_MS)
  }
  throw new Error(
    `等待「${description}」超时（${timeoutMs}ms）；最后一次观测：${compactOutput(JSON.stringify(lastObservation))}`,
  )
}

function runProcess(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd ?? REPO_ROOT,
    encoding: 'utf8',
    windowsHide: true,
    timeout: options.timeoutMs ?? INST_COMMAND_TIMEOUT_MS,
    maxBuffer: 32 * 1024 * 1024,
    env: options.env ?? process.env,
  })
  if (result.error) throw new Error(`无法执行 ${command}：${errorText(result.error)}`)
  return result
}

export function parseJsonOutput(stdout, label = '命令输出') {
  const text = String(stdout ?? '').trim()
  assert(text !== '', `${label}为空，无法解析 JSON`)
  try {
    return JSON.parse(text)
  } catch (error) {
    throw new Error(`${label}不是合法 JSON：${errorText(error)}\n原文：${compactOutput(text)}`)
  }
}

function parseOptionalJson(stdout) {
  const text = String(stdout ?? '').trim()
  if (text === '') return null
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

function runTestdata(args, label) {
  const result = runProcess(process.execPath, [TESTDATA_CLI, ...args], { timeoutMs: 120000 })
  if (result.status !== 0) {
    throw new Error(
      `${label}失败（退出码 ${result.status ?? 'null'}）：${compactOutput(result.stderr || result.stdout)}`,
    )
  }
  return parseJsonOutput(result.stdout, label)
}

function runInst(args, label, options = {}) {
  const result = runProcess('eucli-inst', args, { timeoutMs: options.timeoutMs ?? INST_COMMAND_TIMEOUT_MS })
  const payload = parseOptionalJson(result.stdout)
  if (result.status !== 0 && !options.allowFailure) {
    const detail = isPlainObject(payload?.error)
      ? `${payload.error.code || 'UNKNOWN'} ${payload.error.message || ''}`.trim()
      : compactOutput(result.stderr || result.stdout)
    throw new Error(`${label}失败（退出码 ${result.status ?? 'null'}）：${detail}`)
  }
  return {
    status: result.status,
    payload,
    stdout: String(result.stdout || ''),
    stderr: String(result.stderr || ''),
  }
}

function expectInstSuccess(args, label, options = {}) {
  const run = runInst(args, label, options)
  assert(run.payload?.ok === true, `${label}未返回 ok: true：${compactOutput(run.stdout || run.stderr)}`)
  return run.payload.data
}

// ---------------------------------------------------------------------------
// 可独立测试的载荷断言
// ---------------------------------------------------------------------------

export function assertHealthPayload(result, expectedDataDir) {
  assert(isPlainObject(result), 'commandRunner.health 结果不是对象')
  assert(result.ok === true, `commandRunner.health ok 应为 true，实际 ${String(result.ok)}`)
  assert(typeof result.dataDir === 'string' && result.dataDir !== '', 'commandRunner.health 缺少 dataDir')
  assert(
    samePath(result.dataDir, expectedDataDir),
    `commandRunner.health dataDir 与租约目录不一致：${result.dataDir} ≠ ${expectedDataDir}`,
  )
  return { dataDir: result.dataDir }
}

function assertSyntheticRepoPath(repoPath, label) {
  assert(typeof repoPath === 'string' && repoPath.trim() !== '', `${label} 不能为空`)
  assert(!/^(?:[A-Za-z]:[\\/]|[\\/])/u.test(repoPath), `${label} 不能是绝对路径：${repoPath}`)
  assert(!repoPath.split(/[\\/]/u).includes('..'), `${label} 不能包含 .. 段：${repoPath}`)
}

export function assertReposPayload(result, expected) {
  assert(isPlainObject(result), 'commandRunner.repos.list 结果不是对象')
  assert(Array.isArray(result.repos), 'commandRunner.repos.list 缺少 repos 数组')
  assert(
    result.repos.length === expected.total,
    `仓库数量应为 ${expected.total}，实际 ${result.repos.length}`,
  )
  const ids = new Set()
  for (const repo of result.repos) {
    assert(typeof repo.id === 'string' && repo.id !== '', '仓库缺少 id')
    assert(!ids.has(repo.id), `仓库 id 重复：${repo.id}`)
    ids.add(repo.id)
    assertSyntheticRepoPath(repo.path, `仓库「${repo.name}」的 path`)
  }
  const injected = result.repos.find((repo) => repo.name === expected.injectedRepoName)
  assert(injected, `仓库清单缺少 custom-inject 注入仓库：${expected.injectedRepoName}`)
  assert(
    injected.path === expected.injectedRepoPath,
    `注入仓库 path 应为 ${expected.injectedRepoPath}，实际 ${injected.path}`,
  )
  const showcaseRepos = result.repos.filter((repo) => repo.name.endsWith(`-${expected.showcaseSuffix}`))
  assert(
    showcaseRepos.length === expected.showcaseCount,
    `showcase 仓库数量应为 ${expected.showcaseCount}，实际 ${showcaseRepos.length}`,
  )
  assert(
    showcaseRepos.some((repo) => repo.placeholders.length > 0),
    'showcase 仓库必须包含占位符定义',
  )
  return {
    total: result.repos.length,
    injectedRepoId: injected.id,
    showcaseRepos: showcaseRepos.length,
  }
}

export function assertCommandsPayload(result, expected) {
  assert(isPlainObject(result), 'commandRunner.commands.list 结果不是对象')
  assert(Array.isArray(result.commands), 'commandRunner.commands.list 缺少 commands 数组')
  assert(
    result.commands.length === expected.total,
    `命令数量应为 ${expected.total}，实际 ${result.commands.length}`,
  )
  const injected = result.commands.find((command) => command.name === expected.injectedCommandName)
  assert(injected, `命令清单缺少 custom-inject 注入命令：${expected.injectedCommandName}`)
  assert(injected.script === expected.injectedCommandScript, '注入命令脚本与规格不一致')
  const repoIds = new Set(expected.repoIds)
  for (const command of result.commands) {
    assert(typeof command.id === 'string' && command.id !== '', '命令缺少 id')
    assert(repoIds.has(command.repoId), `命令「${command.name}」缺少所属仓库`)
  }
  const showcaseCommands = result.commands.filter(
    (command) => command.id.startsWith('cmd-') && command.id.includes(`-${expected.showcaseSuffix}-`),
  )
  assert(
    showcaseCommands.length === expected.showcaseCount,
    `showcase 命令数量应为 ${expected.showcaseCount}，实际 ${showcaseCommands.length}`,
  )
  return { total: result.commands.length, injectedCommandId: injected.id }
}

export function assertCollectionsPayload(result, expected) {
  assert(isPlainObject(result), 'commandRunner.collections.list 结果不是对象')
  assert(isPlainObject(result.nodes), 'commandRunner.collections.list 缺少 nodes 对象')
  const nodes = result.nodes
  const repoIdSet = new Set(expected.repoIds)
  const commandById = new Map(expected.commands.map((command) => [command.id, command]))
  const nodeIds = new Set(Object.keys(nodes))

  for (const [nodeId, node] of Object.entries(nodes)) {
    assert(node.id === nodeId, `收藏夹键与节点 id 不一致：${nodeId}`)
    assert(node.type === 'folder', `收藏夹类型非法：${nodeId}`)
    assert(repoIdSet.has(node.repoId), `收藏夹指向不存在的仓库：${nodeId}`)
  }
  for (const repoId of repoIdSet) {
    const root = nodes[repoId]
    assert(root && root.id === repoId, `仓库缺少根收藏夹：${repoId}`)
    assert(root.name === '', `仓库根收藏夹名称必须为空：${repoId}`)
  }

  const parentOf = new Map()
  for (const node of Object.values(nodes)) {
    for (const childId of node.children) {
      assert(!parentOf.has(childId), `节点被重复引用：${childId}`)
      parentOf.set(childId, node.id)
      if (nodeIds.has(childId)) {
        assert(nodes[childId].repoId === node.repoId, `收藏夹跨仓库引用：${childId}`)
      } else {
        const command = commandById.get(childId)
        assert(command, `收藏夹引用了不存在的命令：${childId}`)
        assert(command.repoId === node.repoId, `命令跨仓库引用：${childId}`)
      }
    }
  }
  for (const command of expected.commands) {
    assert(parentOf.has(command.id), `命令未被任何收藏夹引用：${command.name}`)
  }
  for (const node of Object.values(nodes)) {
    if (node.id === node.repoId) continue
    assert(parentOf.has(node.id), `收藏夹未被任何父节点引用：${node.id}`)
  }

  assert(
    Object.keys(nodes).length === expected.expectedNodeCount,
    `收藏夹节点数量应为 ${expected.expectedNodeCount}，实际 ${Object.keys(nodes).length}`,
  )
  const injectedRepoId = expected.repoIds.find((repoId) => {
    const root = nodes[repoId]
    return root && root.children.some((childId) => {
      const child = nodes[childId]
      return child && child.name === expected.injectedFolderName
    })
  })
  assert(injectedRepoId, `缺少 custom-inject 注入收藏夹：${expected.injectedFolderName}`)
  const injectedFolder = Object.values(nodes).find(
    (node) => node.repoId === injectedRepoId && node.name === expected.injectedFolderName,
  )
  const injectedCommand = expected.commands.find((command) => command.id === expected.injectedCommandId)
  assert(injectedFolder, '缺少 custom-inject 注入收藏夹节点')
  assert(injectedCommand, '缺少 custom-inject 注入命令')
  assert(
    injectedFolder.children.includes(injectedCommand.id),
    '注入命令必须挂载在注入收藏夹下',
  )
  return {
    nodes: Object.keys(nodes).length,
    folders: Object.values(nodes).filter((node) => node.id !== node.repoId).length,
  }
}

export function assertQuickRunsPayload(result, expected) {
  assert(isPlainObject(result), 'commandRunner.quickRuns.list 结果不是对象')
  assert(Array.isArray(result.quickRuns), 'commandRunner.quickRuns.list 缺少 quickRuns 数组')
  assert(
    result.quickRuns.length === expected.total,
    `快捷执行数量应为 ${expected.total}，实际 ${result.quickRuns.length}`,
  )
  const commandIdSet = new Set(expected.commands.map((command) => command.id))
  for (const quickRun of result.quickRuns) {
    assert(Array.isArray(quickRun.commandIds) && quickRun.commandIds.length > 0, `快捷执行缺少命令引用：${quickRun.id}`)
    for (const commandId of quickRun.commandIds) {
      assert(commandIdSet.has(commandId), `快捷执行引用了不存在的命令：${commandId}`)
    }
  }
  return { total: result.quickRuns.length }
}

export function assertSettingsPayload(result, expected) {
  assert(isPlainObject(result), 'commandRunner.settings.get 结果不是对象')
  assert(
    result.defaultCountdownSeconds === expected.countdownSeconds,
    `defaultCountdownSeconds 应为 ${expected.countdownSeconds}，实际 ${String(result.defaultCountdownSeconds)}`,
  )
  assert(Array.isArray(result.customShells), 'settings.get 缺少 customShells 数组')
  assert(
    result.customShells.length === expected.customShells,
    `customShells 数量应为 ${expected.customShells}，实际 ${result.customShells.length}`,
  )
  assert(
    result.customShells.some((shell) => shell.name === expected.injectedShellName),
    `customShells 缺少注入终端：${expected.injectedShellName}`,
  )
  assert(isPlainObject(result.externalApi), 'settings.get 缺少 externalApi 对象')
  assert(result.externalApi.enabled === false, '生成数据的 externalApi 必须处于关闭态')
  assert(result.externalApi.port === 0, '生成数据的 externalApi 端口必须为 0')
  return {
    countdownSeconds: result.defaultCountdownSeconds,
    customShells: result.customShells.length,
  }
}

export function assertFutureVersionFailure(status, stderr, unchanged) {
  assert(status !== 0 && status !== null, `future-version 侧车应显式失败，实际退出码 ${status ?? 'null'}`)
  assert(
    /data version 999 is newer than supported version \d+/u.test(String(stderr || '')),
    `future-version 侧车 stderr 未报告高版本拦截：${compactOutput(stderr)}`,
  )
  assert(unchanged === true, 'future-version 的账本字节被侧车静默覆盖')
  return { status, matched: true }
}

export function assertCorruptReposFailure(status, stderr, unchanged) {
  assert(status !== 0 && status !== null, `corrupt-repos 侧车应显式失败，实际退出码 ${status ?? 'null'}`)
  assert(
    /unexpected end of JSON input|invalid character|unexpected end/u.test(String(stderr || '')),
    `corrupt-repos 侧车 stderr 未报告 JSON 解析失败：${compactOutput(stderr)}`,
  )
  assert(unchanged === true, 'corrupt-repos 的损坏字节被侧车静默覆盖')
  return { status, matched: true }
}

export function assertLeaseAbsent(leases, leaseId, leaseName) {
  assert(Array.isArray(leases), 'eucli-inst ls 的 data 必须是数组')
  const stillActive = leases.some(
    (lease) => String(lease?.leaseId || '') === leaseId || String(lease?.name || '') === leaseName,
  )
  assert(!stillActive, `本次租约仍残留在活跃列表中：${leaseName}（${leaseId}）`)
  return { activeLeases: leases.length }
}

// ---------------------------------------------------------------------------
// 侧车真实 WebSocket 帧客户端
// ---------------------------------------------------------------------------

class SidecarRpcClient {
  constructor(ws, timeoutMs) {
    this.ws = ws
    this.timeoutMs = timeoutMs
    this.pending = new Map()
    this.nextId = 1
    this.closed = false
    ws.addEventListener('message', (event) => this.handleMessage(event))
    ws.addEventListener('close', () => this.handleClose())
  }

  static connect(url, token, timeoutMs = RPC_CONNECT_TIMEOUT_MS) {
    return new Promise((resolve, reject) => {
      const target = `${url}?token=${encodeURIComponent(token)}`
      const ws = new WebSocket(target)
      let settled = false
      let timer = null

      const onOpen = () => settle(null)
      const onError = () => settle(new Error(`无法连接侧车 WebSocket：${url}`))
      const settle = (error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        ws.removeEventListener('open', onOpen)
        ws.removeEventListener('error', onError)
        if (error) {
          try {
            ws.close()
          } catch {
            // 连接尚未建立时 close 可能失败，这里无需处理。
          }
          reject(error)
          return
        }
        resolve(new SidecarRpcClient(ws, RPC_REQUEST_TIMEOUT_MS))
      }

      timer = setTimeout(() => settle(new Error(`连接侧车 WebSocket 超时（${timeoutMs}ms）：${url}`)), timeoutMs)
      ws.addEventListener('open', onOpen)
      ws.addEventListener('error', onError)
    })
  }

  handleMessage(event) {
    const raw = typeof event.data === 'string' ? event.data : Buffer.from(event.data).toString('utf8')
    let frame = null
    try {
      frame = JSON.parse(raw)
    } catch {
      return
    }
    if (!isPlainObject(frame) || frame.type !== 'response' || typeof frame.id !== 'string') return
    const entry = this.pending.get(frame.id)
    if (!entry) return
    this.pending.delete(frame.id)
    clearTimeout(entry.timer)
    entry.resolve(frame)
  }

  handleClose() {
    this.closed = true
    const error = new Error('侧车 WebSocket 已关闭')
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer)
      entry.reject(error)
    }
    this.pending.clear()
  }

  request(method, params = {}) {
    if (this.closed) return Promise.reject(new Error('侧车 WebSocket 已关闭'))
    const id = `verify-${this.nextId}`
    this.nextId += 1
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.delete(id)) return
        reject(new Error(`RPC 超时（${this.timeoutMs}ms）：${method}`))
      }, this.timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      try {
        this.ws.send(JSON.stringify({ id, type: 'request', method, params }))
      } catch (error) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(new Error(`发送 RPC 失败：${errorText(error)}`))
      }
    })
  }

  close() {
    if (this.closed) return
    this.closed = true
    try {
      this.ws.close()
    } catch {
      // 已关闭的连接再次 close 可能失败，这里无需处理。
    }
    this.handleClose()
  }
}

async function requestOk(rpc, method, params, label) {
  const frame = await rpc.request(method, params)
  if (frame.ok !== true) {
    const message = frame.error?.message || '(无错误信息)'
    throw new Error(`${label} 返回错误：${message}`)
  }
  return frame.result
}

// ---------------------------------------------------------------------------
// 记录与报告
// ---------------------------------------------------------------------------

const checks = []

function recordCheck(name, detail) {
  checks.push({ name, detail })
  log(`PASS ${name}：${JSON.stringify(detail)}`)
}

// ---------------------------------------------------------------------------
// 场景 A：命名租约 + 轻量托管 + 真实本地侧车 IPC
// ---------------------------------------------------------------------------

function acquireLease(leaseName, backendExe) {
  const data = expectInstSuccess(
    [
      'lease',
      'acquire',
      '--repo',
      REPO_ROOT,
      '--name',
      leaseName,
      '--var',
      `backend_exe=${backendExe}`,
      '--json',
    ],
    '租约申请',
  )
  assert(typeof data?.leaseId === 'string' && data.leaseId !== '', '租约申请结果缺少 leaseId')
  assert(typeof data?.dirs?.data === 'string' && data.dirs.data !== '', '租约申请结果缺少 dirs.data')
  assert(Number.isInteger(data?.ports?.web), '租约申请结果缺少 ports.web')
  return data
}

function releaseLease(leaseName) {
  const data = expectInstSuccess(['lease', 'release', leaseName, '--json'], '租约释放')
  assert(typeof data?.leaseId === 'string', '租约释放结果缺少 leaseId')
  return data
}

function startInstance(leaseName, backendExe) {
  const data = expectInstSuccess(
    ['up', '--repo', REPO_ROOT, '--name', leaseName, '--var', `backend_exe=${backendExe}`, '--json'],
    '实例启动',
    { timeoutMs: INST_UP_TIMEOUT_MS },
  )
  assert(data?.state === 'running', `实例启动后 state 应为 running，实际 ${String(data?.state)}`)
  assert(Number.isInteger(data?.ports?.web), '实例启动结果缺少 ports.web')
  const processes = Array.isArray(data.processes) ? data.processes : []
  const devWeb = processes.find((item) => item?.name === 'dev-web')
  assert(devWeb !== undefined, '实例启动结果缺少 dev-web 进程记录')
  assert(devWeb.ready === true, 'dev-web 进程未就绪')
  assert(devWeb.running === true, 'dev-web 进程未运行')
  return data
}

function stopInstance(leaseName) {
  const run = runInst(['down', leaseName, '--json'], '实例停止', {
    allowFailure: true,
    timeoutMs: INST_DOWN_TIMEOUT_MS,
  })
  const data = run.payload?.data
  const report = data?.protectReport
  assert(
    run.status === 0,
    `实例停止失败（退出码 ${run.status ?? 'null'}）：${compactOutput(run.stderr || run.stdout)}`,
  )
  assert(run.payload?.ok === true, `实例停止未返回 ok: true：${compactOutput(run.stdout || run.stderr)}`)
  assert(isPlainObject(report), '实例停止结果缺少 protectReport')
  assert(report.clean === true, `实例停止后 protectReport.clean 不为 true：${compactOutput(JSON.stringify(report))}`)
  return {
    clean: report.clean,
    gitChanged: report.git?.changed === true,
    directoryCount: Array.isArray(report.directories) ? report.directories.length : 0,
  }
}

function generateManagedFixtures(dataDir) {
  const preset = runTestdata(
    ['generate', '--out', dataDir, '--preset', 'showcase', '--json'],
    'showcase 批次生成',
  )
  assert(preset.ok === true, 'showcase 批次未返回 ok: true')
  assert(Array.isArray(preset.topics), 'showcase 批次缺少 topics')
  assert(
    preset.topics.includes('base') && preset.topics.includes('workspace-showcase'),
    'showcase 未展开基底与演示主题',
  )
  assert(isPlainObject(preset.counts?.['workspace-showcase']), 'showcase 批次缺少主题计数')

  const append = runTestdata(
    [
      'generate',
      '--out',
      dataDir,
      '--append',
      '--topics',
      'custom-inject',
      '--custom-json',
      JSON.stringify(CUSTOM_INJECT_SPEC),
      '--json',
    ],
    'custom-inject 追加批次生成',
  )
  assert(append.ok === true, 'custom-inject 追加批次未返回 ok: true')
  assert(append.reused === true, 'custom-inject 追加批次未复用已有基底')
  assert(append.batchIndex === preset.batchIndex + 1, 'custom-inject 追加批次序号未递增')
  assert(isPlainObject(append.counts?.['custom-inject']), 'custom-inject 追加批次缺少主题计数')
  return { preset, append }
}

async function waitForDevEndpoint(port, expectedDataDir) {
  const endpointUrl = `http://127.0.0.1:${port}${DEV_BRIDGE_PATH}`
  return pollUntil(
    'dev-web 开发桥接端点',
    async () => {
      let response
      try {
        response = await fetch(endpointUrl, {
          cache: 'no-store',
          signal: AbortSignal.timeout(DEV_ENDPOINT_REQUEST_TIMEOUT_MS),
        })
      } catch {
        return undefined
      }
      if (response.status !== 200) {
        throw new Error(`开发桥接端点状态码应为 200，实际 ${response.status}`)
      }
      const cacheControl = String(response.headers.get('cache-control') || '')
      assert(
        cacheControl.toLowerCase().includes('no-store'),
        `开发桥接端点 Cache-Control 缺少 no-store：${cacheControl || '(空)'}`,
      )
      const payload = await response.json()
      const url = String(payload?.url || '').trim()
      const token = String(payload?.token || '').trim()
      const dataDir = String(payload?.dataDir || '').trim()
      assert(url.startsWith('ws://127.0.0.1:'), `开发桥接端点 url 不是本机 WebSocket 地址：${url || '(空)'}`)
      assert(token !== '', '开发桥接端点 token 为空')
      assert(dataDir !== '', '开发桥接端点 dataDir 为空')
      assert(
        samePath(dataDir, expectedDataDir),
        `开发桥接端点 dataDir 与租约目录不一致：${dataDir} ≠ ${expectedDataDir}`,
      )
      return { url, token, dataDir, endpointUrl, cacheControl }
    },
    DEV_ENDPOINT_TIMEOUT_MS,
  )
}

async function verifySidecarRpc(endpoint, leaseDataDir, fixtures) {
  const showcaseCounts = fixtures.preset.counts['workspace-showcase']
  const injectedCounts = fixtures.append.counts['custom-inject']
  const expectedTotalRepos = showcaseCounts.repos + injectedCounts.reposAdded
  const expectedTotalCommands = showcaseCounts.commands + injectedCounts.commandsAdded
  const expectedQuickRuns = showcaseCounts.quickRuns
  const expectedCustomShells = showcaseCounts.customShells + injectedCounts.customShellsAdded
  const expectedNodeCount = expectedTotalRepos + showcaseCounts.folders + injectedCounts.collectionsAdded

  const rpc = await SidecarRpcClient.connect(endpoint.url, endpoint.token)
  try {
    const health = await requestOk(rpc, 'commandRunner.health', {}, 'commandRunner.health')
    recordCheck('health', assertHealthPayload(health, leaseDataDir))

    const repos = await requestOk(rpc, 'commandRunner.repos.list', {}, 'commandRunner.repos.list')
    const repoStats = assertReposPayload(repos, {
      total: expectedTotalRepos,
      injectedRepoName: INJECTED_REPO_NAME,
      injectedRepoPath: INJECTED_REPO_PATH,
      showcaseCount: showcaseCounts.repos,
      showcaseSuffix: fixtures.preset.batchPrefix,
    })
    recordCheck('repos', repoStats)

    const commands = await requestOk(rpc, 'commandRunner.commands.list', {}, 'commandRunner.commands.list')
    const commandStats = assertCommandsPayload(commands, {
      total: expectedTotalCommands,
      repoIds: repos.repos.map((repo) => repo.id),
      injectedCommandName: INJECTED_COMMAND_NAME,
      injectedCommandScript: INJECTED_COMMAND_SCRIPT,
      showcaseCount: showcaseCounts.commands,
      showcaseSuffix: fixtures.preset.batchPrefix,
    })
    recordCheck('commands', commandStats)

    const collections = await requestOk(rpc, 'commandRunner.collections.list', {}, 'commandRunner.collections.list')
    const collectionStats = assertCollectionsPayload(collections, {
      repoIds: repos.repos.map((repo) => repo.id),
      commands: commands.commands,
      injectedCommandId: commandStats.injectedCommandId,
      injectedFolderName: INJECTED_FOLDER_NAME,
      expectedNodeCount,
    })
    recordCheck('collections', collectionStats)

    const quickRuns = await requestOk(rpc, 'commandRunner.quickRuns.list', {}, 'commandRunner.quickRuns.list')
    const quickRunStats = assertQuickRunsPayload(quickRuns, {
      total: expectedQuickRuns,
      commands: commands.commands,
    })
    recordCheck('quickRuns', quickRunStats)

    const settings = await requestOk(rpc, 'commandRunner.settings.get', {}, 'commandRunner.settings.get')
    const settingsStats = assertSettingsPayload(settings, {
      countdownSeconds: INJECTED_COUNTDOWN_SECONDS,
      customShells: expectedCustomShells,
      injectedShellName: INJECTED_SHELL_NAME,
    })
    recordCheck('settings', settingsStats)
  } finally {
    rpc.close()
  }
}

async function runManagedScenario(backendExe) {
  const leaseName = `verify-testdata-${process.pid}-${Date.now().toString(36)}`
  let lease = null
  let running = false
  try {
    lease = acquireLease(leaseName, backendExe)
    recordCheck('lease-acquire', { leaseId: lease.leaseId, leaseName })

    const fixtures = generateManagedFixtures(lease.dirs.data)
    recordCheck('generate-fixtures', {
      presetTopics: fixtures.preset.topics,
      appendTopics: fixtures.append.topics,
      batchIndex: fixtures.append.batchIndex,
    })

    const up = startInstance(leaseName, backendExe)
    running = true
    assert(up.leaseId === lease.leaseId, `up 复用的租约与申请不一致：${up.leaseId} ≠ ${lease.leaseId}`)
    recordCheck('instance-up', { leaseId: up.leaseId, webPort: up.ports.web })

    const endpoint = await waitForDevEndpoint(up.ports.web, lease.dirs.data)
    recordCheck('dev-endpoint', {
      url: endpoint.url,
      dataDir: endpoint.dataDir,
      cacheControl: endpoint.cacheControl,
    })

    await verifySidecarRpc(endpoint, lease.dirs.data, fixtures)

    const protect = stopInstance(leaseName)
    running = false
    recordCheck('protect-clean', protect)

    const released = releaseLease(leaseName)
    assert(released.leaseId === lease.leaseId, '租约释放返回的 leaseId 与申请不一致')
    lease = null
    recordCheck('lease-release', { leaseId: released.leaseId })

    const listing = expectInstSuccess(['ls', '--json'], '租约列表查询')
    recordCheck('lease-list', assertLeaseAbsent(Array.isArray(listing) ? listing : [], released.leaseId, leaseName))
  } finally {
    if (lease) {
      if (running) {
        try {
          stopInstance(leaseName)
        } catch (error) {
          warn(`清理时停止实例失败：${errorText(error)}`)
        }
      }
      try {
        releaseLease(leaseName)
      } catch (error) {
        warn(`清理时释放租约失败：${errorText(error)}`)
      }
    }
  }
}

// ---------------------------------------------------------------------------
// 场景 B：冻结异常样本反证与 clean 安全回收
// ---------------------------------------------------------------------------

function sidecarEnvironment(dataDir, token) {
  return {
    ...process.env,
    FW_APP_SESSION_TOKEN: token,
    FW_APP_DATA_DIR: dataDir,
  }
}

function runFrozenVariant(backendExe, variantDir, targetFile) {
  const targetPath = path.join(variantDir, targetFile)
  const before = fs.readFileSync(targetPath)
  const result = spawnSync(backendExe, [], {
    cwd: REPO_ROOT,
    env: sidecarEnvironment(variantDir, crypto.randomBytes(32).toString('hex')),
    encoding: 'utf8',
    windowsHide: true,
    timeout: SIDECAR_EXIT_TIMEOUT_MS,
  })
  if (result.error) throw new Error(`${variantDir} 侧车无法执行：${errorText(result.error)}`)
  const after = fs.readFileSync(targetPath)
  return {
    status: result.status,
    stderr: String(result.stderr || ''),
    unchanged: before.equals(after),
    targetFile,
  }
}

function runLegacyScenario(backendExe, tempRoot) {
  const outDir = path.join(tempRoot, 'legacy')
  const generated = runTestdata(
    ['generate', '--out', outDir, '--topics', 'corrupt-and-legacy', '--json'],
    'corrupt-and-legacy 生成',
  )
  assert(generated.ok === true, 'corrupt-and-legacy 生成未返回 ok: true')
  for (const variant of ['corrupt-repos', 'corrupt-settings', 'future-version']) {
    assert(fs.existsSync(path.join(outDir, variant)), `缺少冻结变体目录：${variant}`)
  }
  recordCheck('legacy-generate', {
    topics: generated.topics,
    variants: generated.counts?.['corrupt-and-legacy']?.variants,
  })

  const future = runFrozenVariant(backendExe, path.join(outDir, 'future-version'), '_migrations.json')
  recordCheck('future-version-rejected', assertFutureVersionFailure(future.status, future.stderr, future.unchanged))

  const corrupt = runFrozenVariant(backendExe, path.join(outDir, 'corrupt-repos'), 'repos.json')
  recordCheck('corrupt-repos-rejected', assertCorruptReposFailure(corrupt.status, corrupt.stderr, corrupt.unchanged))

  const cleaned = runTestdata(['clean', '--out', outDir, '--json'], '测试数据清理')
  assert(cleaned.ok === true, 'eucli-testdata clean 未返回 ok: true')
  assert(cleaned.removed === true, 'eucli-testdata clean 未返回 removed: true')
  assert(!fs.existsSync(outDir), `eucli-testdata clean 后目录仍然存在：${outDir}`)
  recordCheck('clean-removed', { outDir, removed: cleaned.removed })

  const ordinaryDir = path.join(tempRoot, 'ordinary')
  fs.mkdirSync(ordinaryDir)
  fs.writeFileSync(path.join(ordinaryDir, 'ordinary.txt'), 'ordinary\n')
  const refused = runProcess(process.execPath, [TESTDATA_CLI, 'clean', '--out', ordinaryDir, '--json'], {
    timeoutMs: 120000,
  })
  assert(refused.status === 1, `非生成器目录清理应以 1 退出，实际 ${refused.status ?? 'null'}`)
  assert(
    /缺少本工具清单/u.test(String(refused.stderr || '')),
    `非生成器目录清理未报告清单拒绝：${compactOutput(refused.stderr)}`,
  )
  assert(fs.existsSync(path.join(ordinaryDir, 'ordinary.txt')), '非生成器目录中的普通文件被误删')
  recordCheck('clean-refused', { outDir: ordinaryDir, status: refused.status })
}

// ---------------------------------------------------------------------------
// 源码零污染与入口
// ---------------------------------------------------------------------------

function readGitStatus() {
  const result = runProcess('git', ['status', '--porcelain=v1', '--untracked-files=all'], { timeoutMs: 30000 })
  if (result.status !== 0) {
    throw new Error(`git status 失败（退出码 ${result.status ?? 'null'}）：${compactOutput(result.stderr)}`)
  }
  return String(result.stdout || '')
}

async function main() {
  const startedAt = Date.now()
  let tempRoot = ''
  const beforeStatus = readGitStatus()

  try {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'command-runner-verify-testdata-'))
    log(`临时目录：${tempRoot}`)

    const exeName = process.platform === 'win32' ? 'command-runner-backend.exe' : 'command-runner-backend'
    const backendExe = path.join(tempRoot, exeName)
    log('现场编译最新 backend-go 侧车到临时目录…')
    const build = spawnSync(
      'go',
      ['-C', 'backend-go', 'build', '-trimpath', '-ldflags', '-s -w', '-o', backendExe, '.'],
      {
        cwd: REPO_ROOT,
        stdio: 'inherit',
        windowsHide: true,
        timeout: BACKEND_BUILD_TIMEOUT_MS,
        env: process.env,
      },
    )
    if (build.error) throw new Error(`无法执行 go 编译：${errorText(build.error)}`)
    if (build.status !== 0) throw new Error(`go build 失败（退出码 ${build.status ?? 'null'}）`)
    assert(fs.existsSync(backendExe) && fs.statSync(backendExe).size > 0, `go build 未产出有效侧车：${backendExe}`)
    recordCheck('backend-build', { backendExe })

    await runManagedScenario(backendExe)
    runLegacyScenario(backendExe, tempRoot)

    const afterStatus = readGitStatus()
    assert(
      afterStatus === beforeStatus,
      `源码工作区 git status 前后不一致：\n变更前：\n${compactOutput(beforeStatus)}\n变更后：\n${compactOutput(afterStatus)}`,
    )
    recordCheck('git-status-unchanged', { entries: beforeStatus === '' ? 0 : beforeStatus.split('\n').length })

    log(`PASS：verify-testdata 全部 ${checks.length} 项检查通过（总耗时 ${Date.now() - startedAt}ms）`)
    return 0
  } catch (error) {
    warn(`失败：${errorText(error)}`)
    return 1
  } finally {
    if (tempRoot) {
      fs.rmSync(tempRoot, { recursive: true, force: true })
      log(`已清理临时目录：${tempRoot}`)
    }
  }
}

const invokedUrl = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : ''
const isMain = process.platform === 'win32'
  ? invokedUrl.toLowerCase() === import.meta.url.toLowerCase()
  : invokedUrl === import.meta.url

if (isMain) {
  main().then((code) => {
    process.exitCode = code
  })
}
