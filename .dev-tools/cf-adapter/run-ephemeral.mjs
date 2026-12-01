// 打包编排：用 eucli-cf 开 000-ephemeral/pkg-* 临时分支，在它的工作树里直接运行 package.mjs 做正式打包；
// 失败立即退役临时分支，成功暂不退役（成品在临时工作树里），等上层发布流程结束后用 package-cleanup
// 统一退役，成品随工作树一并清理。CF 在这里只负责开分支与退役。
//
// 本脚本可能从仓库根或子目录被 eucli-run 调用，因此基于自身位置定位仓库根，
// 并始终在仓库根执行 eucli-cf（由它按当前目录自动识别开发空间，不硬编码任何绝对路径）。
import { spawn } from 'node:child_process'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const PACKAGE_SCRIPT = '.dev-tools/cf-adapter/package.mjs'
const PACKAGE_PREFIX = '000-ephemeral/pkg-'
const TEST_PREFIX = '000-ephemeral/test-'

function log(message) {
  process.stderr.write(`[run-ephemeral] ${message}\n`)
}

function fail(message) {
  throw new Error(message)
}

function cmdQuote(value) {
  const raw = String(value)
  if (!raw) return '""'
  if (!/[\s"^&|<>%]/.test(raw)) return raw
  return `"${raw.replaceAll('%', '%%').replace(/["^]/g, match => `^${match}`)}"`
}

// Windows 上 eucli-cf 与 npm 都是 .cmd 垫片，经 cmd.exe /d /s /c 调用，避免 spawn ENOENT。
function winShimSpec(command, args) {
  return {
    command: process.env.ComSpec || 'cmd.exe',
    args: ['/d', '/s', '/c', [`${command}.cmd`, ...args].map(cmdQuote).join(' ')],
  }
}

function spawnStream(command, args, { cwd = repoRoot, captureStdout = false } = {}) {
  const spec = process.platform === 'win32' && (command === 'eucli-cf' || command === 'npm')
    ? winShimSpec(command, args)
    : { command, args }
  log(`> ${command} ${args.join(' ')}（${cwd}）`)
  return new Promise((resolve, reject) => {
    const child = spawn(spec.command, spec.args, {
      cwd,
      stdio: ['ignore', captureStdout ? 'pipe' : 'inherit', 'inherit'],
      windowsHide: true,
      shell: false,
    })
    let stdout = ''
    if (captureStdout) {
      child.stdout.setEncoding('utf8')
      child.stdout.on('data', chunk => { stdout += chunk })
    }
    child.on('error', reject)
    child.on('close', code => resolve({ code: code ?? -1, stdout }))
  })
}

function parseJsonOutput(text, label) {
  const trimmed = String(text || '').trim()
  if (!trimmed) fail(`${label} 没有输出 JSON`)
  try {
    return JSON.parse(trimmed)
  } catch (error) {
    fail(`${label} 的输出不是合法 JSON：${error.message}`)
  }
}

// runCf 执行 eucli-cf 并要求成功，返回解析后的 JSON 结果；失败时带上服务器给出的原因。
async function runCf(args) {
  const out = await spawnStream('eucli-cf', args, { captureStdout: true })
  const label = `eucli-cf ${args.join(' ')}`
  const result = parseJsonOutput(out.stdout, label)
  if (out.code !== 0) fail(`${label} 失败：${result.reason || `退出码 ${out.code}`}`)
  return result
}

async function retireBranch(branch) {
  await runCf(['branch', 'retire', branch])
  log(`已退役临时分支 ${branch}`)
}

async function listEphemeralBranches(prefix) {
  const status = await runCf(['status'])
  const branches = Array.isArray(status.branches) ? status.branches : []
  return branches.map(entry => String(entry?.name || '')).filter(name => name.startsWith(prefix))
}

function newBranchName(prefix) {
  return `${prefix}${Date.now().toString(36)}-${process.pid}`
}

// openEphemeralBranch 开临时分支并返回它的工作树路径；开分支失败时不会留下任何东西。
async function openEphemeralBranch(prefix) {
  const branch = newBranchName(prefix)
  const opened = await runCf(['branch', 'new', branch])
  const worktree = String(opened.worktree || '').trim()
  if (!worktree) fail(`开临时分支 ${branch} 的结果里没有工作树路径`)
  log(`临时分支 ${branch} 就绪：${worktree}`)
  return { branch, worktree }
}

async function packageViaEphemeralBranch() {
  const { branch, worktree } = await openEphemeralBranch(PACKAGE_PREFIX)
  let result
  try {
    const out = await spawnStream(process.execPath, [PACKAGE_SCRIPT], { cwd: worktree, captureStdout: true })
    if (out.code !== 0) fail(`临时分支内打包失败（退出码 ${out.code}）`)
    result = parseJsonOutput(out.stdout, 'package.mjs')
  } catch (error) {
    try {
      await retireBranch(branch)
    } catch (retireError) {
      fail(`${error.message}\n且退役临时分支失败：${retireError.message}`)
    }
    throw error
  }
  process.stdout.write(`${JSON.stringify({ ...result, branch })}\n`)
}

async function packageCleanup(args) {
  const positional = args.filter(arg => arg !== '--')
  if (positional.length > 1) fail(`package-cleanup 最多接受一个分支名：${positional.join(' ')}`)
  const targets = positional.length > 0 ? positional : await listEphemeralBranches(PACKAGE_PREFIX)
  for (const branch of targets) {
    if (!branch.startsWith(PACKAGE_PREFIX)) fail(`package-cleanup 只允许退役 ${PACKAGE_PREFIX}* 临时分支：${branch}`)
    await retireBranch(branch)
  }
  process.stdout.write(`${JSON.stringify({ status: 'ok', retired: targets })}\n`)
}

// test 在临时分支的干净工作树里跑仓库自己的测试脚本，跑完无条件退役该分支。
async function testViaEphemeralBranch() {
  const { branch, worktree } = await openEphemeralBranch(TEST_PREFIX)
  let exitCode = 1
  try {
    const out = await spawnStream('npm', ['run', 'test'], { cwd: worktree })
    exitCode = out.code
  } finally {
    await retireBranch(branch)
  }
  process.exitCode = exitCode
}

async function main() {
  const [subcommand, ...rest] = process.argv.slice(2)
  switch (subcommand) {
    case 'package':
      await packageViaEphemeralBranch()
      return
    case 'package-cleanup':
      await packageCleanup(rest)
      return
    case 'test':
      await testViaEphemeralBranch()
      return
    default:
      fail(`用法：node .dev-tools/cf-adapter/run-ephemeral.mjs <package|package-cleanup [分支]|test>`)
  }
}

await main().catch(error => {
  log(`失败：${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
})
