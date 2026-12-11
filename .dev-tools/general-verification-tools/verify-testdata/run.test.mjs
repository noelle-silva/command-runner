import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  assertCollectionsPayload,
  assertCommandsPayload,
  assertCorruptReposFailure,
  assertFutureVersionFailure,
  assertHealthPayload,
  assertLeaseAbsent,
  assertQuickRunsPayload,
  assertReposPayload,
  assertSettingsPayload,
  parseJsonOutput,
} from './run.mjs'

const REPO_IDS = ['repo-b001-workspace', 'repo-b001-service', 'repo-b001-ops', 'repo-e2e']
const COMMAND_IDS = [
  'cmd-b001-install',
  'cmd-b001-dev',
  'cmd-b001-test',
  'cmd-b001-build',
  'cmd-b001-health',
  'cmd-b001-cleanup',
  'cmd-b002-inject-001',
]

function reposPayload() {
  return {
    repos: [
      {
        id: 'repo-b001-workspace',
        name: '前端工作台-b001',
        path: 'workspaces/frontend-workbench-b001',
        placeholders: [{ name: '环境' }],
      },
      { id: 'repo-b001-service', name: '服务端工具-b001', path: 'workspaces/service-toolkit-b001', placeholders: [] },
      { id: 'repo-b001-ops', name: '运维脚本库-b001', path: 'workspaces/ops-scripts-b001', placeholders: [] },
      { id: 'repo-e2e', name: 'e2e 注入仓库', path: 'workspaces/e2e-injected', placeholders: [] },
    ],
  }
}

function commandsPayload() {
  return {
    commands: [
      { id: 'cmd-b001-install', repoId: 'repo-b001-workspace', name: '安装依赖-b001', script: 'pnpm install' },
      { id: 'cmd-b001-dev', repoId: 'repo-b001-workspace', name: '启动开发服务器-b001', script: 'pnpm run dev' },
      { id: 'cmd-b001-test', repoId: 'repo-b001-workspace', name: '运行单测-b001', script: 'pnpm test' },
      { id: 'cmd-b001-build', repoId: 'repo-b001-service', name: '编译服务端-b001', script: 'go build' },
      { id: 'cmd-b001-health', repoId: 'repo-b001-service', name: '健康检查-b001', script: 'curl health' },
      { id: 'cmd-b001-cleanup', repoId: 'repo-b001-ops', name: '清理临时目录-b001', script: 'node cleanup' },
      { id: 'cmd-b002-inject-001', repoId: 'repo-e2e', name: 'e2e 注入命令', script: 'echo e2e-injected' },
    ],
  }
}

function collectionsPayload() {
  return {
    nodes: {
      'repo-b001-workspace': {
        id: 'repo-b001-workspace',
        repoId: 'repo-b001-workspace',
        type: 'folder',
        name: '',
        children: ['folder-b001-build', 'cmd-b001-test'],
      },
      'repo-b001-service': {
        id: 'repo-b001-service',
        repoId: 'repo-b001-service',
        type: 'folder',
        name: '',
        children: ['folder-b001-ops', 'cmd-b001-build'],
      },
      'repo-b001-ops': {
        id: 'repo-b001-ops',
        repoId: 'repo-b001-ops',
        type: 'folder',
        name: '',
        children: ['cmd-b001-cleanup'],
      },
      'repo-e2e': {
        id: 'repo-e2e',
        repoId: 'repo-e2e',
        type: 'folder',
        name: '',
        children: ['folder-b002-inject-001'],
      },
      'folder-b001-build': {
        id: 'folder-b001-build',
        repoId: 'repo-b001-workspace',
        type: 'folder',
        name: '构建与测试-b001',
        children: ['folder-b001-frontend', 'cmd-b001-dev'],
      },
      'folder-b001-frontend': {
        id: 'folder-b001-frontend',
        repoId: 'repo-b001-workspace',
        type: 'folder',
        name: '前端构建-b001',
        children: ['cmd-b001-install'],
      },
      'folder-b001-ops': {
        id: 'folder-b001-ops',
        repoId: 'repo-b001-service',
        type: 'folder',
        name: '服务巡检-b001',
        children: ['cmd-b001-health'],
      },
      'folder-b002-inject-001': {
        id: 'folder-b002-inject-001',
        repoId: 'repo-e2e',
        type: 'folder',
        name: 'e2e 注入分组',
        children: ['cmd-b002-inject-001'],
      },
    },
  }
}

