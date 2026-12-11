import {
  addFolderNode,
  appendCommandToFolder,
  createCommandRecord,
  createCustomShellRecord,
  createRepoRecord,
  createRepoRootNode,
  createSettingsRecord,
  loadWorkspace,
  saveWorkspace,
} from '../engine/domain-io.mjs'
import { TestDataError } from '../engine/errors.mjs'
import { registerTopic } from '../engine/registry.mjs'
import { isNonEmptyString, isPlainObject } from '../engine/validation.mjs'

const TOP_LEVEL_KEYS = ['repos', 'commands', 'collections', 'settings']
const REPO_KEYS = [
  'name',
  'path',
  'shellId',
  'closeMode',
  'countdownSeconds',
  'runMode',
  'processOwnership',
  'placeholders',
]
const COMMAND_KEYS = [
  'repo',
  'name',
  'script',
  'note',
  'confirmBeforeRun',
  'confirmBeforeStop',
  'notifyOnComplete',
  'shellId',
  'closeMode',
  'countdownSeconds',
  'runMode',
  'processOwnership',
  'maxEmbeddedRuns',
  'placeholders',
  'parent',
]
const COLLECTION_KEYS = ['repo', 'name', 'parent']
const SETTINGS_KEYS = [
  'defaultShellId',
  'defaultCloseMode',
  'defaultCountdownSeconds',
  'defaultRunMode',
  'defaultProcessOwnership',
  'customShells',
  'externalApi',
]
const CUSTOM_SHELL_KEYS = ['name', 'exePath', 'argsTemplate']
const EXTERNAL_API_KEYS = ['enabled', 'port', 'apiKey']

const SPEC_EXAMPLE = `{
  "repos": [{ "name": "注入仓库", "path": "workspaces/injected" }],
  "collections": [{ "repo": "注入仓库", "name": "注入分组" }],
  "commands": [{ "repo": "注入仓库", "name": "注入命令", "script": "echo injected", "parent": "注入分组" }],
  "settings": { "defaultCountdownSeconds": 17 }
}`

function specError(message, cause) {
  return new TestDataError(`${message}\n示例：\n${SPEC_EXAMPLE}`, cause === undefined ? undefined : { cause })
}

function assertKnownKeys(value, allowed, label) {
  const unknown = Object.keys(value).filter((key) => !allowed.includes(key))
  if (unknown.length > 0) {
    throw specError(`${label} 含未知字段：${unknown.join('、')}；仅允许 ${allowed.join('、')}。`)
  }
}

function assertObject(value, label) {
  if (!isPlainObject(value)) {
    throw specError(`${label} 必须是对象。`)
  }
  return value
}

function assertArray(value, label) {
  if (!Array.isArray(value)) {
    throw specError(`${label} 必须是数组。`)
  }
  return value
}

function parseSpec(raw) {
  if (!isNonEmptyString(raw)) {
    throw specError('custom-inject 需要 JSON 规格：请通过 --custom-file 或 --custom-json 提供。')
  }

  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw specError(`custom-inject 规格不是合法 JSON：${detail}`, error)
  }
  assertObject(parsed, 'custom-inject 规格')
  assertKnownKeys(parsed, TOP_LEVEL_KEYS, 'custom-inject 规格')

  for (const key of TOP_LEVEL_KEYS) {
    if (parsed[key] === undefined) continue
    if (key === 'settings') {
      assertObject(parsed[key], 'custom-inject 规格的 settings')
    } else {
      assertArray(parsed[key], `custom-inject 规格的 ${key}`)
    }
  }

  const hasContent = TOP_LEVEL_KEYS.some((key) => {
    if (parsed[key] === undefined) return false
    if (key === 'settings') return Object.keys(parsed[key]).length > 0
    return parsed[key].length > 0
  })
  if (!hasContent) {
    throw specError(`custom-inject 规格为空：${TOP_LEVEL_KEYS.join('、')} 至少需要一个非空段。`)
  }

  const repos = parsed.repos === undefined ? [] : parsed.repos
  const commands = parsed.commands === undefined ? [] : parsed.commands
  const collections = parsed.collections === undefined ? [] : parsed.collections
  const settings = parsed.settings === undefined ? {} : parsed.settings

  repos.forEach((item, index) => {
    assertObject(item, `custom-inject 规格 repos[${index}]`)
    assertKnownKeys(item, REPO_KEYS, `custom-inject 规格 repos[${index}]`)
  })
  commands.forEach((item, index) => {
    assertObject(item, `custom-inject 规格 commands[${index}]`)
    assertKnownKeys(item, COMMAND_KEYS, `custom-inject 规格 commands[${index}]`)
  })
  collections.forEach((item, index) => {
    assertObject(item, `custom-inject 规格 collections[${index}]`)
    assertKnownKeys(item, COLLECTION_KEYS, `custom-inject 规格 collections[${index}]`)
  })
  assertKnownKeys(settings, SETTINGS_KEYS, 'custom-inject 规格 settings')
  if (settings.customShells !== undefined) {
    assertArray(settings.customShells, 'custom-inject 规格 settings.customShells')
    settings.customShells.forEach((item, index) => {
      assertObject(item, `custom-inject 规格 settings.customShells[${index}]`)
      assertKnownKeys(item, CUSTOM_SHELL_KEYS, `custom-inject 规格 settings.customShells[${index}]`)
    })
  }
  if (settings.externalApi !== undefined) {
    assertObject(settings.externalApi, 'custom-inject 规格 settings.externalApi')
    assertKnownKeys(settings.externalApi, EXTERNAL_API_KEYS, 'custom-inject 规格 settings.externalApi')
  }

  return { repos, commands, collections, settings }
}

