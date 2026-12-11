import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { DATA_FILES } from '../engine/domain-io.mjs'
import { clean } from '../engine/lifecycle.mjs'
import { MANIFEST_FILE, MANIFEST_TOOL, manifestPath } from '../engine/manifest.mjs'
import {
  createTempRoot,
  generate,
  generateAppend,
  generateFresh,
  readJsonFile,
  REPO_ROOT,
  snapshotTree,
} from './test-helpers.mjs'

const CUSTOM_SPEC = {
  repos: [{ name: '生命周期注入仓库', path: 'workspaces/lifecycle-injected' }],
  collections: [{ repo: '生命周期注入仓库', name: '生命周期注入分组' }],
  commands: [{
    repo: '生命周期注入仓库',
    name: '生命周期注入命令',
    script: 'echo lifecycle',
    parent: '生命周期注入分组',
  }],
  settings: {
    defaultCountdownSeconds: 17,
    customShells: [{ name: '生命周期注入终端', exePath: 'tools/lifecycle-shell', argsTemplate: '/c {command}' }],
  },
}

function assertBaseFiles(outDir) {
  for (const fileName of Object.values(DATA_FILES)) {
    assert.ok(fs.existsSync(path.join(outDir, fileName)), `缺少数据文件：${fileName}`)
  }
}

test('完整生命周期：fresh → append → reset → clean', (t) => {
  const tempRoot = createTempRoot(t)
  const outDir = path.join(tempRoot, 'data')

  const fresh = generateFresh(outDir, { preset: 'fresh-empty' })
  assert.equal(fresh.mode, 'fresh')
  assert.equal(fresh.batchPrefix, 'b001')
  assertBaseFiles(outDir)
  const firstManifest = readJsonFile(manifestPath(outDir))
  assert.equal(firstManifest.tool, MANIFEST_TOOL)
  assert.equal(firstManifest.batches.length, 1)

  const beforeAppend = new Map(
    Object.values(DATA_FILES).map((fileName) => [fileName, fs.readFileSync(path.join(outDir, fileName))]),
  )
  const append = generateAppend(outDir, { preset: 'fresh-empty' })
  assert.equal(append.batchPrefix, 'b002')
  assert.equal(append.reused, true)
  for (const [fileName, bytes] of beforeAppend) {
    assert.ok(
      fs.readFileSync(path.join(outDir, fileName)).equals(bytes),
      `append 的 base 不得覆盖已有文件：${fileName}`,
    )
  }
  const appendedManifest = readJsonFile(manifestPath(outDir))
  assert.deepEqual(appendedManifest.batches.map((batch) => batch.batchIndex), [1, 2])

  const reset = generate({ outDir, root: REPO_ROOT, mode: 'reset', preset: 'fresh-empty' })
  assert.equal(reset.batchPrefix, 'b001')
  const resetManifest = readJsonFile(manifestPath(outDir))
  assert.equal(resetManifest.batches.length, 1)
  assert.equal(resetManifest.batches[0].mode, 'reset')

  const cleaned = clean({ outDir, root: REPO_ROOT })
  assert.equal(cleaned.ok, true)
  assert.equal(cleaned.removed, true)
  assert.equal(fs.existsSync(outDir), false)
})

test('fresh 只接受不存在或空目录，reset 与 clean 拒绝外来目录', (t) => {
  const tempRoot = createTempRoot(t)
  const nonEmpty = path.join(tempRoot, 'non-empty')
  fs.mkdirSync(nonEmpty)
  fs.writeFileSync(path.join(nonEmpty, 'ordinary.txt'), 'ordinary\n')

  assert.throws(() => generateFresh(nonEmpty, { preset: 'fresh-empty' }), /输出目录非空/u)
  assert.throws(
    () => generate({ outDir: nonEmpty, root: REPO_ROOT, mode: 'reset', preset: 'fresh-empty' }),
    /没有本工具合法清单，拒绝 --reset/u,
  )
  assert.throws(() => clean({ outDir: nonEmpty, root: REPO_ROOT }), /缺少本工具清单，拒绝删除/u)
  assert.equal(fs.existsSync(path.join(nonEmpty, 'ordinary.txt')), true)

  const missing = path.join(tempRoot, 'missing')
  assert.throws(() => generateAppend(missing, { preset: 'fresh-empty' }), /--append 需要已存在的生成器目录/u)
  assert.throws(() => clean({ outDir: missing, root: REPO_ROOT }), /目标目录不存在/u)
})

