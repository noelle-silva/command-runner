import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import {
  CLOSE_MODES,
  DATA_FILES,
  PROCESS_OWNERSHIPS,
  RUN_MODES,
} from '../engine/domain-io.mjs'
import { MANIFEST_FILE, MANIFEST_TOOL } from '../engine/manifest.mjs'
import {
  assertSnapshotsEqual,
  createTempRoot,
  generateAppend,
  generateFresh,
  readJsonFile,
  snapshotTree,
} from './test-helpers.mjs'

const CUSTOM_SPEC = {
  repos: [
    {
      name: '定向注入仓库',
      path: 'workspaces/custom-injected',
      closeMode: 'countdown',
      countdownSeconds: 8,
      runMode: 'embedded',
      processOwnership: 'attached',
      placeholders: [{ name: '环境', valueMode: 'select', values: ['dev', 'prod'] }],
    },
  ],
  collections: [
    { repo: '定向注入仓库', name: '定向注入分组' },
    { repo: '定向注入仓库', name: '定向注入子分组', parent: '定向注入分组' },
  ],
  commands: [
    {
      repo: '定向注入仓库',
      name: '定向注入命令',
      script: 'echo {{环境}}',
      parent: '定向注入子分组',
      runMode: 'embedded',
      maxEmbeddedRuns: 2,
      placeholders: [{ name: '端口', valueMode: 'input', values: ['8080'] }],
    },
  ],
  settings: {
    defaultCountdownSeconds: 17,
    customShells: [{ name: '定向注入终端', exePath: 'tools/custom-shell', argsTemplate: '/c {command}' }],
  },
}

function loadWorkspaceFiles(outDir) {
  return {
    manifest: readJsonFile(path.join(outDir, MANIFEST_FILE)),
    meta: readJsonFile(path.join(outDir, DATA_FILES.meta)),
    migrations: readJsonFile(path.join(outDir, DATA_FILES.migrations)),
    repos: readJsonFile(path.join(outDir, DATA_FILES.repos)),
    commands: readJsonFile(path.join(outDir, DATA_FILES.commands)),
    collections: readJsonFile(path.join(outDir, DATA_FILES.collections)),
    quickRuns: readJsonFile(path.join(outDir, DATA_FILES.quickRuns)),
    settings: readJsonFile(path.join(outDir, DATA_FILES.settings)),
  }
}

function assertSyntheticPath(value, label) {
  assert.ok(!/^(?:[A-Za-z]:[\\/]|[\\/])/u.test(value), `${label} 不能是绝对路径：${value}`)
  assert.ok(!value.split(/[\\/]/u).includes('..'), `${label} 不能包含 .. 段：${value}`)
}

