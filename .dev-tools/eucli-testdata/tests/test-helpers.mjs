import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import '../topics/base.mjs'
import '../topics/bulk-commands.mjs'
import '../topics/corrupt-and-legacy.mjs'
import '../topics/custom-inject.mjs'
import '../topics/workspace-showcase.mjs'
import '../presets.mjs'
import { generate } from '../engine/runner.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
export const REPO_ROOT = path.resolve(HERE, '..', '..', '..')
export const CLI_PATH = path.join(REPO_ROOT, '.dev-tools', 'eucli-testdata', 'cli.mjs')

export function createTempRoot(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'command-runner-testdata-'))
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true })
  })
  return dir
}

export function generateFresh(outDir, options = {}) {
  return generate({ outDir, root: REPO_ROOT, mode: 'fresh', ...options })
}

export function generateAppend(outDir, options = {}) {
  return generate({ outDir, root: REPO_ROOT, mode: 'append', ...options })
}

export function readJsonFile(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'))
}

export function listFilesRecursive(rootDir) {
  const files = []
  function walk(current) {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const absolute = path.join(current, entry.name)
      if (entry.isDirectory()) {
        walk(absolute)
      } else {
        files.push(path.relative(rootDir, absolute).split(path.sep).join('/'))
      }
    }
  }
  walk(rootDir)
  return files.sort()
}

export function snapshotTree(rootDir) {
  const snapshot = new Map()
  for (const relativePath of listFilesRecursive(rootDir)) {
    snapshot.set(relativePath, fs.readFileSync(path.join(rootDir, relativePath)))
  }
  return snapshot
}

export function assertSnapshotsEqual(assert, left, right) {
  assert.deepEqual([...left.keys()], [...right.keys()], '两个目录的文件清单必须一致')
  for (const [relativePath, leftBytes] of left) {
    const rightBytes = right.get(relativePath)
    assert.ok(
      leftBytes.equals(rightBytes),
      `文件必须逐字节一致：${relativePath}\n左：${leftBytes.toString('utf8')}\n右：${rightBytes.toString('utf8')}`,
    )
  }
}

export function expectedBaseTimeISO(batchIndex) {
  return new Date(Date.UTC(2026, 0, 1) + batchIndex * 86400000).toISOString()
}

export { generate }
