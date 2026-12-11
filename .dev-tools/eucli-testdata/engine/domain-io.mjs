import fs from 'node:fs'
import path from 'node:path'
import { writeJsonAtomic } from './atomic-file.mjs'
import { TestDataError } from './errors.mjs'
import {
  assertNonEmptyString,
  isNonEmptyString,
  isPlainObject,
} from './validation.mjs'

// 真实数据文件名与 backend-go/main.go 的常量完全一致。
export const DATA_FILES = Object.freeze({
  meta: '_meta.json',
  migrations: '_migrations.json',
  repos: 'repos.json',
  commands: 'commands.json',
  collections: 'collections.json',
  quickRuns: 'quick-runs.json',
  settings: 'settings.json',
})

export const CLOSE_MODES = Object.freeze(['keep-open', 'countdown', 'close-immediately'])
export const RUN_MODES = Object.freeze(['console', 'embedded'])
export const PROCESS_OWNERSHIPS = Object.freeze(['detached', 'attached'])
export const PLACEHOLDER_VALUE_MODES = Object.freeze(['select', 'input'])
export const BUILTIN_SHELL_IDS = Object.freeze(['cmd', 'powershell', 'pwsh', 'git-bash', 'wsl'])

export const DEFAULT_SETTINGS = Object.freeze({
  defaultShellId: 'cmd',
  defaultCloseMode: 'keep-open',
  defaultCountdownSeconds: 10,
  defaultRunMode: 'console',
  defaultProcessOwnership: 'detached',
})

const MIN_COUNTDOWN_SECONDS = 1
const MAX_COUNTDOWN_SECONDS = 3600
const MIN_EMBEDDED_RUN_LIMIT = 1
const MAX_EMBEDDED_RUN_LIMIT = 99
const ABSOLUTE_PATH_PATTERN = /^(?:[A-Za-z]:[\\/]|[\\/])/u
const DRIVE_PREFIX_PATTERN = /^[A-Za-z]:/u

function requireBoolean(value, label) {
  if (typeof value !== 'boolean') {
    throw new TestDataError(`${label} 必须是布尔值`)
  }
  return value
}

function requireString(value, label) {
  if (typeof value !== 'string') {
    throw new TestDataError(`${label} 必须是字符串`)
  }
  return value
}

function requireSafeInteger(value, label) {
  if (!Number.isSafeInteger(value)) {
    throw new TestDataError(`${label} 必须是安全整数`)
  }
  return value
}

function requireCountdownSeconds(value, label) {
  requireSafeInteger(value, label)
  if (value !== 0 && (value < MIN_COUNTDOWN_SECONDS || value > MAX_COUNTDOWN_SECONDS)) {
    throw new TestDataError(`${label} 必须在 ${MIN_COUNTDOWN_SECONDS}-${MAX_COUNTDOWN_SECONDS} 之间，或为 0`)
  }
  return value
}

function requireEmbeddedRunLimit(value, label) {
  requireSafeInteger(value, label)
  if (value !== 0 && (value < MIN_EMBEDDED_RUN_LIMIT || value > MAX_EMBEDDED_RUN_LIMIT)) {
    throw new TestDataError(`${label} 必须在 ${MIN_EMBEDDED_RUN_LIMIT}-${MAX_EMBEDDED_RUN_LIMIT} 之间，或为 0`)
  }
  return value
}

export function assertCloseMode(value, label) {
  if (!CLOSE_MODES.includes(value)) {
    throw new TestDataError(`${label} 非法：${String(value)}；合法值：${CLOSE_MODES.join('、')}`)
  }
  return value
}

export function assertRunMode(value, label) {
  if (!RUN_MODES.includes(value)) {
    throw new TestDataError(`${label} 非法：${String(value)}；合法值：${RUN_MODES.join('、')}`)
  }
  return value
}

export function assertProcessOwnership(value, label, options = {}) {
  const allowed = options.allowEmpty ? ['', ...PROCESS_OWNERSHIPS] : PROCESS_OWNERSHIPS
  if (!allowed.includes(value)) {
    throw new TestDataError(`${label} 非法：${String(value)}；合法值：${allowed.join('、')}`)
  }
  return value
}

export function isKnownShellId(value) {
  return typeof value === 'string'
    && (BUILTIN_SHELL_IDS.includes(value) || value.startsWith('custom-'))
}

