import {
  createSettingsRecord,
  readCommandsDoc,
  readCollectionsDoc,
  readMetaDoc,
  readMigrationsDoc,
  readQuickRunsDoc,
  readReposDoc,
  readSettingsDoc,
  writeCommandsDoc,
  writeCollectionsDoc,
  writeMetaDocuments,
  writeQuickRunsDoc,
  writeReposDoc,
  writeSettingsDoc,
} from '../engine/domain-io.mjs'
import { TestDataError } from '../engine/errors.mjs'
import { defaultRegistry } from '../engine/registry.mjs'

function writeFreshBase(context) {
  writeMetaDocuments(context)
  writeReposDoc(context, { repos: [] })
  writeCommandsDoc(context, { commands: [] })
  writeCollectionsDoc(context, { nodes: {} })
  writeQuickRunsDoc(context, { quickRuns: [] })
  writeSettingsDoc(context, createSettingsRecord(context))
  return {
    counts: {
      meta: 1,
      migrations: 1,
      repos: 1,
      commands: 1,
      collections: 1,
      quickRuns: 1,
      settings: 1,
    },
    notes: [],
  }
}

// append 批次只核验既有基底，绝不覆盖任何已有文件内容。
function reuseExistingBase(context) {
  readMetaDoc(context)
  readMigrationsDoc(context)
  readReposDoc(context)
  readCommandsDoc(context)
  readCollectionsDoc(context)
  readQuickRunsDoc(context)
  readSettingsDoc(context)
  return {
    counts: {},
    notes: ['复用已有基底文件，未覆盖任何内容'],
  }
}

export const baseTopic = {
  name: 'base',
  category: 'base',
  description: '必备基底：数据契约元信息、迁移账本、五个领域数据文件与引导态设置',
  standaloneRaw: false,
  generate(context) {
    if (context.mode === 'append') return reuseExistingBase(context)
    return writeFreshBase(context)
  },
}

export function registerBaseTopic(registry) {
  if (!registry || typeof registry.registerTopic !== 'function') {
    throw new TestDataError('registerBaseTopic 需要有效的主题注册表')
  }
  registry.registerTopic(baseTopic)
  return registry
}

registerBaseTopic(defaultRegistry)
