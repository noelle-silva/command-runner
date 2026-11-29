import { spawn } from 'node:child_process'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const EPHEMERAL_PACKAGE_PREFIX = '000-ephemeral/pkg-'
const EPHEMERAL_TEST_PREFIX = '000-ephemeral/test-'
const WAIT_MAX_ROUNDS = 6

function cmdQuote(value) {
  const raw = String(value)
  if (!raw) return '""'
  if (!/[\s"^&|<>%]/.test(raw)) return raw
  return `"${raw.replaceAll('%', '%%').replace(/["^]/g, m => `^${m}`)}"`
}

function cfSpec(args) {
  if (process.platform === 'win32') {
    return {
      command: process.env.ComSpec || 'cmd.exe',
      args: ['/d', '/s', '/c', ['eucli-cf.cmd', ...args].map(cmdQuote).join(' ')],
    }
  }
  return { command: 'eucli-cf', args }
}

// stdout 仅在需要解析 JSON 时捕获；stderr 一律实时转发，日志永不污染协议回执。
function runCf(args, cwd, opts = {}) {
  const spec = cfSpec(args)
  return new Promise((resolve, reject) => {
    const child = spawn(spec.command, spec.args, {
      cwd,
      stdio: ['ignore', opts.streamStdout ? 'inherit' : 'pipe', 'inherit'],
      shell: false,
    })
    let stdout = ''
    if (!opts.streamStdout) {
      child.stdout.on('data', chunk => {
        stdout += chunk
      })
    }
    child.on('error', reject)
    child.on('exit', code => resolve({ exitCode: code ?? 0, stdout }))
  })
}

async function cfJson(args, cwd) {
  const { exitCode, stdout } = await runCf(args, cwd)
  const text = stdout.trim()
  let parsed = null
  try {
    parsed = JSON.parse(text)
  } catch {
    parsed = null
  }
  if (exitCode !== 0) {
    const reason = parsed?.reason || text || `eucli-cf ${args.join(' ')} 退出码 ${exitCode}`
    throw new Error(String(reason))
  }
  if (!parsed) throw new Error(`eucli-cf ${args.join(' ')} 输出不是合法 JSON: ${text}`)
  return parsed
}

async function waitJob(jobId, cwd) {
  let job = null
  for (let round = 0; round < WAIT_MAX_ROUNDS; round += 1) {
    const { exitCode, stdout } = await runCf(['wait', jobId, '--timeout', '300'], cwd)
    const text = stdout.trim()
    try {
      job = JSON.parse(text)
    } catch {
      throw new Error(`eucli-cf wait ${jobId} 输出不是合法 JSON（退出码 ${exitCode}）: ${text}`)
    }
    if (job.state !== 'running') break
  }
  if (!job || job.state !== 'succeeded') {
    throw new Error(job?.reason || job?.error || `作业 ${jobId} 未成功（state=${job?.state || 'unknown'}）`)
  }
  return job.result || {}
}

async function retireBranch(branch, cwd) {
  const job = await cfJson(['branch', 'retire', branch], cwd)
  await waitJob(job.id, cwd)
  process.stderr.write(`[cf-ephemeral] retired ${branch}\n`)
}

async function openEphemeralBranch(branch) {
  const job = await cfJson(['branch', 'new', branch], repoRoot)
  return job.id
}

async function awaitBranchWorktree(jobId, branch) {
  const result = await waitJob(jobId, repoRoot)
  const worktree = String(result.worktree || '').trim()
  if (!worktree) throw new Error(`临时分支 ${branch} 未返回工作树路径`)
  if (result.depsStatus === 'failed') {
    throw new Error(`临时分支 ${branch} 依赖准备失败（depsStatus=failed）`)
  }
  return worktree
}

async function retireCreatedBranch(branch) {
  await retireBranch(branch, repoRoot)
}

async function cmdPackage() {
  const branch = `${EPHEMERAL_PACKAGE_PREFIX}${Date.now().toString(36)}-${process.pid}`
  const jobId = await openEphemeralBranch(branch)
  try {
    const worktree = await awaitBranchWorktree(jobId, branch)
    const { exitCode, stdout } = await runCf(
      ['exec', '--branch', branch, '--', 'node', '.dev-tools/cf-adapter/index.mjs', 'package'],
      worktree,
    )
    if (exitCode !== 0) throw new Error(`临时分支 ${branch} 执行 package 失败（退出码 ${exitCode}）`)
    const text = stdout.trim()
    let parsed = null
    try {
      parsed = JSON.parse(text)
    } catch {
      parsed = null
    }
    if (!parsed) throw new Error(`临时分支 ${branch} 的 package 输出不是合法 JSON: ${text}`)
    if (!parsed.zipPath) throw new Error(`临时分支 ${branch} 的 package 输出缺少 zipPath`)
    process.stdout.write(`${JSON.stringify({ ...parsed, branch })}\n`)
  } catch (error) {
    await retireCreatedBranch(branch).catch(retireError => {
      error.message = `${error.message}\n[cf-ephemeral] 退役临时分支 ${branch} 失败: ${retireError.message}`
    })
    throw error
  }
}

async function cmdPackageCleanup() {
  const targetBranch = String(process.argv[3] || '').trim()
  const retired = []
  if (targetBranch) {
    if (!targetBranch.startsWith(EPHEMERAL_PACKAGE_PREFIX)) {
      throw new Error(`拒绝退役非临时打包分支: ${targetBranch}`)
    }
    await retireBranch(targetBranch, repoRoot)
    retired.push(targetBranch)
  } else {
    const status = await cfJson(['status'], repoRoot)
    for (const item of Array.isArray(status.branches) ? status.branches : []) {
      const name = String(item?.name || '')
      if (!name.startsWith(EPHEMERAL_PACKAGE_PREFIX)) continue
      await retireBranch(name, repoRoot)
      retired.push(name)
    }
  }
  process.stdout.write(`${JSON.stringify({ status: 'ok', retired })}\n`)
}

async function cmdTest() {
  const branch = `${EPHEMERAL_TEST_PREFIX}${Date.now().toString(36)}-${process.pid}`
  const jobId = await openEphemeralBranch(branch)
  let exitCode = 1
  try {
    const worktree = await awaitBranchWorktree(jobId, branch)
    const result = await runCf(['exec', '--branch', branch, '--', 'npm', 'run', 'test'], worktree, {
      streamStdout: true,
    })
    exitCode = result.exitCode
  } finally {
    await retireCreatedBranch(branch)
  }
  process.exitCode = exitCode
}

async function main() {
  const sub = process.argv[2]
  switch (sub) {
    case 'package':
      await cmdPackage()
      break
    case 'package-cleanup':
      await cmdPackageCleanup()
      break
    case 'test':
      await cmdTest()
      break
    default:
      throw new Error(`未知子命令: ${sub || '(空)'}`)
  }
}

main().catch(error => {
  process.stderr.write(`[cf-ephemeral] ${error?.message || error}\n`)
  process.exitCode = 1
})