function requireShellId(value, label) {
  if (typeof value !== 'string') {
    throw new TestDataError(`${label} 必须是字符串`)
  }
  if (value !== '' && !isKnownShellId(value)) {
    throw new TestDataError(`${label} 非法：${value}`)
  }
  return value
}

// 测试数据中的路径必须是安全合成相对标识：绝不出现宿主机绝对盘符路径。
export function assertSyntheticRelativePath(value, label) {
  assertNonEmptyString(value, label)
  if (ABSOLUTE_PATH_PATTERN.test(value) || DRIVE_PREFIX_PATTERN.test(value)) {
    throw new TestDataError(`${label} 必须是相对路径，实际为：${value}`)
  }
  const normalized = value.replaceAll('\\', '/')
  const segments = normalized.split('/')
  if (segments.some((segment) => segment === '..' || segment === '')) {
    throw new TestDataError(`${label} 不能包含空段或 .. 段：${value}`)
  }
  return normalized
}

export function normalizePlaceholders(raw, label = '占位符') {
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw)) {
    throw new TestDataError(`${label} 必须是数组`)
  }
  const seenNames = new Set()
  return raw.map((item, index) => {
    const itemLabel = `${label}[${index}]`
    if (!isPlainObject(item)) {
      throw new TestDataError(`${itemLabel} 必须是对象`)
    }
    assertNonEmptyString(item.name, `${itemLabel}.name`)
    const name = item.name.trim()
    if (name.includes('{') || name.includes('}')) {
      throw new TestDataError(`${itemLabel}.name 不能包含花括号`)
    }
    if (/[\r\n]/u.test(name)) {
      throw new TestDataError(`${itemLabel}.name 不能包含换行`)
    }
    if (seenNames.has(name)) {
      throw new TestDataError(`占位符「${name}」重复注册`)
    }
    seenNames.add(name)

    let valueMode = item.valueMode === undefined ? 'select' : item.valueMode
    if (valueMode === '') valueMode = 'select'
    if (!PLACEHOLDER_VALUE_MODES.includes(valueMode)) {
      throw new TestDataError(`${itemLabel}.valueMode 非法：${String(item.valueMode)}`)
    }
    if (!Array.isArray(item.values)) {
      throw new TestDataError(`${itemLabel}.values 必须是字符串数组`)
    }
    const rawValues = item.values.map((value, valueIndex) => {
      if (typeof value !== 'string') {
        throw new TestDataError(`${itemLabel}.values[${valueIndex}] 必须是字符串`)
      }
      return value
    })

    let values
    if (valueMode === 'select') {
      const seenValues = new Set()
      values = rawValues.map((value, valueIndex) => {
        const trimmed = value.trim()
        if (trimmed === '') {
          throw new TestDataError(`${itemLabel}.values[${valueIndex}] 不能为空`)
        }
        if (/[\r\n]/u.test(trimmed)) {
          throw new TestDataError(`${itemLabel}.values[${valueIndex}] 不能包含换行`)
        }
        if (seenValues.has(trimmed)) {
          throw new TestDataError(`占位符「${name}」的候选值重复：${trimmed}`)
        }
        seenValues.add(trimmed)
        return trimmed
      })
      if (values.length === 0) {
        throw new TestDataError(`占位符「${name}」至少需要一个候选值`)
      }
    } else {
      values = rawValues
    }
    return { name, valueMode, values }
  })
}

export function createRepoRecord(context, options) {
  assertNonEmptyString(options.id, 'repo.id')
  assertNonEmptyString(options.name, 'repo.name')
  const repoPath = assertSyntheticRelativePath(options.path, 'repo.path')
  return {
    id: options.id,
    name: options.name.trim(),
    path: repoPath,
    shellId: requireShellId(options.shellId === undefined ? '' : options.shellId, 'repo.shellId'),
    closeMode: assertCloseMode(options.closeMode === undefined ? 'keep-open' : options.closeMode, 'repo.closeMode'),
    countdownSeconds: requireCountdownSeconds(
      options.countdownSeconds === undefined ? 0 : options.countdownSeconds,
      'repo.countdownSeconds',
    ),
    runMode: assertRunMode(options.runMode === undefined ? 'console' : options.runMode, 'repo.runMode'),
    processOwnership: assertProcessOwnership(
      options.processOwnership === undefined ? 'detached' : options.processOwnership,
      'repo.processOwnership',
    ),
    placeholders: normalizePlaceholders(options.placeholders, 'repo.placeholders'),
    createdAt: context.baseTimeISO,
  }
}

