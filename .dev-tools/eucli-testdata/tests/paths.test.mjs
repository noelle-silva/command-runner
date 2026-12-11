import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  findRepoRoot,
  loadDataContractVersion,
  resolveSafeOutDir,
} from '../engine/paths.mjs'
import { createTempRoot, REPO_ROOT } from './test-helpers.mjs'

function normalizeForCompare(targetPath) {
  const resolved = path.resolve(targetPath)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

test('loadDataContractVersion 从真实源码与伪造契约文件动态解析版本', (t) => {
  const realVersion = loadDataContractVersion(REPO_ROOT)
  assert.ok(Number.isSafeInteger(realVersion.schemaVersion) && realVersion.schemaVersion > 0)
  assert.ok(Number.isSafeInteger(realVersion.dataVersion) && realVersion.dataVersion > 0)

  const fakeRoot = createTempRoot(t)
  fs.writeFileSync(path.join(fakeRoot, 'fw-app.json'), '{}\n')
  fs.mkdirSync(path.join(fakeRoot, 'backend-go'))
  fs.writeFileSync(
    path.join(fakeRoot, 'backend-go', 'domain.go'),
    'package main\n\nconst (\n\tdataSchemaVersion = 7\n\tdataVersion       = 9\n)\n',
  )
  assert.deepEqual(loadDataContractVersion(fakeRoot), { schemaVersion: 7, dataVersion: 9 })
  assert.equal(findRepoRoot(fakeRoot), fs.realpathSync.native(fakeRoot))

  fs.writeFileSync(
    path.join(fakeRoot, 'backend-go', 'domain.go'),
    'package main\n\nconst (\n\tSCHEMA_VERSION = 3\n\tDATA_VERSION   = 4\n)\n',
  )
  assert.deepEqual(loadDataContractVersion(fakeRoot), { schemaVersion: 3, dataVersion: 4 })

  fs.writeFileSync(
    path.join(fakeRoot, 'backend-go', 'domain.go'),
    'package main\n\nconst dataVersion = 1\n',
  )
  assert.throws(() => loadDataContractVersion(fakeRoot), /未找到 schemaVersion 常量/u)
})

test('findRepoRoot 拒绝不存在与缺失仓库标识的起点', (t) => {
  const tempRoot = createTempRoot(t)
  assert.throws(() => findRepoRoot(path.join(tempRoot, 'missing')), /起点不存在/u)
  assert.throws(() => findRepoRoot(tempRoot), /无法从/u)
})

test('resolveSafeOutDir 拒绝仓库根、仓库内路径、上级目录、当前目录、主目录与文件系统根', () => {
  // 测试进程的工作目录就是仓库根时，守卫会先报告「当前工作目录」；两者都属于拒绝。
  assert.throws(() => resolveSafeOutDir(REPO_ROOT, REPO_ROOT), /仓库根目录|当前工作目录/u)
  assert.throws(
    () => resolveSafeOutDir(path.join(REPO_ROOT, '.dev-tools', 'testdata-tmp'), REPO_ROOT),
    /位于仓库根目录内/u,
  )
  assert.throws(() => resolveSafeOutDir(path.dirname(REPO_ROOT), REPO_ROOT), /上级目录/u)
  assert.throws(() => resolveSafeOutDir(process.cwd(), REPO_ROOT), /当前工作目录/u)
  assert.throws(() => resolveSafeOutDir(os.homedir(), REPO_ROOT), /当前用户主目录/u)
  assert.throws(() => resolveSafeOutDir(path.parse(REPO_ROOT).root, REPO_ROOT), /文件系统根目录/u)
  assert.throws(() => resolveSafeOutDir('', REPO_ROOT), /输出目录不能为空/u)
  assert.throws(() => resolveSafeOutDir(path.join(os.tmpdir(), 'x'), ''), /仓库根必须是非空路径/u)
})

test('resolveSafeOutDir 接受仓库外目录并拒绝已存在的普通文件', (t) => {
  const tempRoot = createTempRoot(t)
  const accepted = path.join(tempRoot, 'not-created-yet')
  assert.equal(normalizeForCompare(resolveSafeOutDir(accepted, REPO_ROOT)), normalizeForCompare(accepted))

  const filePath = path.join(tempRoot, 'ordinary-file.txt')
  fs.writeFileSync(filePath, 'ordinary\n')
  assert.throws(() => resolveSafeOutDir(filePath, REPO_ROOT), /已存在且不是目录/u)
})

test('resolveSafeOutDir 先消解已存在祖先目录的符号链接', (t) => {
  const tempRoot = createTempRoot(t)
  const linkPath = path.join(tempRoot, 'repo-link')
  try {
    fs.symlinkSync(REPO_ROOT, linkPath, process.platform === 'win32' ? 'junction' : 'dir')
  } catch (error) {
    t.skip(`当前环境无法创建目录符号链接：${error.message}`)
    return
  }
  assert.throws(() => resolveSafeOutDir(linkPath, REPO_ROOT), /仓库根目录|当前工作目录/u)
  assert.throws(
    () => resolveSafeOutDir(path.join(linkPath, '.dev-tools', 'nested'), REPO_ROOT),
    /位于仓库根目录内/u,
  )
})
