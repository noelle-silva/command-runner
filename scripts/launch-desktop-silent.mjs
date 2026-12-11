#!/usr/bin/env node
// launch-desktop-silent：完整静默实机档的托管入口。
//
// 由 eucli-inst 租约拉起：把源应用包完整复制到租约临时目录，在副本旁用
// JSON.stringify 写出合法的 launch.local.json，再以 --fw-launched --fw-action hide
// 静默启动真实 Tauri 客户端，并通过 WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS 打开
// WebView2 远程调试端口。绝不改动源应用目录。
// 收到信号或子进程意外退出时，按进程树彻底回收，绝不留下孤儿进程。

import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'

const DESKTOP_EXE_NAME = 'command-runner.exe'

class LauncherError extends Error {
  constructor(message) {
    super(message)
    this.name = 'LauncherError'
  }
}

function log(message) {
  process.stdout.write(`[launch-desktop-silent] ${message}\n`)
}

function errorText(error) {
  return String(error?.message || error || '未知错误')
}

function requireEnv(name) {
  const value = String(process.env[name] || '').trim()
  if (!value) throw new LauncherError(`缺少必需环境变量 ${name}`)
  return value
}

function parsePort(name) {
  const raw = requireEnv(name)
  const port = Number(raw)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new LauncherError(`环境变量 ${name} 不是合法端口：${raw}`)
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

function assertDirectory(dirPath, label) {
  let stats = null
  try {
    stats = fs.statSync(dirPath)
  } catch {
    stats = null
  }
  if (!stats || !stats.isDirectory()) throw new LauncherError(`${label}不存在或不是目录：${dirPath}`)
}

function main() {
  const appDir = path.resolve(requireEnv('COMMAND_RUNNER_SILENT_APP_DIR'))
  const tempDir = path.resolve(requireEnv('COMMAND_RUNNER_SILENT_TEMP_DIR'))
  const cdpPort = parsePort('COMMAND_RUNNER_SILENT_CDP_PORT')
  const instance = requireEnv('COMMAND_RUNNER_SILENT_INSTANCE')
  const dataDir = path.resolve(requireEnv('COMMAND_RUNNER_SILENT_DATA_DIR'))

  assertDirectory(appDir, '源应用目录')
  assertDirectory(tempDir, '租约临时目录')
  assertDirectory(dataDir, '租约数据目录')

  const runDir = path.join(tempDir, 'app')
  fs.rmSync(runDir, { recursive: true, force: true })
  fs.cpSync(appDir, runDir, { recursive: true })
  log(`应用副本已就绪：${runDir}`)

  const exePath = path.join(runDir, DESKTOP_EXE_NAME)
  if (!fs.existsSync(exePath)) throw new LauncherError(`应用副本缺少 ${DESKTOP_EXE_NAME}：${exePath}`)

  const launchConfigPath = path.join(runDir, 'launch.local.json')
  fs.writeFileSync(launchConfigPath, JSON.stringify({ instance, dataDir }, null, 2))
  log(`已写入启动配置：${launchConfigPath}`)

  let child = null
  let shuttingDown = false

  const shutdown = (code, reason) => {
    if (shuttingDown) return
    shuttingDown = true
    if (reason) log(reason)
    killTree(child?.pid)
    process.exit(code)
  }

  const fail = reason => shutdown(1, `错误：${reason}`)

  process.on('SIGINT', () => shutdown(0, '收到 SIGINT，回收桌面进程树'))
  process.on('SIGTERM', () => shutdown(0, '收到 SIGTERM，回收桌面进程树'))

  child = spawn(exePath, ['--fw-launched', '--fw-action', 'hide'], {
    cwd: runDir,
    env: {
      ...process.env,
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${cdpPort}`,
    },
    windowsHide: true,
    stdio: ['ignore', 'inherit', 'inherit'],
  })

  child.on('error', error => fail(`桌面进程启动失败：${errorText(error)}`))
  child.on('exit', (code, signal) => {
    if (!shuttingDown) fail(`桌面进程意外退出（code=${code ?? 'null'} signal=${signal ?? 'null'}）`)
  })

  log(`桌面客户端已静默启动（pid=${child.pid}，cdp=${cdpPort}，instance=${instance}）`)
}

try {
  main()
} catch (error) {
  process.stderr.write(`[launch-desktop-silent] 错误：${errorText(error)}\n`)
  process.exitCode = 1
}