export function createCommandRecord(context, options) {
  assertNonEmptyString(options.id, 'command.id')
  assertNonEmptyString(options.repoId, 'command.repoId')
  assertNonEmptyString(options.name, 'command.name')
  assertNonEmptyString(options.script, 'command.script')
  return {
    id: options.id,
    repoId: options.repoId,
    name: options.name.trim(),
    script: options.script,
    note: options.note === undefined ? '' : requireString(options.note, 'command.note').trim(),
    confirmBeforeRun: requireBoolean(
      options.confirmBeforeRun === undefined ? false : options.confirmBeforeRun,
      'command.confirmBeforeRun',
    ),
    confirmBeforeStop: requireBoolean(
      options.confirmBeforeStop === undefined ? false : options.confirmBeforeStop,
      'command.confirmBeforeStop',
    ),
    notifyOnComplete: requireBoolean(
      options.notifyOnComplete === undefined ? false : options.notifyOnComplete,
      'command.notifyOnComplete',
    ),
    shellId: requireShellId(options.shellId === undefined ? '' : options.shellId, 'command.shellId'),
    closeMode: options.closeMode === undefined || options.closeMode === ''
      ? ''
      : assertCloseMode(options.closeMode, 'command.closeMode'),
    countdownSeconds: requireCountdownSeconds(
      options.countdownSeconds === undefined ? 0 : options.countdownSeconds,
      'command.countdownSeconds',
    ),
    runMode: options.runMode === undefined || options.runMode === ''
      ? ''
      : assertRunMode(options.runMode, 'command.runMode'),
    processOwnership: assertProcessOwnership(
      options.processOwnership === undefined ? '' : options.processOwnership,
      'command.processOwnership',
      { allowEmpty: true },
    ),
    maxEmbeddedRuns: requireEmbeddedRunLimit(
      options.maxEmbeddedRuns === undefined ? 0 : options.maxEmbeddedRuns,
      'command.maxEmbeddedRuns',
    ),
    placeholders: normalizePlaceholders(options.placeholders, 'command.placeholders'),
    createdAt: context.baseTimeISO,
    updatedAt: context.baseTimeISO,
  }
}

export function createCollectionNode(context, options) {
  assertNonEmptyString(options.id, 'collection.id')
  assertNonEmptyString(options.repoId, 'collection.repoId')
  if (options.type !== 'folder') {
    throw new TestDataError(`collection.type 只能是 folder，实际为：${String(options.type)}`)
  }
  if (typeof options.name !== 'string') {
    throw new TestDataError('collection.name 必须是字符串')
  }
  if (options.name === '' && options.id !== options.repoId) {
    throw new TestDataError('只有仓库根节点的 collection.name 可以为空')
  }
  if (!Array.isArray(options.children)) {
    throw new TestDataError('collection.children 必须是字符串数组')
  }
  const seen = new Set()
  const children = options.children.map((childId, index) => {
    assertNonEmptyString(childId, `collection.children[${index}]`)
    if (seen.has(childId)) {
      throw new TestDataError(`collection.children 包含重复引用：${childId}`)
    }
    seen.add(childId)
    return childId
  })
  return {
    id: options.id,
    repoId: options.repoId,
    type: 'folder',
    name: options.name,
    children,
    createdAt: context.baseTimeISO,
    updatedAt: context.baseTimeISO,
  }
}

export function createQuickRunRecord(context, options) {
  assertNonEmptyString(options.id, 'quickRun.id')
  assertNonEmptyString(options.name, 'quickRun.name')
  if (!Array.isArray(options.commandIds) || options.commandIds.length === 0) {
    throw new TestDataError('quickRun.commandIds 必须是非空字符串数组')
  }
  const seen = new Set()
  const commandIds = options.commandIds.map((commandId, index) => {
    assertNonEmptyString(commandId, `quickRun.commandIds[${index}]`)
    if (seen.has(commandId)) {
      throw new TestDataError(`quickRun.commandIds 包含重复引用：${commandId}`)
    }
    seen.add(commandId)
    return commandId
  })
  return {
    id: options.id,
    name: options.name.trim(),
    commandIds,
    createdAt: context.baseTimeISO,
    updatedAt: context.baseTimeISO,
  }
}