function padded(index) {
  return String(index).padStart(3, '0')
}

function findRepoByName(workspace, name, label) {
  const repo = workspace.repos.repos.find((item) => item.name === name)
  if (!repo) {
    throw specError(`${label} 引用了未知仓库「${name}」。`)
  }
  return repo
}

function findFolderByName(workspace, repoId, name) {
  return Object.values(workspace.collections.nodes).find(
    (node) => node && node.repoId === repoId && node.id !== repoId && node.name === name,
  )
}

function resolveSpecParent(workspace, repo, rawParent, label) {
  if (rawParent === undefined || rawParent === null || rawParent === '') return undefined
  if (typeof rawParent !== 'string') {
    throw specError(`${label} 的 parent 必须是字符串或 null。`)
  }
  const folder = findFolderByName(workspace, repo.id, rawParent)
  if (!folder) {
    throw specError(`${label} 引用了仓库「${repo.name}」中不存在的收藏夹「${rawParent}」。`)
  }
  return folder.id
}

function applyRepos(context, workspace, specs) {
  let added = 0
  let reused = 0
  specs.forEach((spec, index) => {
    if (!isNonEmptyString(spec.name)) {
      throw specError(`custom-inject 规格 repos[${index}].name 必须是非空字符串。`)
    }
    const existing = workspace.repos.repos.find((repo) => repo.name === spec.name)
    if (existing) {
      reused += 1
      return
    }
    const repoId = `repo-${context.batchPrefix}-inject-${padded(index + 1)}`
    if (workspace.repos.repos.some((repo) => repo.id === repoId)) {
      throw specError(`custom-inject 生成的仓库 id 冲突：${repoId}。`)
    }
    const repoPath = spec.path === undefined
      ? `workspaces/injected/${context.batchPrefix}/repo-${padded(index + 1)}`
      : spec.path
    if (workspace.repos.repos.some((repo) => repo.path.toLowerCase() === String(repoPath).toLowerCase())) {
      throw specError(`custom-inject 规格 repos[${index}].path 与既有仓库路径重复：${repoPath}。`)
    }
    const repo = createRepoRecord(context, {
      id: repoId,
      name: spec.name,
      path: repoPath,
      shellId: spec.shellId,
      closeMode: spec.closeMode,
      countdownSeconds: spec.countdownSeconds,
      runMode: spec.runMode,
      processOwnership: spec.processOwnership,
      placeholders: spec.placeholders,
    })
    workspace.repos.repos.push(repo)
    createRepoRootNode(context, workspace, repo.id)
    added += 1
  })
  return { added, reused }
}

function applyCollections(context, workspace, specs) {
  let added = 0
  let reused = 0
  specs.forEach((spec, index) => {
    if (!isNonEmptyString(spec.repo)) {
      throw specError(`custom-inject 规格 collections[${index}].repo 必须是非空字符串。`)
    }
    if (!isNonEmptyString(spec.name)) {
      throw specError(`custom-inject 规格 collections[${index}].name 必须是非空字符串。`)
    }
    const repo = findRepoByName(workspace, spec.repo, `collections[${index}]`)
    const existing = findFolderByName(workspace, repo.id, spec.name)
    if (existing) {
      reused += 1
      return
    }
    const parentId = resolveSpecParent(workspace, repo, spec.parent, `collections[${index}]`)
    addFolderNode(context, workspace, {
      id: `folder-${context.batchPrefix}-inject-${padded(index + 1)}`,
      repoId: repo.id,
      name: spec.name,
      parentId: parentId === undefined ? repo.id : parentId,
    })
    added += 1
  })
  return { added, reused }
}

