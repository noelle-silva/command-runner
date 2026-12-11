import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import {
  collectionParentId,
  collectionPathIds,
  collectionSubtreeFolderIds,
  moveCollectionNode,
  type CollectionNodes,
} from './collectionsTree'
import type { SpaceEntry } from './executionSpace'
import {
  extractPlaceholderNames,
  hasCommandPlaceholders,
  initialPlaceholderSelection,
  placeholderReference,
  resolveCommandPlaceholders,
  stepPlaceholderValue,
} from './placeholders'
import {
  closeModeLabel,
  resolveCloseMode,
  resolveCountdownSeconds,
  resolveShellInfo,
  shellTierLabel,
} from './shellResolve'
import { entryStatusDotClass, entryStatusLabel } from './spaceEntryStatus'
import type {
  AppSettings,
  CloseMode,
  CommandItem,
  Placeholder,
  Repo,
  ShellInfo,
} from './types'

// 属性测试配置：默认固定种子保证可复现，PROPERTY_SEED 可覆盖以抽测其他随机序列。
// 种子非法时模块加载即抛错，绝不静默回落到默认值；随机序列只来自 fast-check，
// 不读取 Date.now() / Math.random()。
const DEFAULT_SEED = 20261210
const NUM_RUNS = 100
const MAX_SEED = 0xffffffff

function resolvePropertySeed(): number {
  const raw = process.env.PROPERTY_SEED
  if (raw === undefined || raw === '') return DEFAULT_SEED
  const trimmed = raw.trim()
  const value = Number(trimmed)
  if (!/^\d+$/.test(trimmed) || !Number.isSafeInteger(value) || value > MAX_SEED) {
    throw new Error(`PROPERTY_SEED 必须是 0 到 ${MAX_SEED} 之间的整数，实际为「${raw}」`)
  }
  return value
}

const PROPERTY_SEED = resolvePropertySeed()
const RUN_OPTIONS = { seed: PROPERTY_SEED, numRuns: NUM_RUNS } as const

// ---------------------------------------------------------------------------
// 通用构造器与随机源
// ---------------------------------------------------------------------------

// 占位符名称只排除花括号：引用语法以花括号定界，名称本身可含任意其他字符。
const placeholderNameArb = fc.string({ minLength: 1, maxLength: 24 })
  .map(name => name.replace(/[{}]/g, 'x'))

// 脚本片段与取值不允许花括号，避免替换结果意外拼出新的引用。
const braceFreeTextArb = fc.string({ maxLength: 16 })
  .map(text => text.replace(/[{}]/g, ''))

const closeModeArb = fc.constantFrom<CloseMode>('keep-open', 'countdown', 'close-immediately')

function makeCommand(overrides: Partial<CommandItem> = {}): CommandItem {
  return {
    id: 'command-1',
    repoId: 'repo-1',
    name: '属性命令',
    script: 'echo ok',
    note: '',
    confirmBeforeRun: false,
    confirmBeforeStop: false,
    notifyOnComplete: false,
    shellId: '',
    closeMode: '',
    countdownSeconds: 0,
    runMode: '',
    processOwnership: '',
    maxEmbeddedRuns: 0,
    placeholders: [],
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
    ...overrides,
  }
}

function makeRepo(overrides: Partial<Repo> = {}): Repo {
  return {
    id: 'repo-1',
    name: '属性仓库',
    path: 'C:/attributes/repo',
    shellId: '',
    closeMode: '',
    countdownSeconds: 0,
    runMode: '',
    processOwnership: '',
    placeholders: [],
    createdAt: '2026-01-01T00:00:00Z',
    ...overrides,
  }
}

function makeSettings(overrides: Partial<AppSettings> = {}): AppSettings {
  return {
    schemaVersion: 1,
    dataVersion: 1,
    defaultShellId: '',
    defaultCloseMode: '',
    defaultCountdownSeconds: 0,
    defaultRunMode: 'console',
    defaultProcessOwnership: '',
    customShells: [],
    updatedAt: '2026-01-01T00:00:00Z',
    ...overrides,
  }
}

function dedupePlaceholders(placeholders: Placeholder[]): Placeholder[] {
  return Array.from(new Map(placeholders.map(item => [item.name, item])).values())
}