export function createCustomShellRecord(options) {
  assertNonEmptyString(options.id, 'customShell.id')
  if (!options.id.startsWith('custom-')) {
    throw new TestDataError(`customShell.id 必须以 custom- 开头：${options.id}`)
  }
  assertNonEmptyString(options.name, 'customShell.name')
  const exePath = assertSyntheticRelativePath(options.exePath, 'customShell.exePath')
  const argsTemplate = requireString(
    options.argsTemplate === undefined ? '{command}' : options.argsTemplate,
    'customShell.argsTemplate',
  ).trim()
  if (!argsTemplate.includes('{command}')) {
    throw new TestDataError('customShell.argsTemplate 必须包含 {command} 占位符')
  }
  return {
    id: options.id,
    name: options.name.trim(),
    exePath,
    argsTemplate,
  }
}

export function normalizeCustomShells(raw, label = 'settings.customShells') {
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw)) {
    throw new TestDataError(`${label} 必须是数组`)
  }
  const seenIds = new Set()
  const seenNames = new Set()
  return raw.map((item, index) => {
    if (!isPlainObject(item)) {
      throw new TestDataError(`${label}[${index}] 必须是对象`)
    }
    const shell = createCustomShellRecord(item)
    if (seenIds.has(shell.id)) {
      throw new TestDataError(`${label} 包含重复 id：${shell.id}`)
    }
    seenIds.add(shell.id)
    if (seenNames.has(shell.name)) {
      throw new TestDataError(`${label} 包含重复名称：${shell.name}`)
    }
    seenNames.add(shell.name)
    return shell
  })
}

function normalizeExternalApi(raw) {
  if (raw === undefined || raw === null) {
    return { enabled: false, port: 0, apiKey: '' }
  }
  if (!isPlainObject(raw)) {
    throw new TestDataError('settings.externalApi 必须是对象')
  }
  const enabled = requireBoolean(
    raw.enabled === undefined ? false : raw.enabled,
    'settings.externalApi.enabled',
  )
  const port = requireSafeInteger(
    raw.port === undefined ? 0 : raw.port,
    'settings.externalApi.port',
  )
  if (port !== 0 && (port < 1 || port > 65535)) {
    throw new TestDataError('settings.externalApi.port 必须在 1-65535 之间，或为 0')
  }
  if (enabled && port === 0) {
    throw new TestDataError('settings.externalApi 启用时必须提供 1-65535 的端口')
  }
  const apiKey = requireString(
    raw.apiKey === undefined ? '' : raw.apiKey,
    'settings.externalApi.apiKey',
  )
  return { enabled, port, apiKey }
}

export function createSettingsRecord(context, overrides = {}) {
  const customShells = normalizeCustomShells(overrides.customShells)
  const defaultShellId = requireShellId(
    overrides.defaultShellId === undefined ? DEFAULT_SETTINGS.defaultShellId : overrides.defaultShellId,
    'settings.defaultShellId',
  )
  if (defaultShellId === '') {
    throw new TestDataError('settings.defaultShellId 不能为空')
  }
  if (defaultShellId.startsWith('custom-') && !customShells.some((shell) => shell.id === defaultShellId)) {
    throw new TestDataError(`settings.defaultShellId 指向未注册的自定义终端：${defaultShellId}`)
  }
  const countdownSeconds = requireSafeInteger(
    overrides.defaultCountdownSeconds === undefined
      ? DEFAULT_SETTINGS.defaultCountdownSeconds
      : overrides.defaultCountdownSeconds,
    'settings.defaultCountdownSeconds',
  )
  if (countdownSeconds < MIN_COUNTDOWN_SECONDS || countdownSeconds > MAX_COUNTDOWN_SECONDS) {
    throw new TestDataError(
      `settings.defaultCountdownSeconds 必须在 ${MIN_COUNTDOWN_SECONDS}-${MAX_COUNTDOWN_SECONDS} 之间`,
    )
  }
  return {
    schemaVersion: context.dataSchemaVersion,
    dataVersion: context.dataVersion,
    defaultShellId,
    defaultCloseMode: assertCloseMode(
      overrides.defaultCloseMode === undefined ? DEFAULT_SETTINGS.defaultCloseMode : overrides.defaultCloseMode,
      'settings.defaultCloseMode',
    ),
    defaultCountdownSeconds: countdownSeconds,
    defaultRunMode: assertRunMode(
      overrides.defaultRunMode === undefined ? DEFAULT_SETTINGS.defaultRunMode : overrides.defaultRunMode,
      'settings.defaultRunMode',
    ),
    defaultProcessOwnership: assertProcessOwnership(
      overrides.defaultProcessOwnership === undefined
        ? DEFAULT_SETTINGS.defaultProcessOwnership
        : overrides.defaultProcessOwnership,
      'settings.defaultProcessOwnership',
    ),
    customShells,
    externalApi: normalizeExternalApi(overrides.externalApi),
    updatedAt: context.baseTimeISO,
  }
}