test('parseJsonOutput 解析单行与多行 JSON，空输出与坏 JSON 显式报错', () => {
  assert.deepEqual(parseJsonOutput('{"ok":true}\n', '单行输出'), { ok: true })
  assert.deepEqual(parseJsonOutput('{\n  "ok": true\n}\n', '多行输出'), { ok: true })
  assert.throws(() => parseJsonOutput('', '空输出'), /为空/u)
  assert.throws(() => parseJsonOutput('not-json', '坏输出'), /不是合法 JSON/u)
})

test('assertHealthPayload 校验 ok 与租约数据目录', () => {
  const expectedDir = path.join(os.tmpdir(), 'verify-testdata-data')
  assert.deepEqual(
    assertHealthPayload({ ok: true, dataDir: expectedDir, time: '2026-12-11T00:00:00Z' }, expectedDir),
    { dataDir: expectedDir },
  )
  assert.throws(() => assertHealthPayload({ ok: false, dataDir: expectedDir }, expectedDir), /ok 应为 true/u)
  assert.throws(() => assertHealthPayload(null, expectedDir), /不是对象/u)
  assert.throws(
    () => assertHealthPayload({ ok: true, dataDir: path.join(os.tmpdir(), 'other') }, expectedDir),
    /dataDir 与租约目录不一致/u,
  )
})

test('assertReposPayload 校验注入仓库、showcase 数量与合成路径', () => {
  const stats = assertReposPayload(reposPayload(), {
    total: 4,
    injectedRepoName: 'e2e 注入仓库',
    injectedRepoPath: 'workspaces/e2e-injected',
    showcaseCount: 3,
    showcaseSuffix: 'b001',
  })
  assert.deepEqual(stats, { total: 4, injectedRepoId: 'repo-e2e', showcaseRepos: 3 })

  const brokenPath = reposPayload()
  brokenPath.repos[0].path = '/absolute/path'
  assert.throws(
    () => assertReposPayload(brokenPath, {
      total: 4,
      injectedRepoName: 'e2e 注入仓库',
      injectedRepoPath: 'workspaces/e2e-injected',
      showcaseCount: 3,
      showcaseSuffix: 'b001',
    }),
    /不能是绝对路径/u,
  )
  assert.throws(
    () => assertReposPayload({ repos: [] }, {
      total: 4,
      injectedRepoName: 'e2e 注入仓库',
      injectedRepoPath: 'workspaces/e2e-injected',
      showcaseCount: 3,
      showcaseSuffix: 'b001',
    }),
    /仓库数量应为 4/u,
  )
})

test('assertCommandsPayload 校验注入命令、脚本与所属仓库', () => {
  const stats = assertCommandsPayload(commandsPayload(), {
    total: 7,
    repoIds: REPO_IDS,
    injectedCommandName: 'e2e 注入命令',
    injectedCommandScript: 'echo e2e-injected',
    showcaseCount: 6,
    showcaseSuffix: 'b001',
  })
  assert.deepEqual(stats, { total: 7, injectedCommandId: 'cmd-b002-inject-001' })

  const broken = commandsPayload()
  broken.commands[0].repoId = 'repo-missing'
  assert.throws(
    () => assertCommandsPayload(broken, {
      total: 7,
      repoIds: REPO_IDS,
      injectedCommandName: 'e2e 注入命令',
      injectedCommandScript: 'echo e2e-injected',
      showcaseCount: 6,
      showcaseSuffix: 'b001',
    }),
    /缺少所属仓库/u,
  )
})

