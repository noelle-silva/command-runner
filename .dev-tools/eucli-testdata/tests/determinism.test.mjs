import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { DATA_FILES } from '../engine/domain-io.mjs'
import {
  assertSnapshotsEqual,
  createTempRoot,
  expectedBaseTimeISO,
  generateAppend,
  generateFresh,
  readJsonFile,
  snapshotTree,
} from './test-helpers.mjs'

const CUSTOM_SPEC = {
  repos: [{ name: '确定性注入仓库', path: 'workspaces/deterministic-injected' }],
  commands: [{ repo: '确定性注入仓库', name: '确定性注入命令', script: 'echo deterministic' }],
  settings: { defaultCountdownSeconds: 17 },
}

test('相同参数在两个独立目录生成逐字节一致的演示态产物', (t) => {
  const tempRoot = createTempRoot(t)
  const left = path.join(tempRoot, 'left')
  const right = path.join(tempRoot, 'right')

  generateFresh(left, { preset: 'showcase', seed: 20261211 })
  generateFresh(right, { preset: 'showcase', seed: 20261211 })

  assertSnapshotsEqual(assert, snapshotTree(left), snapshotTree(right))
})

test('相同参数下 fresh + append 序列也逐字节一致', (t) => {
  const tempRoot = createTempRoot(t)
  const left = path.join(tempRoot, 'left')
  const right = path.join(tempRoot, 'right')

  for (const outDir of [left, right]) {
    generateFresh(outDir, { preset: 'stress-runner', seed: 424242, scale: 2 })
    generateAppend(outDir, {
      topics: ['custom-inject'],
      customSpecRaw: JSON.stringify(CUSTOM_SPEC),
      seed: 424242,
    })
  }

  assertSnapshotsEqual(assert, snapshotTree(left), snapshotTree(right))
})

test('不同种子改变由 PRNG 派生的批量产物', (t) => {
  const tempRoot = createTempRoot(t)
  const left = path.join(tempRoot, 'left')
  const right = path.join(tempRoot, 'right')

  generateFresh(left, { topics: ['bulk-commands'], seed: 1, scale: 2 })
  generateFresh(right, { topics: ['bulk-commands'], seed: 2, scale: 2 })

  const leftRepos = fs.readFileSync(path.join(left, DATA_FILES.repos))
  const rightRepos = fs.readFileSync(path.join(right, DATA_FILES.repos))
  assert.ok(!leftRepos.equals(rightRepos), '不同 seed 必须产生不同的批量仓库内容')
})

test('批次基准时间只由批次序号派生，绝不读取系统时钟', (t) => {
  const tempRoot = createTempRoot(t)
  const outDir = path.join(tempRoot, 'data')

  generateFresh(outDir, { preset: 'showcase' })
  let repos = readJsonFile(path.join(outDir, DATA_FILES.repos))
  assert.equal(repos.repos[0].createdAt, expectedBaseTimeISO(1))

  generateAppend(outDir, { topics: ['workspace-showcase'] })
  repos = readJsonFile(path.join(outDir, DATA_FILES.repos))
  const appended = repos.repos.filter((repo) => repo.id.includes('-b002-'))
  assert.ok(appended.length > 0, 'append 批次必须写入新仓库')
  for (const repo of appended) {
    assert.equal(repo.createdAt, expectedBaseTimeISO(2))
  }
})