// ---------------------------------------------------------------------------
// 读写：所有文件都先校验契约版本，版本不一致立即拒绝。
// ---------------------------------------------------------------------------

export function dataFilePath(outDir, fileName) {
  return path.join(outDir, fileName)
}

function readJsonObjectFile(filePath, label) {
  let payload
  try {
    payload = fs.readFileSync(filePath, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') {
      throw new TestDataError(`${label}不存在：${filePath}`)
    }
    throw new TestDataError(`读取${label}失败：${filePath}`, { cause: error })
  }
  let parsed
  try {
    parsed = JSON.parse(payload)
  } catch (error) {
    throw new TestDataError(`${label}不是合法 JSON：${filePath}`, { cause: error })
  }
  if (!isPlainObject(parsed)) {
    throw new TestDataError(`${label}必须是对象：${filePath}`)
  }
  return parsed
}

export function assertDocumentVersions(doc, context, label) {
  if (doc.schemaVersion !== context.dataSchemaVersion) {
    throw new TestDataError(
      `${label} schemaVersion=${String(doc.schemaVersion)} 与当前仓库 ` +
        `dataSchemaVersion=${context.dataSchemaVersion} 不一致，拒绝复用`,
    )
  }
  if (doc.dataVersion !== context.dataVersion) {
    throw new TestDataError(
      `${label} dataVersion=${String(doc.dataVersion)} 与当前仓库 ` +
        `dataVersion=${context.dataVersion} 不一致，拒绝复用`,
    )
  }
}

function readVersionedDocument(context, fileName, label) {
  const filePath = dataFilePath(context.outDir, fileName)
  const doc = readJsonObjectFile(filePath, label)
  assertDocumentVersions(doc, context, label)
  return doc
}

export function readMetaDoc(context) {
  const doc = readVersionedDocument(context, DATA_FILES.meta, '数据契约元信息')
  if (!isNonEmptyString(doc.updatedAt)) {
    throw new TestDataError('数据契约元信息 updatedAt 必须是非空字符串')
  }
  return doc
}

export function readMigrationsDoc(context) {
  const doc = readVersionedDocument(context, DATA_FILES.migrations, '数据迁移账本')
  if (!Array.isArray(doc.applied)) {
    throw new TestDataError('数据迁移账本 applied 必须是数组')
  }
  return doc
}

export function readReposDoc(context) {
  const doc = readVersionedDocument(context, DATA_FILES.repos, '仓库文档')
  if (!Array.isArray(doc.repos)) {
    throw new TestDataError('仓库文档 repos 必须是数组')
  }
  return doc
}

export function readCommandsDoc(context) {
  const doc = readVersionedDocument(context, DATA_FILES.commands, '命令文档')
  if (!Array.isArray(doc.commands)) {
    throw new TestDataError('命令文档 commands 必须是数组')
  }
  return doc
}

export function readCollectionsDoc(context) {
  const doc = readVersionedDocument(context, DATA_FILES.collections, '收藏夹文档')
  if (!isPlainObject(doc.nodes)) {
    throw new TestDataError('收藏夹文档 nodes 必须是对象')
  }
  return doc
}

export function readQuickRunsDoc(context) {
  const doc = readVersionedDocument(context, DATA_FILES.quickRuns, '快捷运行文档')
  if (!Array.isArray(doc.quickRuns)) {
    throw new TestDataError('快捷运行文档 quickRuns 必须是数组')
  }
  return doc
}

export function readSettingsDoc(context) {
  const doc = readVersionedDocument(context, DATA_FILES.settings, '设置文档')
  if (!Array.isArray(doc.customShells)) {
    throw new TestDataError('设置文档 customShells 必须是数组')
  }
  if (!isPlainObject(doc.externalApi)) {
    throw new TestDataError('设置文档 externalApi 必须是对象')
  }
  return doc
}