const placeholderArb: fc.Arbitrary<Placeholder> = fc.record({
  name: placeholderNameArb,
  valueMode: fc.constantFrom<Placeholder['valueMode']>('select', 'input'),
  values: fc.array(braceFreeTextArb, { maxLength: 4 }),
})

const shellInfoArb: fc.Arbitrary<ShellInfo> = fc.record({
  id: fc.string({ unit: fc.constantFrom('a', 'b', 'c', 'd', '-', '_', '1'), minLength: 1, maxLength: 8 }),
  name: braceFreeTextArb,
  builtin: fc.boolean(),
  available: fc.boolean(),
  exePath: braceFreeTextArb,
  argsTemplate: fc.option(braceFreeTextArb, { nil: undefined }),
})

const shellListArb = fc.uniqueArray(shellInfoArb, { maxLength: 5, selector: shell => shell.id })

const spaceEntryArb: fc.Arbitrary<SpaceEntry> = fc.record({
  runId: fc.string({ maxLength: 12 }),
  commandId: fc.string({ maxLength: 12 }),
  repoId: fc.string({ maxLength: 12 }),
  commandName: fc.string({ maxLength: 12 }),
  startedAt: fc.string({ maxLength: 12 }),
  status: fc.constantFrom<SpaceEntry['status']>('running', 'ended'),
  exitCode: fc.option(fc.integer({ min: -10, max: 10 }), { nil: null }),
  lines: fc.array(
    fc.record({
      text: fc.string({ maxLength: 12 }),
      stream: fc.constantFrom<'stdout' | 'stderr'>('stdout', 'stderr'),
    }),
    { maxLength: 3 },
  ),
  countdownEndsAt: fc.option(fc.integer({ min: 0, max: 1_000_000 }), { nil: null }),
})

// ---------------------------------------------------------------------------
// 1. placeholders：引用、解析、替换与步进不变量
// ---------------------------------------------------------------------------

describe('placeholders 属性不变量', () => {
  it('引用构造后能准确还原名称（含重复引用去重）', () => {
    fc.assert(fc.property(placeholderNameArb, name => {
      expect(extractPlaceholderNames(`echo ${placeholderReference(name)}`)).toEqual([name])
      expect(extractPlaceholderNames(`${placeholderReference(name)} ${placeholderReference(name)}`)).toEqual([name])
    }), RUN_OPTIONS)
  })

  it('已注册引用按脚本出现顺序解析，未注册引用不参与选择', () => {
    fc.assert(fc.property(
      fc.uniqueArray(placeholderNameArb, { maxLength: 6, selector: name => name }),
      fc.array(braceFreeTextArb, { maxLength: 2 }),
      (names, unregisteredNames) => {
        const commandPlaceholders = names
          .filter((_, index) => index % 2 === 0)
          .map(name => ({ name, valueMode: 'select' as const, values: ['command-value'] }))
        const repoPlaceholders = names
          .filter((_, index) => index % 2 === 1)
          .map(name => ({ name, valueMode: 'select' as const, values: ['repo-value'] }))
        const script = [...names, ...unregisteredNames].map(placeholderReference).join('\n')
        const command = makeCommand({ script, placeholders: commandPlaceholders })
        const repo = makeRepo({ placeholders: repoPlaceholders })

        const resolved = resolveCommandPlaceholders(command, repo)
        expect(resolved.map(item => item.name)).toEqual(names)
        expect(new Set(resolved.map(item => item.name)).size).toBe(names.length)
        expect(hasCommandPlaceholders(command, repo)).toBe(names.length > 0)
        resolved.forEach((item, index) => {
          const definition = index % 2 === 0
            ? commandPlaceholders[index / 2]
            : repoPlaceholders[(index - 1) / 2]
          expect(item).toBe(definition)
        })
      },
    ), RUN_OPTIONS)
  })

  it('全量替换后不再残留已提供占位符', () => {
    fc.assert(fc.property(
      fc.uniqueArray(placeholderNameArb, { minLength: 1, maxLength: 5, selector: name => name }),
      fc.array(braceFreeTextArb, { minLength: 5, maxLength: 5 }),
      (names, values) => {
        const definitions = names.map((name, index) => ({
          name,
          valueMode: 'select' as const,
          values: [values[index]],
        }))
        const script = names.map(placeholderReference).join(' ')
        const command = makeCommand({ script, placeholders: definitions })
        const resolved = resolveCommandPlaceholders(command, makeRepo())

        let replaced = script
        for (const item of resolved) {
          const selected = values[names.indexOf(item.name)]
          replaced = replaced.split(placeholderReference(item.name)).join(selected)
        }
        expect(extractPlaceholderNames(replaced)).toEqual([])
      },
    ), RUN_OPTIONS)
  })

  it('候选值步进始终闭合于候选集合并在有限步内停止', () => {
    fc.assert(fc.property(
      fc.uniqueArray(braceFreeTextArb, { maxLength: 6, selector: value => value }),
      fc.nat(),
      fc.constantFrom<1 | -1>(1, -1),
      (values, offset, direction) => {
        let current = values.length === 0 ? '' : values[offset % values.length]
        const visited: string[] = []
        let remaining = values.length + 1
        while (remaining > 0) {
          const next = stepPlaceholderValue(values, current, direction)
          if (next === null) break
          expect(values).toContain(next)
          visited.push(next)
          current = next
          remaining -= 1
        }
        expect(remaining).toBeGreaterThan(0)
        expect(visited.length).toBeLessThanOrEqual(values.length)
      },
    ), RUN_OPTIONS)
  })

  it('当前值未命中候选时从对应端进入', () => {
    fc.assert(fc.property(
      fc.uniqueArray(braceFreeTextArb, { minLength: 1, maxLength: 5, selector: value => value }),
      braceFreeTextArb,
      fc.constantFrom<1 | -1>(1, -1),
      (values, current, direction) => {
        fc.pre(!values.includes(current))
        expect(stepPlaceholderValue(values, current, direction))
          .toBe(direction > 0 ? values[0] : values[values.length - 1])
      },
    ), RUN_OPTIONS)
  })

  it('初始选择必属于对应占位符定义的合法取值', () => {
    fc.assert(fc.property(fc.array(placeholderArb, { maxLength: 6 }), raw => {
      const placeholders = dedupePlaceholders(raw)
      const selection = initialPlaceholderSelection(placeholders)
      expect(Object.keys(selection).sort()).toEqual(placeholders.map(item => item.name).sort())
      for (const item of placeholders) {
        if (item.valueMode === 'input') {
          expect(selection[item.name]).toBe('')
          continue
        }
        expect(selection[item.name]).toBe(item.values[0] ?? '')
        if (item.values.length > 0) expect(item.values).toContain(selection[item.name])
      }
    }), RUN_OPTIONS)
  })
})

