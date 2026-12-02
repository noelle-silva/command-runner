import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const libDir = path.join(appDir, 'scripts', 'lib')

// 真实仓库里可能有一份本地开发配置在跑，所以读取行为都在只含读取库与 dev 目录的临时副本里隔离验证。
function withTempApp(localConfig, fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-config-'))
  try {
    fs.mkdirSync(path.join(root, 'scripts', 'lib'), { recursive: true })
    fs.mkdirSync(path.join(root, 'dev'), { recursive: true })
    for (const name of ['dev-config.mjs', 'build-locations.mjs']) {
      fs.copyFileSync(path.join(libDir, name), path.join(root, 'scripts', 'lib', name))
    }
    if (localConfig !== undefined) {
      fs.writeFileSync(path.join(root, 'dev', 'dev.local.json'), localConfig)
    }
    return fn(root)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
}

function runIn(root, expression) {
  const lib = new URL(`file:///${path.join(root, 'scripts', 'lib', 'build-locations.mjs').replaceAll('\\', '/')}`).href
  return spawnSync(process.execPath, ['--input-type=module', '-e', `import * as lib from ${JSON.stringify(lib)}; console.log(${expression})`], {
    encoding: 'utf8',
  })
}

function outputIn(root, expression) {
  const child = runIn(root, expression)
  assert.equal(child.status, 0, child.stderr)
  return child.stdout.trim()
}

test('没有本地开发配置时三个位置都是仓库默认值', () => {
  withTempApp(undefined, root => {
    const raw = JSON.parse(outputIn(root, 'JSON.stringify(lib.resolveBuildLocations({}))'))
    assert.deepEqual(raw, {
      rustTargetDir: path.join(root, 'src-tauri', 'target'),
      packageOutDir: path.join(root, '.tmp', 'dist-v5-apps'),
      packageStageDir: null,
    })
  })
})

test('本地开发配置生效：相对路径按仓库根目录展开，绝对路径原样保留', () => {
  const absoluteOut = path.join(os.tmpdir(), 'dev-config-out')
  withTempApp(JSON.stringify({
    outputs: {
      rustTargetDir: 'build-target',
      packageOutDir: absoluteOut,
      packageStageDir: 'build-stage',
    },
  }), root => {
    const raw = JSON.parse(outputIn(root, 'JSON.stringify(lib.resolveBuildLocations({}))'))
    assert.deepEqual(raw, {
      rustTargetDir: path.join(root, 'build-target'),
      packageOutDir: absoluteOut,
      packageStageDir: path.join(root, 'build-stage'),
    })
    const env = JSON.parse(outputIn(root, `JSON.stringify(lib.applyCargoTargetEnv({}, lib.resolveBuildLocations({})))`))
    assert.equal(env.CARGO_TARGET_DIR, path.join(root, 'build-target'))
  })
})

test('只写一项时其余位置仍是默认值', () => {
  withTempApp(JSON.stringify({ outputs: { rustTargetDir: 'build-target' } }), root => {
    const raw = JSON.parse(outputIn(root, 'JSON.stringify(lib.resolveBuildLocations({}))'))
    assert.deepEqual(raw, {
      rustTargetDir: path.join(root, 'build-target'),
      packageOutDir: path.join(root, '.tmp', 'dist-v5-apps'),
      packageStageDir: null,
    })
  })
})

test('没有开发配置时环境里已有的 CARGO_TARGET_DIR 仍然照旧生效', () => {
  withTempApp(undefined, root => {
    const raw = JSON.parse(outputIn(root, 'JSON.stringify(lib.resolveBuildLocations({ CARGO_TARGET_DIR: "env-target" }))'))
    assert.equal(raw.rustTargetDir, path.join(root, 'env-target'))
  })
})

test('开发配置优先于环境变量', () => {
  withTempApp(JSON.stringify({ outputs: { rustTargetDir: 'config-target' } }), root => {
    const raw = JSON.parse(outputIn(root, 'JSON.stringify(lib.resolveBuildLocations({ CARGO_TARGET_DIR: "env-target" }))'))
    assert.equal(raw.rustTargetDir, path.join(root, 'config-target'))
  })
})

test('装配清单里按默认编译目录写的来源路径映射到实际编译目录', () => {
  withTempApp(JSON.stringify({ outputs: { rustTargetDir: 'build-target' } }), root => {
    const mapped = outputIn(root, `lib.resolveBuildInputPath(${JSON.stringify(root)}, 'src-tauri/target/release/app.exe', ${JSON.stringify(path.join(root, 'build-target'))})`)
    assert.equal(mapped, path.join(root, 'build-target', 'release', 'app.exe'))
    const untouched = outputIn(root, `lib.resolveBuildInputPath(${JSON.stringify(root)}, 'assets', ${JSON.stringify(path.join(root, 'build-target'))})`)
    assert.equal(untouched, path.join(root, 'assets'))
  })
})

test('文件不是合法 JSON 直接报错', () => {
  withTempApp('{ 这不是 JSON', root => {
    const child = runIn(root, 'JSON.stringify(lib.resolveBuildLocations({}))')
    assert.notEqual(child.status, 0)
    assert.match(child.stderr, /不是合法 JSON/)
  })
})

test('出现不认识的配置项直接报错，不静默忽略', () => {
  withTempApp(JSON.stringify({ outputs: { rustTargetDir: 'a', cacheDir: 'b' } }), root => {
    const child = runIn(root, 'JSON.stringify(lib.resolveBuildLocations({}))')
    assert.notEqual(child.status, 0)
    assert.match(child.stderr, /不认识的配置项 outputs\.cacheDir/)
  })
  withTempApp(JSON.stringify({ rustTargetDir: 'a' }), root => {
    const child = runIn(root, 'JSON.stringify(lib.resolveBuildLocations({}))')
    assert.notEqual(child.status, 0)
    assert.match(child.stderr, /不认识的配置项 rustTargetDir/)
  })
})

test('路径项写成空字符串直接报错', () => {
  withTempApp(JSON.stringify({ outputs: { packageOutDir: '  ' } }), root => {
    const child = runIn(root, 'JSON.stringify(lib.resolveBuildLocations({}))')
    assert.notEqual(child.status, 0)
    assert.match(child.stderr, /不能是空字符串/)
  })
})

test('示例配置能通过校验，可当模板照抄', () => {
  const template = fs.readFileSync(path.join(appDir, 'dev', 'dev.example.json'), 'utf8')
  withTempApp(template, root => {
    const raw = JSON.parse(outputIn(root, 'JSON.stringify(lib.resolveBuildLocations({}))'))
    assert.equal(raw.packageStageDir, 'E:\\Temp\\eucli-box-temp\\command-runner-stage')
    assert.equal(raw.packageOutDir, 'E:\\Temp\\eucli-box-temp\\command-runner-dist')
    assert.equal(raw.rustTargetDir, 'E:\\Temp\\eucli-box-temp\\command-runner-rust-target')
  })
})

test('本地开发配置不进 git，发版装配不引用它', () => {
  const check = spawnSync('git', ['check-ignore', '-q', '--', 'dev/dev.local.json'], { cwd: appDir })
  assert.equal(check.status, 0, 'dev/dev.local.json 必须被 .gitignore 忽略')

  const buildConfig = JSON.parse(fs.readFileSync(path.join(appDir, 'fw-app.build.json'), 'utf8'))
  for (const profile of Object.values(buildConfig.profiles)) {
    for (const file of profile.files) {
      assert.equal(String(file.from).startsWith('dev/'), false, `发版装配不允许引用开发配置: ${file.from}`)
    }
  }
  assert.equal(fs.existsSync(path.join(appDir, 'dev', 'README.md')), true)
  assert.equal(fs.existsSync(path.join(appDir, 'dev', 'dev.example.json')), true)
})