test('损坏清单与版本不匹配的清单都被显式拒绝', (t) => {
  const tempRoot = createTempRoot(t)
  const outDir = path.join(tempRoot, 'data')
  generateFresh(outDir, { preset: 'fresh-empty' })

  const manifestFile = manifestPath(outDir)
  const original = readJsonFile(manifestFile)
  const mismatched = { ...original, dataVersion: original.dataVersion + 1 }
  fs.writeFileSync(manifestFile, `${JSON.stringify(mismatched, null, 2)}\n`)
  assert.throws(() => generateAppend(outDir, { preset: 'fresh-empty' }), /dataVersion=\d+ 与当前仓库 dataVersion=\d+ 不一致/u)

  const mismatchedSchema = { ...original, dataSchemaVersion: original.dataSchemaVersion + 1 }
  fs.writeFileSync(manifestFile, `${JSON.stringify(mismatchedSchema, null, 2)}\n`)
  assert.throws(() => generateAppend(outDir, { preset: 'fresh-empty' }), /dataSchemaVersion=\d+ 与当前仓库/u)

  fs.writeFileSync(manifestFile, '{\n  "tool": \n')
  assert.throws(() => generateAppend(outDir, { preset: 'fresh-empty' }), /清单不是合法 JSON/u)
  assert.throws(
    () => generate({ outDir, root: REPO_ROOT, mode: 'reset', preset: 'fresh-empty' }),
    /清单不是合法 JSON/u,
  )
  assert.throws(() => clean({ outDir, root: REPO_ROOT }), /清单不是合法 JSON/u)
})

test('fresh 失败自动回滚：新建目录被删除，原有空目录恢复为空', (t) => {
  const tempRoot = createTempRoot(t)
  const newDir = path.join(tempRoot, 'new-dir')
  assert.throws(
    () => generateFresh(newDir, { topics: ['custom-inject'] }),
    /custom-inject 需要 JSON 规格/u,
  )
  assert.equal(fs.existsSync(newDir), false)

  const emptyDir = path.join(tempRoot, 'empty-dir')
  fs.mkdirSync(emptyDir)
  assert.throws(
    () => generateFresh(emptyDir, { topics: ['custom-inject'] }),
    /custom-inject 需要 JSON 规格/u,
  )
  assert.equal(fs.existsSync(emptyDir), true)
  assert.deepEqual(fs.readdirSync(emptyDir), [])
})

test('standaloneRaw 主题禁止 --append 与常规主题混跑', (t) => {
  const tempRoot = createTempRoot(t)
  const outDir = path.join(tempRoot, 'legacy')
  generateFresh(outDir, { topics: ['corrupt-and-legacy'] })

  assert.throws(
    () => generateAppend(outDir, { topics: ['corrupt-and-legacy'] }),
    /standaloneRaw 主题.*不支持 --append/u,
  )
  assert.throws(
    () => generate({ outDir: path.join(tempRoot, 'mixed'), root: REPO_ROOT, mode: 'fresh', topics: ['corrupt-and-legacy', 'custom-inject'] }),
    /禁止与常规主题/u,
  )
})

test('append 重复注入同名自定义实体时去重安全共存', (t) => {
  const tempRoot = createTempRoot(t)
  const outDir = path.join(tempRoot, 'data')
  generateFresh(outDir, { preset: 'showcase' })

  const first = generateAppend(outDir, {
    topics: ['custom-inject'],
    customSpecRaw: JSON.stringify(CUSTOM_SPEC),
  })
  assert.equal(first.counts['custom-inject'].reposAdded, 1)
  assert.equal(first.counts['custom-inject'].commandsAdded, 1)

  const second = generateAppend(outDir, {
    topics: ['custom-inject'],
    customSpecRaw: JSON.stringify(CUSTOM_SPEC),
  })
  assert.equal(second.batchPrefix, 'b003')
  assert.equal(second.counts['custom-inject'].reposAdded, 0)
  assert.equal(second.counts['custom-inject'].reposReused, 1)
  assert.equal(second.counts['custom-inject'].commandsAdded, 0)
  assert.equal(second.counts['custom-inject'].commandsReused, 1)
  assert.equal(second.counts['custom-inject'].collectionsReused, 1)
  assert.equal(second.counts['custom-inject'].customShellsAdded, 0)

  const repos = readJsonFile(path.join(outDir, DATA_FILES.repos))
  const commands = readJsonFile(path.join(outDir, DATA_FILES.commands))
  const settings = readJsonFile(path.join(outDir, DATA_FILES.settings))
  assert.equal(repos.repos.length, 4)
  assert.equal(commands.commands.length, 7)
  assert.equal(settings.customShells.length, 2)
})

test('reset 允许清空带合法清单的生成器目录，且不产生残留批次', (t) => {
  const tempRoot = createTempRoot(t)
  const outDir = path.join(tempRoot, 'data')
  generateFresh(outDir, { preset: 'showcase' })
  generateAppend(outDir, { topics: ['custom-inject'], customSpecRaw: JSON.stringify(CUSTOM_SPEC) })

  const reset = generate({ outDir, root: REPO_ROOT, mode: 'reset', preset: 'showcase' })
  assert.equal(reset.batchIndex, 1)
  const manifest = readJsonFile(manifestPath(outDir))
  assert.equal(manifest.batches.length, 1)
  const repos = readJsonFile(path.join(outDir, DATA_FILES.repos))
  assert.equal(repos.repos.length, 3)

  const snapshot = snapshotTree(outDir)
  assert.ok(snapshot.has(MANIFEST_FILE))
})