function assertWorkspaceIntegrity(outDir) {
  const data = loadWorkspaceFiles(outDir)
  assert.equal(data.manifest.tool, MANIFEST_TOOL)
  const schemaVersion = data.manifest.dataSchemaVersion
  const dataVersion = data.manifest.dataVersion
  for (const [label, doc] of Object.entries({
    meta: data.meta,
    migrations: data.migrations,
    repos: data.repos,
    commands: data.commands,
    collections: data.collections,
    quickRuns: data.quickRuns,
    settings: data.settings,
  })) {
    assert.equal(doc.schemaVersion, schemaVersion, `${label}.schemaVersion 必须与清单一致`)
    assert.equal(doc.dataVersion, dataVersion, `${label}.dataVersion 必须与清单一致`)
  }
  assert.ok(Array.isArray(data.migrations.applied))

  const repoById = new Map()
  const repoPaths = new Set()
  for (const repo of data.repos.repos) {
    assert.ok(!repoById.has(repo.id), `仓库 id 重复：${repo.id}`)
    repoById.set(repo.id, repo)
    assert.ok(!repoPaths.has(repo.path.toLowerCase()), `仓库路径重复：${repo.path}`)
    repoPaths.add(repo.path.toLowerCase())
    assertSyntheticPath(repo.path, `仓库「${repo.name}」的 path`)
    assert.ok(CLOSE_MODES.includes(repo.closeMode), `仓库关闭模式非法：${repo.closeMode}`)
    assert.ok(RUN_MODES.includes(repo.runMode), `仓库运行模式非法：${repo.runMode}`)
    assert.ok(PROCESS_OWNERSHIPS.includes(repo.processOwnership), `仓库进程归属非法：${repo.processOwnership}`)
    assert.ok(Array.isArray(repo.placeholders))
  }

  const commandById = new Map()
  const occupiedByRepo = new Map()
  for (const repo of data.repos.repos) {
    occupiedByRepo.set(repo.id, new Set(repo.placeholders.map((item) => item.name)))
  }
  for (const command of data.commands.commands) {
    assert.ok(!commandById.has(command.id), `命令 id 重复：${command.id}`)
    commandById.set(command.id, command)
    assert.ok(repoById.has(command.repoId), `命令「${command.name}」指向不存在的仓库：${command.repoId}`)
    assert.ok(command.script.trim() !== '', `命令「${command.name}」脚本不能为空`)
    const occupied = occupiedByRepo.get(command.repoId)
    for (const placeholder of command.placeholders) {
      assert.ok(!occupied.has(placeholder.name), `命令「${command.name}」的占位符「${placeholder.name}」与仓库内已有定义冲突`)
      occupied.add(placeholder.name)
    }
  }

  const nodes = data.collections.nodes
  const nodeIds = new Set(Object.keys(nodes))
  for (const [nodeId, node] of Object.entries(nodes)) {
    assert.equal(node.id, nodeId, `收藏夹键与节点 id 必须一致：${nodeId}`)
    assert.equal(node.type, 'folder')
    assert.ok(repoById.has(node.repoId), `收藏夹「${node.name}」指向不存在的仓库：${node.repoId}`)
    assert.ok(Array.isArray(node.children))
  }
  for (const repo of data.repos.repos) {
    const root = nodes[repo.id]
    assert.ok(root, `仓库缺少根收藏夹：${repo.id}`)
    assert.equal(root.id, repo.id)
    assert.equal(root.name, '')
  }

  const parentOf = new Map()
  for (const node of Object.values(nodes)) {
    for (const childId of node.children) {
      assert.ok(!parentOf.has(childId), `节点被重复引用：${childId}`)
      parentOf.set(childId, node.id)
      if (nodeIds.has(childId)) {
        const childNode = nodes[childId]
        assert.equal(childNode.repoId, node.repoId, `收藏夹不能跨仓库引用：${childId}`)
      } else {
        const childCommand = commandById.get(childId)
        assert.ok(childCommand, `收藏夹引用了不存在的节点：${childId}`)
        assert.equal(childCommand.repoId, node.repoId, `命令不能跨仓库引用：${childId}`)
      }
    }
  }
  for (const command of data.commands.commands) {
    assert.ok(parentOf.has(command.id), `命令未被任何收藏夹引用：${command.id}`)
  }
  for (const node of Object.values(nodes)) {
    if (node.id === node.repoId) {
      assert.equal(parentOf.has(node.id), false, `根节点不应有父引用：${node.id}`)
      continue
    }
    assert.ok(parentOf.has(node.id), `收藏夹未被任何父节点引用：${node.id}`)
    const seen = new Set()
    let cursor = node.id
    while (parentOf.has(cursor)) {
      assert.ok(!seen.has(cursor), `收藏夹出现循环引用：${node.id}`)
      seen.add(cursor)
      cursor = parentOf.get(cursor)
    }
    assert.equal(cursor, node.repoId, `收藏夹未挂到仓库根：${node.id}`)
  }

  const quickRunIds = new Set()
  for (const quickRun of data.quickRuns.quickRuns) {
    assert.ok(!quickRunIds.has(quickRun.id), `快捷执行 id 重复：${quickRun.id}`)
    quickRunIds.add(quickRun.id)
    assert.ok(quickRun.commandIds.length > 0)
    assert.equal(new Set(quickRun.commandIds).size, quickRun.commandIds.length)
    for (const commandId of quickRun.commandIds) {
      assert.ok(commandById.has(commandId), `快捷执行引用了不存在的命令：${commandId}`)
    }
  }

  assert.equal(data.settings.externalApi.enabled, false)
  assert.equal(data.settings.externalApi.port, 0)
  assert.ok(Array.isArray(data.settings.customShells))
  for (const shell of data.settings.customShells) {
    assert.ok(shell.id.startsWith('custom-'))
    assertSyntheticPath(shell.exePath, `自定义终端「${shell.name}」的 exePath`)
    assert.ok(shell.argsTemplate.includes('{command}'))
  }
  return data
}

test('fresh-empty 只生成空基底与引导态设置', (t) => {
  const tempRoot = createTempRoot(t)
  const outDir = path.join(tempRoot, 'data')
  generateFresh(outDir, { preset: 'fresh-empty' })

  const data = assertWorkspaceIntegrity(outDir)
  assert.deepEqual(data.repos.repos, [])
  assert.deepEqual(data.commands.commands, [])
  assert.deepEqual(data.collections.nodes, {})
  assert.deepEqual(data.quickRuns.quickRuns, [])
  assert.equal(data.settings.defaultShellId, 'cmd')
  assert.equal(data.settings.defaultCountdownSeconds, 10)
  assert.equal(data.manifest.batches.length, 1)
})

