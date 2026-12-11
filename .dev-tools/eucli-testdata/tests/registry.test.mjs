import assert from 'node:assert/strict'
import test from 'node:test'
import {
  DEFAULT_PRESET_NAME,
  createRegistry,
  defaultRegistry,
} from '../engine/registry.mjs'
import './test-helpers.mjs'

test('预设展开、显式主题叠加与顺序去重', () => {
  const showcase = defaultRegistry.resolvePlan({ preset: 'showcase' })
  assert.deepEqual(showcase.topicNames, ['base', 'workspace-showcase'])
  assert.equal(showcase.preset.name, 'showcase')

  const stress = defaultRegistry.resolvePlan({ preset: 'stress-runner' })
  assert.deepEqual(stress.topicNames, ['base', 'workspace-showcase', 'bulk-commands'])

  const merged = defaultRegistry.resolvePlan({
    preset: 'showcase',
    topics: ['workspace-showcase', 'custom-inject', 'bulk-commands'],
  })
  assert.deepEqual(merged.topicNames, ['base', 'workspace-showcase', 'custom-inject', 'bulk-commands'])

  const explicit = defaultRegistry.resolvePlan({ topics: ['bulk-commands'] })
  assert.deepEqual(explicit.topicNames, ['base', 'bulk-commands'])

  const fallback = defaultRegistry.resolvePlan({})
  assert.deepEqual(fallback.topicNames, ['base'])
  assert.equal(fallback.preset.name, DEFAULT_PRESET_NAME)
})

test('默认主题与预设清单完整且稳定排序', () => {
  const presets = defaultRegistry.listPresets()
  assert.deepEqual(presets.map((preset) => preset.name), ['fresh-empty', 'showcase', 'stress-runner'])
  const topics = defaultRegistry.listTopics()
  assert.deepEqual(
    topics.map((topic) => topic.name),
    ['base', 'bulk-commands', 'corrupt-and-legacy', 'custom-inject', 'workspace-showcase'],
  )
  const legacy = topics.find((topic) => topic.name === 'corrupt-and-legacy')
  assert.equal(legacy.standaloneRaw, true)
  assert.equal(legacy.category, 'legacy')
})

test('未知预设、未知主题与 standaloneRaw 混跑立即失败', () => {
  assert.throws(() => defaultRegistry.resolvePlan({ preset: 'missing' }), /未注册的预设/u)
  assert.throws(() => defaultRegistry.resolvePlan({ topics: ['missing'] }), /未注册的主题/u)
  assert.throws(
    () => defaultRegistry.resolvePlan({ topics: ['corrupt-and-legacy', 'custom-inject'] }),
    /standaloneRaw 主题.*禁止与常规主题/u,
  )
  assert.throws(() => defaultRegistry.resolvePlan({ topics: 'bulk-commands' }), /topics 必须是字符串数组/u)
})

test('注册表对主题与预设结构做严格校验并拒绝重复注册', () => {
  const registry = createRegistry()
  const baseTopic = {
    name: 'base',
    category: 'base',
    description: '基底',
    standaloneRaw: false,
    generate() {
      return { counts: {} }
    },
  }
  registry.registerTopic(baseTopic)
  assert.throws(() => registry.registerTopic(baseTopic), /主题重复注册/u)
  assert.throws(
    () => registry.registerTopic({ ...baseTopic, name: 'bad', category: 'unknown' }),
    /分类.*非法/u,
  )
  assert.throws(
    () => registry.registerTopic({ ...baseTopic, name: 'bad', standaloneRaw: 'no' }),
    /standaloneRaw 必须是布尔值/u,
  )
  assert.throws(
    () => registry.registerTopic({ ...baseTopic, name: 'bad', generate: undefined }),
    /必须提供 generate 函数/u,
  )

  registry.registerPreset({ name: 'demo', description: '演示', topics: ['base'] })
  assert.throws(() => registry.registerPreset({ name: 'demo', description: '重复', topics: [] }), /预设重复注册/u)
  assert.throws(
    () => registry.registerPreset({ name: 'bad', description: '错误', topics: ['base', 'base'] }),
    /包含重复主题/u,
  )
  assert.throws(
    () => registry.registerPreset({ name: 'bad', description: '错误', topics: ['base'], defaults: [] }),
    /defaults 必须是对象/u,
  )

  const plan = registry.resolvePlan({ preset: 'demo' })
  assert.deepEqual(plan.topicNames, ['base'])
})