// ---------------------------------------------------------------------------
// 2. collectionsTree：树的守恒、无环与路径唯一
// ---------------------------------------------------------------------------

type CollectionTreeFixture = {
  nodes: CollectionNodes
  rootId: string
  parents: Map<string, string>
}

function buildCollectionTree(rawParents: number[]): CollectionTreeFixture {
  const rootId = 'repo-root'
  const ids = [rootId, ...rawParents.map((_, index) => `folder-${index + 1}`)]
  const children = new Map(ids.map(id => [id, [] as string[]]))
  const parents = new Map<string, string>()
  rawParents.forEach((raw, index) => {
    const childId = ids[index + 1]
    const candidateCount = index + 1
    const parentId = ids[raw % candidateCount]
    children.get(parentId)?.push(childId)
    parents.set(childId, parentId)
  })
  const nodes: CollectionNodes = {}
  for (const id of ids) {
    nodes[id] = {
      id,
      repoId: rootId,
      type: 'folder',
      name: id,
      children: children.get(id) ?? [],
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
    }
  }
  return { nodes, rootId, parents }
}

const collectionTreeArb = fc.array(fc.nat(), { minLength: 1, maxLength: 8 })
  .map(rawParents => buildCollectionTree(rawParents))

// descendantIds 独立于被测实现计算后代集合，供生成器挑选合法目标。
function descendantIds(nodes: CollectionNodes, folderId: string): Set<string> {
  const result = new Set<string>()
  const stack = [folderId]
  while (stack.length > 0) {
    const current = stack.pop() as string
    if (result.has(current)) continue
    result.add(current)
    const node = nodes[current]
    if (node) stack.push(...node.children)
  }
  return result
}

function totalChildReferences(nodes: CollectionNodes): number {
  return Object.values(nodes).reduce((total, node) => total + node.children.length, 0)
}

