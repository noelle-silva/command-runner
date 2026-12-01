// 正式打包入口：直接在本脚本所在的工作区里构建并打 zip，构建输出与成品全部落在该工作区里被 .gitignore 忽略的 .release-build/。
// 打包前要求工作区干净（git status --porcelain 为空，含未被忽略的未跟踪文件），保证成品对应的是已提交的代码；
// 打包结束后工作区必须回到同样干净的状态，收尾残留一律视为打包失败。
// 依赖（npm / go / cargo）与工具链缓存根都由本脚本自己准备，不读任何外部注入的变量；打包链路与 eucli-cf 无关。
// 只有成功结束时才向 stdout 写一行紧凑 JSON，全部过程日志写 stderr。
import crypto from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

// 打包对象是本脚本所在的工作区：脚本位于 <工作区>/.dev-tools/package/。
const worktreeRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
// 构建输出目录，相对工作区根；必须被工作区的 .gitignore 忽略。
const BUILD_DIR_NAME = '.release-build'
// fw-app.build.json 的来源路径以工作区为基准；CARGO_TARGET_DIR 重定向后，
// src-tauri/target/ 之下的产物改到 release-cargo-target 下解析。
const CARGO_TARGET_PREFIX = 'src-tauri/target/'
const CACHE_DIR_NAME = 'eucli-release-cache'
// 把不干净的工作区改动列给用户时的行数上限。
const STATUS_ENTRY_LIMIT = 40
// 构建链在工作区里留下的中间产物；node_modules 是依赖目录，保留不动。
const WORKTREE_RESIDUE = [
  'dist',
  'dist-app',
  '.tmp',
  path.join('src-tauri', 'target'),
  path.join('src-tauri', 'binaries'),
]

function log(message) {
  process.stderr.write(`[package] ${message}\n`)
}

function fail(message) {
  throw new Error(message)
}

// ---------- 上下文：工作区、构建目录与工具链缓存根 ----------

function gitRun(args, cwd = worktreeRoot) {
  const res = spawnSync('git', ['-C', cwd, ...args], {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    encoding: 'utf8',
  })
  if (res.error) fail(`执行 git ${args.join(' ')} 失败：${res.error.message}`)
  return res
}

// 工具链缓存根由脚本自己推导：同一仓库的所有工作区共享仓库 git 公共目录下的一份缓存，
// 既不会污染工作区，也不会在系统盘另造目录，更不依赖任何外部注入变量。
function resolveCacheRoot() {
  const res = gitRun(['rev-parse', '--path-format=absolute', '--git-common-dir'])
  if (res.status !== 0) fail(`无法定位仓库的 git 公共目录：${res.stderr.trim()}`)
  const commonDir = res.stdout.trim()
  if (!commonDir) fail('无法定位仓库的 git 公共目录：git rev-parse 返回空路径')
  return path.join(commonDir, CACHE_DIR_NAME)
}

function resolveContext() {
  // 检查目录内的一个探针路径：.gitignore 为 CRLF 且含空行时，git 对「目录/」形式的 check-ignore 会误报为已忽略，
  // 对目录内路径的判断才与 git status 一致。
  const ignored = gitRun(['check-ignore', '-q', '--', `${BUILD_DIR_NAME}/.ignore-probe`])
  if (ignored.status !== 0) fail(`${BUILD_DIR_NAME}/ 没有被 .gitignore 忽略：构建输出会污染工作区`)
  const cacheRoot = resolveCacheRoot()
  return {
    worktree: worktreeRoot,
    buildDir: path.join(worktreeRoot, BUILD_DIR_NAME),
    cacheRoot,
    // 每次构建独占一个临时目录（注入 TEMP / TMP）；缓存根里只有它用完即删。
    tempDir: path.join(cacheRoot, 'tmp', `${process.pid}-${Date.now()}`),
  }
}

// ---------- 工作区卫生检查 ----------

function readWorktreeStatus() {
  // --untracked-files=all：未被忽略的未跟踪文件也要逐条列出，而不是折叠成目录名。
  const res = gitRun(['status', '--porcelain', '--untracked-files=all'])
  if (res.status !== 0) fail(`无法读取工作区状态：${res.stderr.trim()}`)
  return res.stdout
    .split('\n')
    .map(line => line.replace(/\s+$/, ''))
    .filter(Boolean)
}

