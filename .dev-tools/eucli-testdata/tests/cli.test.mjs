import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { CLI_PATH, createTempRoot, readJsonFile, REPO_ROOT } from './test-helpers.mjs'

function runCli(args) {
  return spawnSync(process.execPath, [CLI_PATH, ...args], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: 120000,
    windowsHide: true,
    env: process.env,
  })
}

test('list --json 输出预设与主题清单并以 0 退出', () => {
  const result = runCli(['list', '--json'])
  assert.equal(result.status, 0, result.stderr)
  const payload = JSON.parse(result.stdout)
  assert.equal(payload.ok, true)
  assert.deepEqual(payload.presets.map((preset) => preset.name), ['fresh-empty', 'showcase', 'stress-runner'])
  assert.deepEqual(
    payload.topics.map((topic) => topic.name),
    ['base', 'bulk-commands', 'corrupt-and-legacy', 'custom-inject', 'workspace-showcase'],
  )
})

test('help 与无参数、未知子命令、未知参数的退出码', () => {
  const help = runCli(['help'])
  assert.equal(help.status, 0)
  assert.match(help.stdout, /eucli-testdata/u)

  const empty = runCli([])
  assert.equal(empty.status, 2)
  assert.match(empty.stderr, /用法/u)

  const unknown = runCli(['unknown'])
  assert.equal(unknown.status, 2)
  assert.match(unknown.stderr, /未知子命令/u)

  const unknownFlag = runCli(['list', '--bogus'])
  assert.equal(unknownFlag.status, 2)
  assert.match(unknownFlag.stderr, /不支持参数/u)
})

test('generate 参数错误以 2 退出', () => {
  const cases = [
    [],
    ['--out'],
    ['--out', path.join('x'), '--reset', '--append'],
    ['--out', path.join('x'), '--custom-file', 'a.json', '--custom-json', '{}'],
    ['--out', path.join('x'), '--scale', '0'],
    ['--out', path.join('x'), '--seed', 'abc'],
    ['--out', path.join('x'), '--topics', 'a,,b'],
    ['--out', path.join('x'), '--bogus'],
  ]
  for (const args of cases) {
    const result = runCli(['generate', ...args])
    assert.equal(result.status, 2, `参数 ${args.join(' ')} 应以 2 退出：${result.stderr}`)
    assert.match(result.stderr, /参数错误/u)
  }
})

test('运行期失败以 1 退出并支持 JSON 错误输出', (t) => {
  const tempRoot = createTempRoot(t)
  const missing = path.join(tempRoot, 'missing')
  const cleanResult = runCli(['clean', '--out', missing, '--json'])
  assert.equal(cleanResult.status, 1)
  const payload = JSON.parse(cleanResult.stderr)
  assert.equal(payload.ok, false)
  assert.match(payload.error, /目标目录不存在/u)

  const insideRepo = runCli(['generate', '--out', path.join(REPO_ROOT, '.tmp-testdata'), '--json'])
  assert.equal(insideRepo.status, 1)
  assert.match(JSON.parse(insideRepo.stderr).error, /仓库根目录内/u)

  const invalidSpec = runCli([
    'generate',
    '--out',
    path.join(tempRoot, 'invalid-spec'),
    '--topics',
    'custom-inject',
    '--custom-json',
    'not-json',
    '--json',
  ])
  assert.equal(invalidSpec.status, 1)
  assert.match(JSON.parse(invalidSpec.stderr).error, /不是合法 JSON/u)
})

test('generate 与 clean 成功流程，并支持 --custom-file', (t) => {
  const tempRoot = createTempRoot(t)
  const outDir = path.join(tempRoot, 'data')

  const generated = runCli(['generate', '--out', outDir, '--preset', 'showcase', '--json'])
  assert.equal(generated.status, 0, generated.stderr)
  const payload = JSON.parse(generated.stdout)
  assert.equal(payload.ok, true)
  assert.equal(payload.batchPrefix, 'b001')
  assert.deepEqual(payload.topics, ['base', 'workspace-showcase'])

  const specPath = path.join(tempRoot, 'custom.json')
  fs.writeFileSync(specPath, JSON.stringify({
    settings: { defaultCountdownSeconds: 21 },
  }))
  const custom = runCli([
    'generate',
    '--out',
    outDir,
    '--append',
    '--topics',
    'custom-inject',
    '--custom-file',
    specPath,
    '--json',
  ])
  assert.equal(custom.status, 0, custom.stderr)
  const customPayload = JSON.parse(custom.stdout)
  assert.equal(customPayload.batchPrefix, 'b002')
  const settings = readJsonFile(path.join(outDir, 'settings.json'))
  assert.equal(settings.defaultCountdownSeconds, 21)

  const listed = runCli(['list'])
  assert.equal(listed.status, 0)
  assert.match(listed.stdout, /showcase/u)

  const cleaned = runCli(['clean', '--out', outDir, '--json'])
  assert.equal(cleaned.status, 0, cleaned.stderr)
  assert.equal(JSON.parse(cleaned.stdout).removed, true)
  assert.equal(fs.existsSync(outDir), false)
})