const legalMoveArb = collectionTreeArb.chain(tree => {
  const folderIds = Object.keys(tree.nodes).filter(id => id !== tree.rootId)
  return fc.tuple(fc.constantFrom(...folderIds), fc.nat()).chain(([nodeId, rawTarget]) => {
    const legalTargets = Object.keys(tree.nodes).filter(id => !descendantIds(tree.nodes, nodeId).has(id))
    return fc.record({
      tree: fc.constant(tree),
      nodeId: fc.constant(nodeId),
      targetFolderId: fc.constant(legalTargets[rawTarget % legalTargets.length]),
      index: fc.integer({ min: -2, max: Object.keys(tree.nodes).length + 2 }),
    })
  })
})

const illegalMoveArb = collectionTreeArb.chain(tree => {
  const folderIds = Object.keys(tree.nodes).filter(id => id !== tree.rootId)
  return fc.tuple(fc.constantFrom(...folderIds), fc.nat()).map(([nodeId, rawTarget]) => {
    const targets = [...descendantIds(tree.nodes, nodeId)]
    return { tree, nodeId, targetFolderId: targets[rawTarget % targets.length] }
  })
})

describe('collectionsTree 属性不变量', () => {
  it('父子关系与根到节点的路径相互一致', () => {
    fc.assert(fc.property(collectionTreeArb, tree => {
      for (const id of Object.keys(tree.nodes)) {
        expect(collectionParentId(tree.nodes, id)).toBe(id === tree.rootId ? null : tree.parents.get(id))
        const path = collectionPathIds(tree.nodes, tree.rootId, id)
        expect(path[0]).toBe(tree.rootId)
        expect(path[path.length - 1]).toBe(id)
        expect(new Set(path).size).toBe(path.length)
        for (let index = 1; index < path.length; index += 1) {
          expect(collectionParentId(tree.nodes, path[index])).toBe(path[index - 1])
        }
      }
    }), RUN_OPTIONS)
  })

  it('合法移动保持节点总数与引用总数守恒且不产生环路', () => {
    fc.assert(fc.property(legalMoveArb, ({ tree, nodeId, targetFolderId, index }) => {
      const next = moveCollectionNode(tree.nodes, nodeId, targetFolderId, index)
      expect(Object.keys(next)).toHaveLength(Object.keys(tree.nodes).length)
      expect(totalChildReferences(next)).toBe(totalChildReferences(tree.nodes))
      expect(collectionParentId(next, nodeId)).toBe(targetFolderId)
      expect(collectionSubtreeFolderIds(next, nodeId).has(targetFolderId)).toBe(false)

      for (const id of Object.keys(next)) {
        const path = collectionPathIds(next, tree.rootId, id)
        expect(path[0]).toBe(tree.rootId)
        expect(path[path.length - 1]).toBe(id)
        expect(new Set(path).size).toBe(path.length)
      }
    }), RUN_OPTIONS)
  })

  it('移入自身子树被拒绝并原样返回', () => {
    fc.assert(fc.property(illegalMoveArb, ({ tree, nodeId, targetFolderId }) => {
      expect(moveCollectionNode(tree.nodes, nodeId, targetFolderId, 0)).toBe(tree.nodes)
    }), RUN_OPTIONS)
  })
})

// ---------------------------------------------------------------------------
// 3. shellResolve：任意输入不抛错、优先级与标签闭合
// ---------------------------------------------------------------------------