function formatStatusEntries(entries) {
  const shown = entries.slice(0, STATUS_ENTRY_LIMIT)
  const lines = shown.map(entry => `  ${entry}`)
  if (entries.length > shown.length) lines.push(`  …… 另有 ${entries.length - shown.length} 项`)
  return lines.join('\n')
}

// 准入检查：成品只允许由已提交的代码产出，工作区有未提交改动（含未被忽略的未跟踪文件）就拒绝打包。
function assertWorktreeCleanForPackage() {
  const entries = readWorktreeStatus()
  if (entries.length === 0) return
  fail(`工作区不干净，拒绝打包：请先提交或清理下列改动\n${formatStatusEntries(entries)}`)
}

// 收尾检查：打包必须把工作区还原成打包前的状态，残留改动说明清理链路不完整。
function assertWorktreeCleanAfterPackage() {
  const entries = readWorktreeStatus()
  if (entries.length === 0) return
  fail(`打包污染了工作区，收尾清理不完整\n${formatStatusEntries(entries)}`)
}

// ---------- 外部命令 ----------

function cmdQuote(value) {
  const raw = String(value)
  if (!raw) return '""'
  if (!/[\s"^&|<>%]/.test(raw)) return raw
  return `"${raw.replaceAll('%', '%%').replace(/["^]/g, match => `^${match}`)}"`
}

function spawnCmd(command, args, opts = {}) {
  return new Promise((resolve, reject) => {
    let specCommand = command
    let specArgs = args
    if (process.platform === 'win32' && (command === 'npm' || command === 'npx')) {
      specCommand = process.env.ComSpec || 'cmd.exe'
      specArgs = ['/d', '/s', '/c', [`${command}.cmd`, ...args].map(cmdQuote).join(' ')]
    }
    log(`> ${command} ${args.join(' ')}（${opts.cwd || worktreeRoot}）`)
    const child = spawn(specCommand, specArgs, {
      stdio: ['ignore', process.stderr, process.stderr],
      shell: false,
      windowsHide: true,
      ...opts,
    })
    child.on('error', reject)
    child.on('exit', code => {
      if ((code ?? 0) === 0) resolve()
      else reject(new Error(`${command} ${args.join(' ')} 失败（退出码 ${code}）`))
    })
  })
}

// ---------- 工具链环境 ----------

// Tauri 构建必须与外部注入的配置彻底隔离：TAURI_CONFIG 会把 dev productName 写进发布包。
function cleanTauriEnv(baseEnv) {
  const env = { ...baseEnv }
  delete env.TAURI_CONFIG
  delete env.FAST_WINDOW_HOST_PROFILE
  delete env.VITE_FAST_WINDOW_HOST_PROFILE
  for (const key of Object.keys(env)) {
    if (key.startsWith('CARGO_PROFILE_RELEASE_') || key === 'RUSTC_WRAPPER' || key === 'CARGO_INCREMENTAL') {
      delete env[key]
    }
  }
  return env
}

function findSccacheBin(currentPath) {
  const exeName = process.platform === 'win32' ? 'sccache.exe' : 'sccache'
  const separator = process.platform === 'win32' ? ';' : ':'
  for (const dir of String(currentPath || '').split(separator).map(item => item.trim()).filter(Boolean)) {
    const candidate = path.join(dir, exeName)
    if (fs.existsSync(candidate)) return candidate
  }
  return ''
}

// 同一缓存根固定映射到同一个 sccache 端口，避免与其它仓库的 sccache 服务互相干扰。
function sccachePort(cacheRoot) {
  const hash = crypto.createHash('sha256').update(path.resolve(cacheRoot).toLowerCase()).digest()
  return 42300 + (hash.readUInt16BE(0) % 10000)
}

function configureSccache(env, cacheRoot) {
  const bin = findSccacheBin(env.PATH || env.Path)
  if (!bin) return
  const sccacheDir = path.join(cacheRoot, 'sccache')
  fs.mkdirSync(sccacheDir, { recursive: true })
  env.RUSTC_WRAPPER = bin
  env.SCCACHE_DIR = sccacheDir
  env.SCCACHE_SERVER_PORT = String(sccachePort(cacheRoot))
  env.SCCACHE_IDLE_TIMEOUT = '180'
  env.CARGO_INCREMENTAL = '0'
  try {
    spawnSync(bin, ['--start-server'], { env, stdio: 'ignore', windowsHide: true })
  } catch {
    // sccache 服务起不来时构建照常进行，只是少了编译缓存。
  }
}

function findRustLldLink() {
  if (process.platform !== 'win32') return ''
  try {
    const sysroot = execFileSync('rustc', ['--print', 'sysroot'], { encoding: 'utf8' }).trim()
    const tuple = execFileSync('rustc', ['--print', 'host-tuple'], { encoding: 'utf8' }).trim()
    const candidate = path.join(sysroot, 'lib', 'rustlib', tuple, 'bin', 'rust-lld.exe')
    return fs.existsSync(candidate) ? candidate : ''
  } catch {
    return ''
  }
}

function toolchainEnv(cacheRoot, cargoTargetDir, tempDir) {
  // 构建环境必须与外部注入的 Tauri 配置彻底隔离；CARGO_HOME、GOMODCACHE、npm 缓存沿用本机全局配置，
  // 它们跨仓库共享，重定向到仓内只会把同一批包重复下载一遍。
  // TEMP 用本次构建独占的目录，避免并发打包互相删掉对方的临时文件。
  const env = cleanTauriEnv(process.env)
  env.CARGO_TARGET_DIR = cargoTargetDir
  env.GOCACHE = path.join(cacheRoot, 'go-build-cache')
  env.TEMP = tempDir
  env.TMP = tempDir
  configureSccache(env, cacheRoot)
  const lld = findRustLldLink()
  if (lld) env.CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_LINKER = lld
  return env
}

async function ensureCacheLayout(cacheRoot) {
  for (const dir of [
    path.join(cacheRoot, 'node-modules'),
    path.join(cacheRoot, 'go-build-cache'),
    path.join(cacheRoot, 'sccache'),
    path.join(cacheRoot, 'tmp'),
  ]) {
    await fsp.mkdir(dir, { recursive: true })
  }
}

// ---------- 依赖准备 ----------

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex')
}

async function unlinkIfSymlink(targetPath) {
  try {
    if (!fs.lstatSync(targetPath).isSymbolicLink()) return false
    await fsp.unlink(targetPath)
    return true
  } catch (error) {
    if (error?.code === 'ENOENT') return false
    throw error
  }
}

// node_modules 按锁文件哈希存成一份快照，各工作区用目录联接秒级挂载同一份快照。
async function ensureNodeModulesCached(worktree, cacheRoot, env) {
  const lockPath = path.join(worktree, 'package-lock.json')
  if (!fs.existsSync(lockPath)) fail(`缺少依赖锁文件：${lockPath}`)
  const lockHash = sha256File(lockPath)
  const cacheEntry = path.join(cacheRoot, 'node-modules', lockHash)
  const cachedNodeModules = path.join(cacheEntry, 'node_modules')
  const worktreeNodeModules = path.join(worktree, 'node_modules')

  if (process.platform !== 'win32') {
    // 非 Windows 没有目录联接这种零拷贝挂载手段，直接按锁文件就地安装。
    await spawnCmd('npm', ['ci', '--no-audit', '--no-fund'], { cwd: worktree, env })
    return
  }

  if (fs.existsSync(cachedNodeModules)) {
    log(`命中依赖快照 ${lockHash.slice(0, 12)}，秒级挂载 node_modules`)
  } else {
    await fsp.mkdir(cacheEntry, { recursive: true })
    await spawnCmd('npm', ['ci', '--no-audit', '--no-fund'], { cwd: worktree, env })
    try {
      await fsp.rename(worktreeNodeModules, cachedNodeModules)
    } catch (error) {
      // 并发打包时另一个工作区可能刚好写好了同一份快照：直接复用它。
      if (!fs.existsSync(cachedNodeModules)) fail(`无法把 node_modules 收进依赖快照：${error.message}`)
    }
  }
  if (!(await unlinkIfSymlink(worktreeNodeModules))) {
    await fsp.rm(worktreeNodeModules, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
  await fsp.symlink(cachedNodeModules, worktreeNodeModules, 'junction')
}

async function prepareDependencies(ctx, env) {
  await ensureCacheLayout(ctx.cacheRoot)
  await ensureNodeModulesCached(ctx.worktree, ctx.cacheRoot, env)
}

// ---------- 工作区卫生 ----------

function snapshotLineEndingFiles(worktree) {
  const candidates = [path.join(worktree, 'src-tauri', 'Cargo.toml')]
  const schemasDir = path.join(worktree, 'src-tauri', 'gen', 'schemas')
  if (fs.existsSync(schemasDir)) {
    for (const entry of fs.readdirSync(schemasDir)) {
      if (entry.endsWith('.json')) candidates.push(path.join(schemasDir, entry))
    }
  }
  const snapshot = new Map()
  for (const file of candidates) {
    if (fs.existsSync(file)) snapshot.set(file, fs.readFileSync(file))
  }
  return snapshot
}

// 构建工具会把源码文件改写成 LF；内容除换行外完全一致时还原成检出时的字节。
function restoreIdenticalLineEndings(snapshot) {
  for (const [file, original] of snapshot.entries()) {
    if (!fs.existsSync(file)) continue
    const current = fs.readFileSync(file)
    if (current.equals(original)) continue
    if (original.toString('utf8').replaceAll('\r\n', '\n') === current.toString('utf8').replaceAll('\r\n', '\n')) {
      fs.writeFileSync(file, original)
    }
  }
}

async function cleanupWorktreeIntermediates(worktree) {
  for (const rel of WORKTREE_RESIDUE) {
    await fsp.rm(path.join(worktree, rel), { recursive: true, force: true })
  }
  const backendGoDir = path.join(worktree, 'backend-go')
  if (fs.existsSync(backendGoDir)) {
    for (const entry of fs.readdirSync(backendGoDir)) {
      if (entry.endsWith('.exe')) await fsp.rm(path.join(backendGoDir, entry), { force: true })
    }
  }
}

// ---------- 装配与打 zip ----------

async function copyEntry(source, target) {
  const stat = await fsp.stat(source).catch(error => {
    fail(`缺少打包输入 ${source}：${error.message}`)
  })
  if (stat.isDirectory()) {
    await fsp.rm(target, { recursive: true, force: true })
    await fsp.mkdir(path.dirname(target), { recursive: true })
    await fsp.cp(source, target, { recursive: true })
    return
  }
  if (!stat.isFile()) fail(`打包输入不是文件或目录：${source}`)
  await fsp.mkdir(path.dirname(target), { recursive: true })
  await fsp.copyFile(source, target)
}

function resolveMappedSource(appDir, cargoTargetDir, fromRel) {
  const normalized = String(fromRel || '').replaceAll('\\', '/')
  if (normalized.startsWith(CARGO_TARGET_PREFIX)) {
    return path.join(cargoTargetDir, normalized.slice(CARGO_TARGET_PREFIX.length))
  }
  return path.join(appDir, normalized)
}

function moduleUrl(relPath) {
  return new URL(relPath, import.meta.url).href
}

async function loadReleaseToolkit() {
  const [{ loadAppConfig, loadV5AppVersion }, { validateV5AppWindowsExecutableMetadata }, { packZipDirectory }] =
    await Promise.all([
      import(moduleUrl('../../scripts/lib/v5-app-packaging.mjs')),
      import(moduleUrl('../../scripts/lib/v5-app-artifact-validation.mjs')),
      import(moduleUrl('../../scripts/lib/v5-app-zip.mjs')),
    ])
  return { loadAppConfig, loadV5AppVersion, validateV5AppWindowsExecutableMetadata, packZipDirectory }
}

// 运行期应用清单：字段与 v5-app-packaging.mjs 的 buildRuntimeManifest 保持一致。
function buildRuntimeManifest(config, version) {
  return {
    type: config.type,
    id: config.id,
    name: config.name,
    description: config.description,
    version,
    package: {
      windowsExecutable: config.executable,
      icon: config.icon,
    },
    commands: config.commands.map(command => ({ id: command.id, title: command.title })),
  }
}

// 真实 Release 打包：真实 Release 编译 + 按 fw-app.build.json 装配 + 确定性 ZIP。
async function packageRelease(ctx) {
  const releaseCargoTargetDir = path.join(ctx.buildDir, 'release-cargo-target')
  const releaseStageDir = path.join(ctx.buildDir, 'release-stage')
  const releasePackageDir = path.join(releaseStageDir, 'package')
  const releaseOutDir = path.join(ctx.buildDir, 'release-out')

  const env = toolchainEnv(ctx.cacheRoot, releaseCargoTargetDir, ctx.tempDir)
  await fsp.mkdir(releaseCargoTargetDir, { recursive: true })
  await fsp.mkdir(ctx.tempDir, { recursive: true })
  await fsp.mkdir(releasePackageDir, { recursive: true })
  await fsp.mkdir(releaseOutDir, { recursive: true })

  await prepareDependencies(ctx, env)
  await spawnCmd('npm', ['run', 'build:ui'], { cwd: ctx.worktree, env })
  await spawnCmd('cargo', ['build', '--release', '--manifest-path', path.join('src-tauri', 'Cargo.toml')], {
    cwd: ctx.worktree,
    env,
  })

  const { loadAppConfig, loadV5AppVersion, validateV5AppWindowsExecutableMetadata, packZipDirectory } =
    await loadReleaseToolkit()
  const config = await loadAppConfig()
  const version = await loadV5AppVersion(config)

  for (const file of config.profiles.release.files) {
    const source = resolveMappedSource(ctx.worktree, releaseCargoTargetDir, file.from)
    await copyEntry(source, path.join(releasePackageDir, file.to))
  }
  const manifest = buildRuntimeManifest(config, version)
  await fsp.writeFile(path.join(releasePackageDir, 'fw-app.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
  await validateV5AppWindowsExecutableMetadata(config, 'release', path.join(releasePackageDir, config.executable))

  const zipName = `${config.id}-${version}-windows.zip`
  const zipPath = path.join(releaseOutDir, zipName)
  await fsp.rm(zipPath, { force: true })
  packZipDirectory(releasePackageDir, zipPath)

  return {
    appId: config.id,
    version,
    zipName,
    zipPath,
    sha256: sha256File(zipPath),
    sizeBytes: fs.statSync(zipPath).size,
  }
}

// 每次打包都从空的构建目录开始：上一次留下的 zip 与中间产物绝不能混进来。
async function resetBuildDir(buildDir) {
  await fsp.rm(buildDir, { recursive: true, force: true, maxRetries: 3 })
  await fsp.mkdir(buildDir, { recursive: true })
}

// 收尾：构建区只留 release-out/<zipName>，其余中间目录与工作区产物一律清掉。
async function cleanBuildDir(buildDir, keepZipName) {
  if (!fs.existsSync(buildDir)) return
  for (const entry of await fsp.readdir(buildDir)) {
    if (keepZipName && entry === 'release-out') continue
    await fsp.rm(path.join(buildDir, entry), { recursive: true, force: true })
  }
  const releaseOutDir = path.join(buildDir, 'release-out')
  if (!keepZipName || !fs.existsSync(releaseOutDir)) return
  for (const entry of await fsp.readdir(releaseOutDir)) {
    if (entry !== keepZipName) await fsp.rm(path.join(releaseOutDir, entry), { recursive: true, force: true })
  }
}

// 本次构建独占的临时目录（TEMP / TMP）用完即删；缓存根里的 go-build-cache 与 sccache 长期保留。
async function cleanBuildTempDir(tempDir) {
  await fsp.rm(tempDir, { recursive: true, force: true })
}

async function runPackage() {
  const ctx = resolveContext()
  assertWorktreeCleanForPackage()
  const lineSnapshot = snapshotLineEndingFiles(ctx.worktree)
  let result = null
  let failure = null
  try {
    await resetBuildDir(ctx.buildDir)
    result = await packageRelease(ctx)
  } catch (error) {
    failure = error
  }
  try {
    await cleanBuildDir(ctx.buildDir, result?.zipName)
    await cleanBuildTempDir(ctx.tempDir)
    await cleanupWorktreeIntermediates(ctx.worktree)
    restoreIdenticalLineEndings(lineSnapshot)
    assertWorktreeCleanAfterPackage()
  } catch (cleanupError) {
    failure = failure ? new Error(`${failure.message}\n${cleanupError.message}`) : cleanupError
  }
  if (failure) throw failure
  process.stdout.write(`${JSON.stringify(result)}\n`)
}

await runPackage().catch(error => {
  log(`打包失败：${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
})
