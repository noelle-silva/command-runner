import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const testsDir = path.dirname(fileURLToPath(import.meta.url))
const appDir = path.resolve(testsDir, '..', '..')

// 旧协议目录名在测试内按片段拼接：退役后仓库源码中不允许再出现该目录的字面量引用。
const RETIRED_PROTOCOL_DIR = ['.fast-window', 'dev', 'protocol'].join('-')
// 打包目录从 cf-adapter 改名成 package 后，旧目录名同样只以片段形式存在。
const RETIRED_PACKAGE_DIR_NAME = ['cf', 'adapter'].join('-')

const runManifestFile = 'eucli-run.json'
const appManifestFile = 'fw-app.json'
const adapterManifestFile = path.join('.dev-tools', 'adapter.toml')
// 打包与 CF 无关：适配器目录改名成 package，旧目录与旧编排脚本都必须退场。
const packageDir = path.join('.dev-tools', 'package')
const packageScript = path.join(packageDir, 'package.mjs')
const packageReadme = path.join(packageDir, 'README.md')
const retiredPackageDir = path.join('.dev-tools', RETIRED_PACKAGE_DIR_NAME)
const localScriptRefs = [packageScript, 'scripts/bump-app-version.mjs']
const retiredReleaseResidue = [
  'scripts/release-app.mjs',
  'scripts/lib/v5-app-publishing.mjs',
  'scripts/lib/v5-download-store.mjs',
  'scripts/lib/github-release-assets.mjs',
  path.join(RETIRED_PROTOCOL_DIR, '.env'),
]
const artifactKeys = ['name', 'path', 'sha256']
const forbiddenActionPrefixes = ['release', 'build', 'stage', 'sync-exe']
const forbiddenActionNames = [
  'dev',
  'helloworld',
  'version-patch',
  'version-minor',
  'version-major',
  // 直接在 main 工作区打包后不再有临时分支可退役，收尾动作随之退场。
  'package-cleanup',
]

function readJson(relPath) {
  return JSON.parse(readFileSync(path.join(appDir, relPath), 'utf8'))
}

function actionCommand(definition) {
  return typeof definition === 'string' ? definition : String(definition?.command ?? '')
}

function readText(relPath) {
  return readFileSync(path.join(appDir, relPath), 'utf8')
}

test('旧协议目录已退场，根目录发布清单齐备且均为合法 JSON', () => {
  assert.equal(existsSync(path.join(appDir, RETIRED_PROTOCOL_DIR)), false, '旧协议目录必须已删除')
  for (const rel of [appManifestFile, runManifestFile]) {
    assert.equal(existsSync(path.join(appDir, rel)), true, `缺少根目录清单: ${rel}`)
    const parsed = readJson(rel)
    assert.equal(parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed), true, `${rel} 必须是 JSON 对象`)
  }
})

test('eucli-run 声明发布契约动作且引用的本地脚本真实存在', () => {
  const actions = readJson(runManifestFile).actions
  for (const name of ['package', 'test', 'version-check', 'version-dry']) {
    assert.ok(Object.hasOwn(actions, name), `缺少动作: ${name}`)
  }

  const packageAction = actions.package
  assert.equal(typeof packageAction?.command, 'string', 'package 动作缺少命令')
  // 打包直接在 main 工作区进行，回执里不再有临时分支字段。
  assert.deepEqual(Object.keys(packageAction.artifact ?? {}).sort(), artifactKeys)
  assert.equal(actionCommand(packageAction).trim(), `node ${packageScript.replaceAll('\\', '/')}`, 'package 动作必须直接调用打包脚本')

  assert.equal(actionCommand(actions.test).trim(), 'npm run test', 'test 动作必须直接在仓库里跑测试')

  for (const scriptRel of localScriptRefs) {
    assert.equal(existsSync(path.join(appDir, scriptRel)), true, `动作引用的本地脚本不存在: ${scriptRel}`)
  }
  for (const definition of Object.values(actions)) {
    const match = /^node\s+(\.\/)?(\S+\.mjs)\b/.exec(actionCommand(definition).trim())
    if (!match) continue
    assert.equal(existsSync(path.join(appDir, match[2])), true, `动作引用的脚本不存在: ${match[2]}`)
  }
})

test('打包工具与 CF 编排彻底解耦：旧目录退场，新目录齐备', () => {
  assert.equal(existsSync(path.join(appDir, retiredPackageDir)), false, `打包目录已改名为 ${packageDir}，旧目录必须退场: ${retiredPackageDir}`)
  assert.equal(existsSync(path.join(appDir, packageScript)), true, `缺少打包脚本: ${packageScript}`)
  assert.equal(existsSync(path.join(appDir, packageReadme)), true, `缺少打包说明: ${packageReadme}`)
})

test('打包说明与适配器清单不再引用任何临时分支或 CF 编排', () => {
  // README 里出现这些字样就说明旧编排没清干净；CF 只在「与 CF 无关」的说明里出现。
  const forbiddenMentions = ['run-ephemeral', 'package-cleanup', '000-ephemeral', 'eucli-cf branch']
  for (const rel of [packageReadme, runManifestFile, adapterManifestFile]) {
    const text = readText(rel)
    for (const mention of forbiddenMentions) {
      assert.equal(text.includes(mention), false, `${rel} 不允许残留临时分支编排：${mention}`)
    }
  }
})

test('适配器清单为契约 4 且不声明任何开分支改写', () => {
  const manifestPath = path.join(appDir, adapterManifestFile)
  assert.equal(existsSync(manifestPath), true, `缺少适配器清单: ${adapterManifestFile}`)

  const text = readFileSync(manifestPath, 'utf8')
  const contracts = [...text.matchAll(/^\s*contract\s*=\s*(\d+)\s*$/gm)].map(match => Number(match[1]))
  assert.deepEqual(contracts, [4], `适配器清单必须只声明 contract = 4: ${adapterManifestFile}`)
  assert.equal(/^\s*\[\[(render|replace)\]\]/m.test(text), false, '本仓库实例身份与端口由启动参数决定，开分支不改写任何文件')
})

test('正式打包构建输出目录被 .gitignore 忽略', () => {
  const lines = readText('.gitignore')
    .split(/\r?\n/)
    .map(line => line.trim())
  assert.equal(lines.includes('.release-build/'), true, '.gitignore 必须显式忽略 .release-build/')
})

test('eucli-run 不携带发布、裸构建/启动与改源码升版动作，且无旧发布残留', () => {
  const actions = readJson(runManifestFile).actions
  for (const name of Object.keys(actions)) {
    assert.equal(
      forbiddenActionPrefixes.some(prefix => name.startsWith(prefix)),
      false,
      `动作清单不允许携带该动作: ${name}`,
    )
    assert.equal(forbiddenActionNames.includes(name), false, `动作清单不允许携带该动作: ${name}`)
  }
  for (const rel of retiredReleaseResidue) {
    assert.equal(existsSync(path.join(appDir, rel)), false, `仓库内不允许残留旧发布内容: ${rel}`)
  }
})

test('版本一致性校验通过且输出当前版本号', () => {
  const child = spawnSync(process.execPath, ['scripts/bump-app-version.mjs', '--check'], {
    cwd: appDir,
    encoding: 'utf8',
  })
  assert.equal(child.status, 0, child.stderr)
  const result = JSON.parse(child.stdout)
  assert.match(result.currentVersion, /^\d+\.\d+\.\d+$/)
})