describe('shellResolve 属性不变量', () => {
  it('终端解析始终命中既有终端且命令级优先于仓库级与全局默认', () => {
    fc.assert(fc.property(
      shellListArb,
      fc.string({ maxLength: 10 }),
      fc.string({ maxLength: 10 }),
      fc.boolean(),
      fc.string({ maxLength: 10 }),
      (shells, commandShellId, repoShellId, hasSettings, defaultShellId) => {
        const settings = hasSettings ? makeSettings({ defaultShellId }) : null
        const info = resolveShellInfo(commandShellId, repoShellId, settings, shells)
        if (info !== undefined) expect(shells).toContain(info)

        const commandHit = shells.find(shell => shell.id === commandShellId)
        if (commandHit) {
          expect(info).toBe(commandHit)
          return
        }
        const repoHit = shells.find(shell => shell.id === repoShellId)
        if (repoHit) {
          expect(info).toBe(repoHit)
          return
        }
        const defaultHit = defaultShellId ? shells.find(shell => shell.id === defaultShellId) : undefined
        expect(info).toBe(defaultHit)
      },
    ), RUN_OPTIONS)
  })

  it('关闭模式解析始终返回合法模式并遵循显式配置', () => {
    fc.assert(fc.property(
      fc.constantFrom('', 'keep-open', 'countdown', 'close-immediately', 'unknown-mode'),
      fc.option(fc.constantFrom('', 'keep-open', 'countdown', 'close-immediately', 'unknown-mode'), { nil: null }),
      (commandMode, settingsMode) => {
        const command = makeCommand({ closeMode: commandMode })
        const settings = settingsMode === null ? null : makeSettings({ defaultCloseMode: settingsMode })
        const mode = resolveCloseMode(command, settings)
        expect(['keep-open', 'countdown', 'close-immediately']).toContain(mode)

        if (commandMode === 'countdown' || commandMode === 'close-immediately') {
          expect(mode).toBe(commandMode)
          return
        }
        if (commandMode === '') {
          const settingsValid = settingsMode === 'countdown' || settingsMode === 'close-immediately'
          expect(mode).toBe(settingsValid ? settingsMode : 'keep-open')
          return
        }
        expect(mode).toBe('keep-open')
      },
    ), RUN_OPTIONS)
  })

  it('倒计时秒数始终为有限正数且以自身为输入时幂等', () => {
    fc.assert(fc.property(
      fc.integer({ min: -5, max: 120 }),
      fc.option(fc.integer({ min: -5, max: 120 }), { nil: null }),
      (commandSeconds, settingsSeconds) => {
        const command = makeCommand({ countdownSeconds: commandSeconds })
        const settings = settingsSeconds === null ? null : makeSettings({ defaultCountdownSeconds: settingsSeconds })
        const seconds = resolveCountdownSeconds(command, settings)
        expect(Number.isFinite(seconds)).toBe(true)
        expect(seconds).toBeGreaterThan(0)
        expect(resolveCountdownSeconds(makeCommand({ countdownSeconds: seconds }), settings)).toBe(seconds)
      },
    ), RUN_OPTIONS)
  })

  it('关闭模式标签与终端层级标签始终非空且符合语义', () => {
    fc.assert(fc.property(
      closeModeArb,
      fc.integer({ min: -5, max: 120 }),
      fc.string({ maxLength: 8 }),
      fc.string({ maxLength: 8 }),
      (mode, seconds, commandShellId, repoShellId) => {
        const label = closeModeLabel(mode, seconds)
        expect(label.length).toBeGreaterThan(0)
        if (mode === 'countdown') expect(label).toBe(`${seconds} 秒后自动关闭`)
        if (mode === 'keep-open') expect(label).toBe('执行完保留窗口')
        if (mode === 'close-immediately') expect(label).toBe('执行完立即关闭')

        const tier = shellTierLabel(commandShellId, repoShellId)
        expect(['命令', '仓库', '全局']).toContain(tier)
        expect(tier).toBe(commandShellId ? '命令' : repoShellId ? '仓库' : '全局')
      },
    ), RUN_OPTIONS)
  })
})

// ---------------------------------------------------------------------------
// 4. spaceEntryStatus：所有合法状态映射为非空标签与合法类名
// ---------------------------------------------------------------------------

describe('spaceEntryStatus 属性不变量', () => {
  it('所有运行条目状态都映射为非空标签与合法状态点类名', () => {
    fc.assert(fc.property(spaceEntryArb, entry => {
      const label = entryStatusLabel(entry)
      expect(label.length).toBeGreaterThan(0)
      if (entry.status === 'running') {
        expect(label).toBe('运行中')
      } else if (entry.exitCode === 0) {
        expect(label).toBe('已完成')
      } else {
        expect(label.startsWith('已结束')).toBe(true)
        expect(label).toContain(String(entry.exitCode ?? '未知'))
      }

      const dotClass = entryStatusDotClass(entry)
      expect(dotClass).toMatch(/^cr-run-dot (?:cr-run-dot-running|cr-run-dot-ended)$/)
      expect(dotClass).toContain(entry.status === 'running' ? 'cr-run-dot-running' : 'cr-run-dot-ended')
    }), RUN_OPTIONS)
  })
})