test('workspace-showcase 产出可被真实侧车消费的完整演示态', (t) => {
  const tempRoot = createTempRoot(t)
  const outDir = path.join(tempRoot, 'data')
  const result = generateFresh(outDir, { preset: 'showcase' })
  const data = assertWorkspaceIntegrity(outDir)

  assert.equal(result.counts['workspace-showcase'].repos, 3)
  assert.equal(data.repos.repos.length, 3)
  assert.equal(data.commands.commands.length, 6)
  assert.equal(data.quickRuns.quickRuns.length, 2)
  assert.equal(data.settings.customShells.length, 1)

  const roots = Object.values(data.collections.nodes).filter((node) => node.id === node.repoId)
  assert.equal(roots.length, 3)
  const nestedFolders = Object.values(data.collections.nodes).filter(
    (node) => node.id !== node.repoId && node.children.some((childId) => data.collections.nodes[childId]),
  )
  assert.ok(nestedFolders.length > 0, '演示态必须包含嵌套收藏夹')

  assert.ok(data.repos.repos.some((repo) => repo.placeholders.length > 0), '演示态必须包含占位符')
  assert.ok(data.repos.repos.some((repo) => repo.closeMode === 'countdown'))
  assert.ok(data.repos.repos.some((repo) => repo.closeMode === 'close-immediately'))
  assert.ok(data.repos.repos.some((repo) => repo.runMode === 'embedded'))
  assert.ok(data.repos.repos.some((repo) => repo.runMode === 'console'))
})

test('bulk-commands 按 scale 线性放缩且保持引用完整', (t) => {
  const tempRoot = createTempRoot(t)
  const scaleOne = path.join(tempRoot, 'scale-1')
  const scaleThree = path.join(tempRoot, 'scale-3')

  const one = generateFresh(scaleOne, { topics: ['bulk-commands'], scale: 1 })
  const three = generateFresh(scaleThree, { topics: ['bulk-commands'], scale: 3 })

  assertWorkspaceIntegrity(scaleOne)
  const dataThree = assertWorkspaceIntegrity(scaleThree)
  assert.equal(one.counts['bulk-commands'].repos, 2)
  assert.equal(one.counts['bulk-commands'].commands, 8)
  assert.equal(three.counts['bulk-commands'].repos, 6)
  assert.equal(three.counts['bulk-commands'].commands, 24)
  assert.equal(dataThree.repos.repos.length, 6)
  assert.equal(dataThree.commands.commands.length, 24)
})

test('custom-inject 定向注入仓库、收藏夹、命令与设置并保持引用完整', (t) => {
  const tempRoot = createTempRoot(t)
  const outDir = path.join(tempRoot, 'data')
  const result = generateFresh(outDir, {
    topics: ['custom-inject'],
    customSpecRaw: JSON.stringify(CUSTOM_SPEC),
  })
  const data = assertWorkspaceIntegrity(outDir)

  assert.equal(result.counts['custom-inject'].reposAdded, 1)
  assert.equal(result.counts['custom-inject'].collectionsAdded, 2)
  assert.equal(result.counts['custom-inject'].commandsAdded, 1)
  assert.equal(result.counts['custom-inject'].customShellsAdded, 1)

  const repo = data.repos.repos.find((item) => item.name === '定向注入仓库')
  assert.ok(repo)
  assert.equal(repo.path, 'workspaces/custom-injected')
  const command = data.commands.commands.find((item) => item.name === '定向注入命令')
  assert.ok(command)
  assert.equal(command.repoId, repo.id)
  const folder = Object.values(data.collections.nodes).find((node) => node.name === '定向注入子分组')
  assert.ok(folder)
  assert.ok(folder.children.includes(command.id))
  assert.equal(data.settings.defaultCountdownSeconds, 17)
  assert.ok(data.settings.customShells.some((shell) => shell.name === '定向注入终端'))
})

