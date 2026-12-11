import fs from 'node:fs'
import path from 'node:path'
import { writeFileAtomic, writeJsonAtomic } from '../engine/atomic-file.mjs'
import { DATA_FILES } from '../engine/domain-io.mjs'
import { TestDataError } from '../engine/errors.mjs'
import { registerTopic } from '../engine/registry.mjs'
import { isPlainObject } from '../engine/validation.mjs'

// 冻结快照的展示时间与版本取值：绝不随当前时钟或随机源变化。
const FROZEN_TIMESTAMP = '2024-01-01T00:00:00Z'
const FUTURE_DATA_VERSION = 999
const ALL_VARIANTS_SELECTOR = 'all-variants'

const VARIANT_NAMES = Object.freeze(['corrupt-repos', 'corrupt-settings', 'future-version'])
const LEGAL_VARIANTS = Object.freeze([...VARIANT_NAMES, ALL_VARIANTS_SELECTOR])
const LEGAL_VARIANTS_TEXT = LEGAL_VARIANTS.join('、')

function variantError(reason) {
  return new TestDataError(`corrupt-and-legacy ${reason}；合法变体：${LEGAL_VARIANTS_TEXT}`)
}

function legalMeta(context) {
  return {
    schemaVersion: context.dataSchemaVersion,
    dataVersion: context.dataVersion,
    updatedAt: FROZEN_TIMESTAMP,
  }
}

function legalMigrations(context) {
  return {
    schemaVersion: context.dataSchemaVersion,
    dataVersion: context.dataVersion,
    applied: [],
  }
}

function legalSettings(context) {
  return {
    schemaVersion: context.dataSchemaVersion,
    dataVersion: context.dataVersion,
    defaultShellId: 'cmd',
    defaultCloseMode: 'keep-open',
    defaultCountdownSeconds: 10,
    defaultRunMode: 'console',
    defaultProcessOwnership: 'detached',
    customShells: [],
    externalApi: { enabled: false, port: 0, apiKey: '' },
    updatedAt: FROZEN_TIMESTAMP,
  }
}

function futureMeta(context) {
  return {
    schemaVersion: context.dataSchemaVersion,
    dataVersion: FUTURE_DATA_VERSION,
    updatedAt: FROZEN_TIMESTAMP,
  }
}

function futureMigrations(context) {
  return {
    schemaVersion: context.dataSchemaVersion,
    dataVersion: FUTURE_DATA_VERSION,
    applied: [],
  }
}

// 损坏样本只破坏目标文件，其余文件保持完整合法，便于真实侧车精确命中单一失败路径。
function corruptReposText(context) {
  return `{
  "schemaVersion": ${context.dataSchemaVersion},
  "dataVersion": ${context.dataVersion},
  "repos": [
`
}

function corruptSettingsText(context) {
  return `{
  "schemaVersion": ${context.dataSchemaVersion},
  "dataVersion": ${context.dataVersion},
  "defaultShellId": "cmd",
  "customShells": [
`
}

function legalEmptyFiles(context) {
  return {
    [DATA_FILES.repos]: { kind: 'json', value: { schemaVersion: context.dataSchemaVersion, dataVersion: context.dataVersion, repos: [] } },
    [DATA_FILES.commands]: { kind: 'json', value: { schemaVersion: context.dataSchemaVersion, dataVersion: context.dataVersion, commands: [] } },
    [DATA_FILES.collections]: { kind: 'json', value: { schemaVersion: context.dataSchemaVersion, dataVersion: context.dataVersion, nodes: {} } },
    [DATA_FILES.quickRuns]: { kind: 'json', value: { schemaVersion: context.dataSchemaVersion, dataVersion: context.dataVersion, quickRuns: [] } },
    [DATA_FILES.settings]: { kind: 'json', value: legalSettings(context) },
  }
}

function buildVariantFiles(context) {
  return {
    'corrupt-repos': {
      ...legalEmptyFiles(context),
      [DATA_FILES.meta]: { kind: 'json', value: legalMeta(context) },
      [DATA_FILES.migrations]: { kind: 'json', value: legalMigrations(context) },
      [DATA_FILES.repos]: { kind: 'raw', value: corruptReposText(context) },
    },
    'corrupt-settings': {
      ...legalEmptyFiles(context),
      [DATA_FILES.meta]: { kind: 'json', value: legalMeta(context) },
      [DATA_FILES.migrations]: { kind: 'json', value: legalMigrations(context) },
      [DATA_FILES.settings]: { kind: 'raw', value: corruptSettingsText(context) },
    },
    'future-version': {
      ...legalEmptyFiles(context),
      [DATA_FILES.meta]: { kind: 'json', value: futureMeta(context) },
      [DATA_FILES.migrations]: { kind: 'json', value: futureMigrations(context) },
    },
  }
}

// 变体选择：缺省或 variant 为空时生成全部隔离变体；
// 未知变体与非法规格立即抛错，绝不静默回退。
function selectVariants(customSpecRaw) {
  if (customSpecRaw === null || customSpecRaw === undefined) {
    return [...VARIANT_NAMES]
  }

  let spec
  try {
    spec = JSON.parse(customSpecRaw)
  } catch (error) {
    throw new TestDataError(
      `corrupt-and-legacy 的 customSpecRaw 不是合法 JSON；合法变体：${LEGAL_VARIANTS_TEXT}`,
      { cause: error },
    )
  }
  if (!isPlainObject(spec)) {
    throw variantError('的 customSpecRaw 必须是形如 {"variant":"future-version"} 的 JSON 对象')
  }

  const rawVariant = spec.variant
  if (rawVariant === undefined || rawVariant === null) {
    return [...VARIANT_NAMES]
  }
  if (typeof rawVariant !== 'string') {
    throw variantError('的 customSpecRaw.variant 必须是字符串')
  }

  const variant = rawVariant.trim()
  if (variant === '' || variant === ALL_VARIANTS_SELECTOR) {
    return [...VARIANT_NAMES]
  }
  if (!VARIANT_NAMES.includes(variant)) {
    throw variantError(`的未知变体「${rawVariant}」`)
  }
  return [variant]
}

function writeVariant(outDir, variantName, files) {
  const variantDir = path.join(outDir, variantName)
  fs.mkdirSync(variantDir, { recursive: true })
  for (const [fileName, entry] of Object.entries(files)) {
    const filePath = path.join(variantDir, fileName)
    if (entry.kind === 'raw') {
      writeFileAtomic(filePath, entry.value)
    } else {
      writeJsonAtomic(filePath, entry.value)
    }
  }
  return Object.keys(files).length
}

export const corruptAndLegacyTopic = {
  name: 'corrupt-and-legacy',
  category: 'legacy',
  description: '冻结异常样本：截断仓库文件、截断设置文件与高于当前程序的数据版本',
  standaloneRaw: true,
  generate(context) {
    const variants = selectVariants(context.customSpecRaw)
    const files = buildVariantFiles(context)
    let writtenFiles = 0
    for (const variantName of variants) {
      writtenFiles += writeVariant(context.outDir, variantName, files[variantName])
    }
    return {
      counts: { variants: variants.length, files: writtenFiles },
      notes: [`已生成冻结变体：${variants.join('、')}`],
    }
  },
}

registerTopic(corruptAndLegacyTopic)