function applyCommands(context, workspace, specs) {
  let added = 0
  let reused = 0
  specs.forEach((spec, index) => {
    if (!isNonEmptyString(spec.repo)) {
      throw specError(`custom-inject 规格 commands[${index}].repo 必须是非空字符串。`)
    }
    if (!isNonEmptyString(spec.name)) {
      throw specError(`custom-inject 规格 commands[${index}].name 必须是非空字符串。`)
    }
    if (!isNonEmptyString(spec.script)) {
      throw specError(`custom-inject 规格 commands[${index}].script 必须是非空字符串。`)
    }
    const repo = findRepoByName(workspace, spec.repo, `commands[${index}]`)
    const existing = workspace.commands.commands.find(
      (command) => command.repoId === repo.id && command.name === spec.name,
    )
    if (existing) {
      reused += 1
      return
    }
    const command = createCommandRecord(context, {
      id: `cmd-${context.batchPrefix}-inject-${padded(index + 1)}`,
      repoId: repo.id,
      name: spec.name,
      script: spec.script,
      note: spec.note,
      confirmBeforeRun: spec.confirmBeforeRun,
      confirmBeforeStop: spec.confirmBeforeStop,
      notifyOnComplete: spec.notifyOnComplete,
      shellId: spec.shellId,
      closeMode: spec.closeMode,
      countdownSeconds: spec.countdownSeconds,
      runMode: spec.runMode,
      processOwnership: spec.processOwnership,
      maxEmbeddedRuns: spec.maxEmbeddedRuns,
      placeholders: spec.placeholders,
    })
    const occupied = new Set(repo.placeholders.map((item) => item.name))
    for (const item of workspace.commands.commands) {
      if (item.repoId !== repo.id) continue
      for (const placeholder of item.placeholders) occupied.add(placeholder.name)
    }
    for (const item of command.placeholders) {
      if (occupied.has(item.name)) {
        throw specError(
          `custom-inject 规格 commands[${index}] 的占位符「${item.name}」与仓库内已有定义冲突。`,
        )
      }
    }
    workspace.commands.commands.push(command)
    appendCommandToFolder(context, workspace, {
      repoId: repo.id,
      parentId: resolveSpecParent(workspace, repo, spec.parent, `commands[${index}]`),
      commandId: command.id,
    })
    added += 1
  })
  return { added, reused }
}

function applySettings(context, workspace, spec) {
  const existing = workspace.settings
  const providedFields = Object.keys(spec).length
  const customShells = [...existing.customShells]
  let customShellsAdded = 0
  const shellSpecs = spec.customShells === undefined ? [] : spec.customShells
  shellSpecs.forEach((shellSpec, index) => {
    if (!isNonEmptyString(shellSpec.name)) {
      throw specError(`custom-inject 规格 settings.customShells[${index}].name 必须是非空字符串。`)
    }
    if (customShells.some((shell) => shell.name === shellSpec.name)) return
    customShells.push(createCustomShellRecord({
      id: `custom-${context.batchPrefix}-inject-${padded(index + 1)}`,
      name: shellSpec.name,
      exePath: shellSpec.exePath,
      argsTemplate: shellSpec.argsTemplate,
    }))
    customShellsAdded += 1
  })

  const externalApi = spec.externalApi === undefined
    ? existing.externalApi
    : { ...existing.externalApi, ...spec.externalApi }

  workspace.settings = createSettingsRecord(context, {
    defaultShellId: spec.defaultShellId === undefined ? existing.defaultShellId : spec.defaultShellId,
    defaultCloseMode: spec.defaultCloseMode === undefined ? existing.defaultCloseMode : spec.defaultCloseMode,
    defaultCountdownSeconds: spec.defaultCountdownSeconds === undefined
      ? existing.defaultCountdownSeconds
      : spec.defaultCountdownSeconds,
    defaultRunMode: spec.defaultRunMode === undefined ? existing.defaultRunMode : spec.defaultRunMode,
    defaultProcessOwnership: spec.defaultProcessOwnership === undefined
      ? existing.defaultProcessOwnership
      : spec.defaultProcessOwnership,
    customShells,
    externalApi,
  })

  return { providedFields, customShellsAdded }
}

export const customInjectTopic = {
  name: 'custom-inject',
  category: 'custom',
  description: '参数化定向注入：按 JSON 规格新增仓库、收藏夹、命令与设置字段（同名去重）',
  standaloneRaw: false,
  generate(context) {
    const spec = parseSpec(context.customSpecRaw)
    const workspace = loadWorkspace(context)

    const repoStats = applyRepos(context, workspace, spec.repos)
    const collectionStats = applyCollections(context, workspace, spec.collections)
    const commandStats = applyCommands(context, workspace, spec.commands)
    const settingsStats = applySettings(context, workspace, spec.settings)

    saveWorkspace(context, workspace)

    return {
      counts: {
        reposAdded: repoStats.added,
        reposReused: repoStats.reused,
        collectionsAdded: collectionStats.added,
        collectionsReused: collectionStats.reused,
        commandsAdded: commandStats.added,
        commandsReused: commandStats.reused,
        customShellsAdded: settingsStats.customShellsAdded,
        settingsFields: settingsStats.providedFields,
      },
      notes: ['custom-inject 按名称去重，重复追加不会产生重复实体'],
    }
  },
}

registerTopic(customInjectTopic)