export function writeMetaDocuments(context) {
  writeJsonAtomic(dataFilePath(context.outDir, DATA_FILES.meta), {
    schemaVersion: context.dataSchemaVersion,
    dataVersion: context.dataVersion,
    updatedAt: context.baseTimeISO,
  })
  writeJsonAtomic(dataFilePath(context.outDir, DATA_FILES.migrations), {
    schemaVersion: context.dataSchemaVersion,
    dataVersion: context.dataVersion,
    applied: [],
  })
}

export function writeReposDoc(context, doc) {
  writeJsonAtomic(dataFilePath(context.outDir, DATA_FILES.repos), {
    schemaVersion: context.dataSchemaVersion,
    dataVersion: context.dataVersion,
    repos: doc.repos,
  })
}

export function writeCommandsDoc(context, doc) {
  writeJsonAtomic(dataFilePath(context.outDir, DATA_FILES.commands), {
    schemaVersion: context.dataSchemaVersion,
    dataVersion: context.dataVersion,
    commands: doc.commands,
  })
}

export function writeCollectionsDoc(context, doc) {
  writeJsonAtomic(dataFilePath(context.outDir, DATA_FILES.collections), {
    schemaVersion: context.dataSchemaVersion,
    dataVersion: context.dataVersion,
    nodes: doc.nodes,
  })
}

export function writeQuickRunsDoc(context, doc) {
  writeJsonAtomic(dataFilePath(context.outDir, DATA_FILES.quickRuns), {
    schemaVersion: context.dataSchemaVersion,
    dataVersion: context.dataVersion,
    quickRuns: doc.quickRuns,
  })
}

export function writeSettingsDoc(context, doc) {
  writeJsonAtomic(dataFilePath(context.outDir, DATA_FILES.settings), doc)
}

export function loadWorkspace(context) {
  return {
    repos: readReposDoc(context),
    commands: readCommandsDoc(context),
    collections: readCollectionsDoc(context),
    quickRuns: readQuickRunsDoc(context),
    settings: readSettingsDoc(context),
  }
}

export function saveWorkspace(context, workspace) {
  writeReposDoc(context, workspace.repos)
  writeCommandsDoc(context, workspace.commands)
  writeCollectionsDoc(context, workspace.collections)
  writeQuickRunsDoc(context, workspace.quickRuns)
  writeSettingsDoc(context, workspace.settings)
}

// ---------------------------------------------------------------------------
// 收藏夹树操作：nodes 只存收藏夹（含每个仓库的隐式根节点，根 id = repoId）。
// ---------------------------------------------------------------------------

export function createRepoRootNode(context, workspace, repoId) {
  const nodes = workspace.collections.nodes
  const existing = nodes[repoId]
  if (existing) {
    if (existing.type !== 'folder' || existing.repoId !== repoId) {
      throw new TestDataError(`仓库根节点被非收藏夹占用：${repoId}`)
    }
    return existing
  }
  const root = createCollectionNode(context, {
    id: repoId,
    repoId,
    type: 'folder',
    name: '',
    children: [],
  })
  nodes[repoId] = root
  return root
}

export function addFolderNode(context, workspace, options) {
  const nodes = workspace.collections.nodes
  if (nodes[options.id]) {
    throw new TestDataError(`收藏夹 id 已存在：${options.id}`)
  }
  const parentId = options.parentId === undefined ? options.repoId : options.parentId
  const parent = nodes[parentId]
  if (!parent || parent.type !== 'folder' || parent.repoId !== options.repoId) {
    throw new TestDataError(`收藏夹父节点不存在或不属于该仓库：${parentId}`)
  }
  const node = createCollectionNode(context, {
    id: options.id,
    repoId: options.repoId,
    type: 'folder',
    name: options.name,
    children: [],
  })
  nodes[node.id] = node
  parent.children.push(node.id)
  parent.updatedAt = context.baseTimeISO
  return node
}

export function appendCommandToFolder(context, workspace, options) {
  const nodes = workspace.collections.nodes
  const parentId = options.parentId === undefined || options.parentId === ''
    ? options.repoId
    : options.parentId
  const parent = nodes[parentId]
  if (!parent || parent.type !== 'folder' || parent.repoId !== options.repoId) {
    throw new TestDataError(`命令挂载的收藏夹不存在或不属于该仓库：${parentId}`)
  }
  if (parent.children.includes(options.commandId)) {
    throw new TestDataError(`收藏夹已包含该命令引用：${options.commandId}`)
  }
  parent.children.push(options.commandId)
  parent.updatedAt = context.baseTimeISO
}
