#!/usr/bin/env node
// dev-web-harness：轻量快检档的托管入口。
//
// 由 eucli-inst 租约拉起：先启动真实的 command-runner-backend.exe，
// 解析其 stdout 的 ready 帧拿到后台 WebSocket 地址，再拉起 Vite 开发服务器，
// 并把后台连接信息通过 COMMAND_RUNNER_DEV_* 环境变量注入开发期只读桥接。
// 收到信号或任一子进程意外退出时，按进程树彻底回收，绝不留下孤儿进程。

import { spawn, spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import readline from 'node:readline'
import { fileURLToPath } from 'node:url'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..')
const VITE_BIN = path.join(REPO_ROOT, 'node_modules', 'vite', 'bin', 'vite.js')
const BACKEND_READY_TIMEOUT_MS = 60_000

class HarnessError extends Error {
  constructor(message) {
    super(message)
    this.name = 'HarnessError'
  }
}

function log(message) {
  process.stdout.write(`[dev-web-harness] ${message}\n`)
}

function errorText(error) {
  return String(error?.message || error || '未知错误')
}

function requireEnv(name) {
  const value = String(process.env[name] || '').trim()
  if (!value) throw new HarnessError(`缺少必需环境变量 ${name}`)
  return value
}

function parsePort(name) {
  const raw = requireEnv(name)
  const port = Number(raw)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new HarnessError(`环境变量 ${name} 不是合法端口：${raw}`)
  }
  return port
}

function killTree(pid) {
  if (!pid) return
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
    return
  }
  try {
    process.kill(pid, 'SIGTERM')
  } catch {
    // 进程已退出时忽略。
  }
}

function assertFile(filePath, label) {
  let stats = null
  try {
    stats = fs.statSync(filePath)
  } catch {
    stats = null
  }
  if (!stats || !stats.isFile()) throw new HarnessError(`${label}不存在：${filePath}`)
}

function main() {
  const webPort = parsePort('COMMAND_RUNNER_HARNESS_WEB_PORT')
  const dataDir = requireEnv('COMMAND_RUNNER_HARNESS_DATA_DIR')
  requireEnv('COMMAND_RUNNER_HARNESS_TEMP_DIR')
  const backendExe = requireEnv('COMMAND_RUNNER_HARNESS_BACKEND_EXE')

  assertFile(backendExe, '后台可执行文件')
  assertFile(VITE_BIN, 'Vite 入口')
  if (!fs.existsSync(dataDir)) throw new HarnessError(`租约数据目录不存在：${dataDir}`)

  const sessionToken = crypto.randomBytes(32).toString('hex')
  let backend = null
  let vite = null
  let shuttingDown = false
  let readyTimer = null

  // shutdown 是唯一回收出口：先杀两棵进程树，再按目标退出码退出。
  const shutdown = (code, reason) => {
    if (shuttingDown) return
    shuttingDown = true
    if (readyTimer) clearTimeout(readyTimer)
    if (reason) log(reason)
    killTree(vite?.pid)
    killTree(backend?.pid)
    process.exit(code)
  }

  const fail = reason => shutdown(1, `错误：${reason}`)

  process.on('SIGINT', () => shutdown(0, '收到 SIGINT，回收 Vite 与后台进程树'))
  process.on('SIGTERM', () => shutdown(0, '收到 SIGTERM，回收 Vite 与后台进程树'))

  backend = spawn(backendExe, [], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      FW_APP_SESSION_TOKEN: sessionToken,
      FW_APP_DATA_DIR: dataDir,
    },
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  })

  backend.on('error', error => fail(`后台进程启动失败：${errorText(error)}`))
  backend.on('exit', (code, signal) => {
    if (!shuttingDown) fail(`后台进程意外退出（code=${code ?? 'null'} signal=${signal ?? 'null'}）`)
  })

  readline.createInterface({ input: backend.stderr }).on('line', line => {
    process.stderr.write(`[dev-web-harness] backend: ${line}\n`)
  })

  let backendUrl = ''
  readline.createInterface({ input: backend.stdout }).on('line', line => {
    const text = line.trim()
    if (!text) return
    log(`backend: ${text}`)
    if (backendUrl) return
    let frame = null
    try {
      frame = JSON.parse(text)
    } catch {
      return
    }
    if (frame?.type !== 'ready' || typeof frame?.ipc?.url !== 'string') return
    const url = frame.ipc.url
    if (!url.startsWith('ws://127.0.0.1:')) {
      fail(`后台 ready 帧的 ipc.url 未绑定 127.0.0.1：${url}`)
      return
    }
    backendUrl = url
    if (readyTimer) clearTimeout(readyTimer)
    startVite(url)
  })

  readyTimer = setTimeout(() => {
    fail(`等待后台 ready 帧超时（${BACKEND_READY_TIMEOUT_MS}ms）`)
  }, BACKEND_READY_TIMEOUT_MS)

  function startVite(url) {
    if (shuttingDown) return
    log(`后台就绪：${url}；拉起 Vite（127.0.0.1:${webPort}）`)
    vite = spawn(process.execPath, [VITE_BIN, '--host', '127.0.0.1', '--port', String(webPort), '--strictPort'], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        COMMAND_RUNNER_DEV_BACKEND_URL: url,
        COMMAND_RUNNER_DEV_BACKEND_TOKEN: sessionToken,
        COMMAND_RUNNER_DEV_DATA_DIR: dataDir,
      },
      windowsHide: true,
      stdio: ['ignore', 'inherit', 'inherit'],
    })
    vite.on('error', error => fail(`Vite 启动失败：${errorText(error)}`))
    vite.on('exit', (code, signal) => {
      if (!shuttingDown) fail(`Vite 意外退出（code=${code ?? 'null'} signal=${signal ?? 'null'}）`)
    })
  }
}

try {
  main()
} catch (error) {
  process.stderr.write(`[dev-web-harness] 错误：${errorText(error)}\n`)
  process.exitCode = 1
}