test('assertCollectionsPayload 校验根节点、单向引用与注入分组', () => {
  const stats = assertCollectionsPayload(collectionsPayload(), {
    repoIds: REPO_IDS,
    commands: commandsPayload().commands,
    injectedCommandId: 'cmd-b002-inject-001',
    injectedFolderName: 'e2e 注入分组',
    expectedNodeCount: 8,
  })
  assert.deepEqual(stats, { nodes: 8, folders: 4 })

  const duplicated = collectionsPayload()
  duplicated.nodes['folder-b001-frontend'].children.push('cmd-b001-install')
  assert.throws(
    () => assertCollectionsPayload(duplicated, {
      repoIds: REPO_IDS,
      commands: commandsPayload().commands,
      injectedCommandId: 'cmd-b002-inject-001',
      injectedFolderName: 'e2e 注入分组',
      expectedNodeCount: 8,
    }),
    /被重复引用/u,
  )
})

test('assertQuickRunsPayload 与 assertSettingsPayload 校验真实读取载荷', () => {
  const commandIds = COMMAND_IDS
  assert.deepEqual(
    assertQuickRunsPayload({
      quickRuns: [
        { id: 'quickrun-b001-dev', name: '日常开发-b001', commandIds: commandIds.slice(0, 3) },
        { id: 'quickrun-b001-service', name: '服务巡检-b001', commandIds: commandIds.slice(3, 6) },
      ],
    }, { total: 2, commands: commandsPayload().commands }),
    { total: 2 },
  )
  assert.throws(
    () => assertQuickRunsPayload({ quickRuns: [{ id: 'q', commandIds: ['missing'] }] }, {
      total: 1,
      commands: commandsPayload().commands,
    }),
    /引用了不存在的命令/u,
  )

  assert.deepEqual(
    assertSettingsPayload({
      defaultCountdownSeconds: 17,
      customShells: [{ name: '演示终端-b001' }, { name: 'e2e 注入终端' }],
      externalApi: { enabled: false, port: 0 },
    }, {
      countdownSeconds: 17,
      customShells: 2,
      injectedShellName: 'e2e 注入终端',
    }),
    { countdownSeconds: 17, customShells: 2 },
  )
  assert.throws(
    () => assertSettingsPayload({
      defaultCountdownSeconds: 10,
      customShells: [{ name: 'e2e 注入终端' }],
      externalApi: { enabled: false, port: 0 },
    }, {
      countdownSeconds: 17,
      customShells: 1,
      injectedShellName: 'e2e 注入终端',
    }),
    /defaultCountdownSeconds 应为 17/u,
  )
})

test('冻结异常失败断言与租约回收断言', () => {
  assert.deepEqual(
    assertFutureVersionFailure(1, 'fatal data version 999 is newer than supported version 1', true),
    { status: 1, matched: true },
  )
  assert.throws(() => assertFutureVersionFailure(0, '', true), /应显式失败/u)
  assert.throws(
    () => assertFutureVersionFailure(1, 'fatal data version 999 is newer than supported version 1', false),
    /静默覆盖/u,
  )

  assert.deepEqual(
    assertCorruptReposFailure(1, 'fatal unexpected end of JSON input', true),
    { status: 1, matched: true },
  )
  assert.throws(() => assertCorruptReposFailure(1, 'fatal something else', true), /未报告 JSON 解析失败/u)
  assert.throws(() => assertCorruptReposFailure(null, '', true), /应显式失败/u)

  assert.deepEqual(assertLeaseAbsent([{ leaseId: 'l-1', name: 'other' }], 'l-2', 'target'), { activeLeases: 1 })
  assert.throws(() => assertLeaseAbsent([{ leaseId: 'l-2', name: 'other' }], 'l-2', 'target'), /仍残留/u)
  assert.throws(() => assertLeaseAbsent(null, 'l-2', 'target'), /data 必须是数组/u)
})
