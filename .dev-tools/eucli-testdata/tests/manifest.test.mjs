import assert from 'node:assert/strict'
import test from 'node:test'
import {
  MANIFEST_TOOL,
  createManifest,
  formatBatchPrefix,
  validateManifest,
} from '../engine/manifest.mjs'

function validBatch(overrides = {}) {
  return {
    batchIndex: 1,
    batchPrefix: 'b001',
    mode: 'fresh',
    seed: 20261211,
    preset: 'showcase',
    topics: ['base', 'workspace-showcase'],
    counts: { base: { meta: 1 } },
    ...overrides,
  }
}

test('合法清单通过校验，批次前缀按三位补零', () => {
  const manifest = createManifest({ dataSchemaVersion: 1, dataVersion: 2 })
  manifest.batches.push(validBatch())
  assert.equal(validateManifest(manifest), true)
  assert.equal(formatBatchPrefix(1), 'b001')
  assert.equal(formatBatchPrefix(42), 'b042')
  assert.equal(manifest.tool, MANIFEST_TOOL)
})

test('清单结构非法时立即抛错', () => {
  const base = createManifest({ dataSchemaVersion: 1, dataVersion: 1 })
  base.batches.push(validBatch())

  const cases = [
    [{ ...base, tool: 'other-tool' }, /清单 tool 必须是/u],
    [{ ...base, schemaVersion: 2 }, /清单 schemaVersion 必须是/u],
    [{ ...base, batches: 'nope' }, /batches 必须是数组/u],
    [{ ...base, batches: [validBatch({ batchIndex: 2, batchPrefix: 'b002' })] }, /batchIndex 必须等于 1/u],
    [{ ...base, batches: [validBatch({ batchPrefix: 'b002' })] }, /batchPrefix 必须是 b001/u],
    [{ ...base, batches: [validBatch({ mode: 'unknown' })] }, /mode 非法/u],
    [{ ...base, batches: [validBatch({ topics: [] })] }, /topics 必须是非空字符串数组/u],
    [{ ...base, batches: [validBatch({ topics: ['base', 'base'] })] }, /包含重复主题/u],
    [{ ...base, batches: [validBatch({ counts: { base: { meta: -1 } } })] }, /必须是非负安全整数/u],
    [{ ...base, batches: [validBatch({ counts: { base: 'nope' } })] }, /必须是对象/u],
  ]
  for (const [manifest, pattern] of cases) {
    assert.throws(() => validateManifest(manifest), pattern)
  }
})