test('custom-inject 非法规格快速失败且回滚输出目录', (t) => {
  const tempRoot = createTempRoot(t)
  const cases = [
    { name: 'invalid-json', raw: 'not-json', pattern: /不是合法 JSON/u },
    { name: 'empty-spec', raw: '{}', pattern: /至少需要一个非空段/u },
    { name: 'unknown-key', raw: '{"unknown":true}', pattern: /未知字段/u },
    {
      name: 'unknown-repo',
      raw: '{"commands":[{"repo":"不存在仓库","name":"命令","script":"echo x"}]}',
      pattern: /未知仓库/u,
    },
    {
      name: 'absolute-path',
      raw: '{"repos":[{"name":"绝对路径仓库","path":"/absolute/path"}]}',
      pattern: /必须是相对路径/u,
    },
    {
      name: 'placeholder-conflict',
      raw: JSON.stringify({
        repos: [{ name: '占位符仓库', path: 'workspaces/placeholder-repo', placeholders: [{ name: '环境', valueMode: 'select', values: ['dev'] }] }],
        commands: [{ repo: '占位符仓库', name: '冲突命令', script: 'echo {{环境}}', placeholders: [{ name: '环境', valueMode: 'select', values: ['prod'] }] }],
      }),
      pattern: /占位符「环境」与仓库内已有定义冲突/u,
    },
  ]

  for (const item of cases) {
    const outDir = path.join(tempRoot, item.name)
    assert.throws(
      () => generateFresh(outDir, { topics: ['custom-inject'], customSpecRaw: item.raw }),
      item.pattern,
      `用例 ${item.name} 必须失败`,
    )
    assert.equal(fs.existsSync(outDir), false, `用例 ${item.name} 失败后必须回滚目录`)
  }
})

test('corrupt-and-legacy 冻结变体精确破坏目标文件', (t) => {
  const tempRoot = createTempRoot(t)
  const outDir = path.join(tempRoot, 'legacy')
  const result = generateFresh(outDir, { topics: ['corrupt-and-legacy'] })

  assert.equal(result.counts['corrupt-and-legacy'].variants, 3)
  for (const variant of ['corrupt-repos', 'corrupt-settings', 'future-version']) {
    assert.ok(fs.existsSync(path.join(outDir, variant)), `缺少变体目录：${variant}`)
    assert.equal(fs.readdirSync(path.join(outDir, variant)).length, 7)
  }

  const futureMeta = readJsonFile(path.join(outDir, 'future-version', DATA_FILES.meta))
  const futureMigrations = readJsonFile(path.join(outDir, 'future-version', DATA_FILES.migrations))
  assert.equal(futureMeta.dataVersion, 999)
  assert.equal(futureMigrations.dataVersion, 999)

  assert.throws(() => JSON.parse(fs.readFileSync(path.join(outDir, 'corrupt-repos', DATA_FILES.repos), 'utf8')), SyntaxError)
  assert.throws(() => JSON.parse(fs.readFileSync(path.join(outDir, 'corrupt-settings', DATA_FILES.settings), 'utf8')), SyntaxError)
})

test('corrupt-and-legacy 支持变体选择且产物逐字节冻结', (t) => {
  const tempRoot = createTempRoot(t)
  const left = path.join(tempRoot, 'left')
  const right = path.join(tempRoot, 'right')
  generateFresh(left, { topics: ['corrupt-and-legacy'] })
  generateFresh(right, { topics: ['corrupt-and-legacy'] })
  assertSnapshotsEqual(assert, snapshotTree(left), snapshotTree(right))

  const only = path.join(tempRoot, 'only')
  const selected = generateFresh(only, {
    topics: ['corrupt-and-legacy'],
    customSpecRaw: JSON.stringify({ variant: 'future-version' }),
  })
  assert.equal(selected.counts['corrupt-and-legacy'].variants, 1)
  assert.deepEqual(fs.readdirSync(only).sort(), [MANIFEST_FILE, 'future-version'].sort())

  const invalid = path.join(tempRoot, 'invalid')
  assert.throws(
    () => generateFresh(invalid, {
      topics: ['corrupt-and-legacy'],
      customSpecRaw: JSON.stringify({ variant: 'unknown' }),
    }),
    /未知变体/u,
  )
  assert.equal(fs.existsSync(invalid), false)
})

test('append 追加演示态会产生互不冲突的 id、名称与路径', (t) => {
  const tempRoot = createTempRoot(t)
  const outDir = path.join(tempRoot, 'data')
  generateFresh(outDir, { preset: 'showcase' })
  generateAppend(outDir, { topics: ['workspace-showcase'] })

  const data = assertWorkspaceIntegrity(outDir)
  assert.equal(data.repos.repos.length, 6)
  assert.equal(data.commands.commands.length, 12)
  assert.equal(data.repos.repos.filter((repo) => repo.path.endsWith('-b001')).length, 3)
  assert.equal(data.repos.repos.filter((repo) => repo.path.endsWith('-b002')).length, 3)
})
