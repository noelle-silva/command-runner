import * as React from 'react'
import { moveCollectionNode } from './collectionsTree'
import type {
  AppSettings,
  CollectionsDoc,
  CommandDraft,
  CommandItem,
  CommandRunMode,
  DirectClient,
  ExternalAPIDraft,
  ExternalAPIStatus,
  ProcessOwnership,
  PlaceholderSelection,
  QuickRun,
  QuickRunPlaceholderSelection,
  QuickRunRunResult,
  Repo,
  RepoDraft,
  ShellInfo,
} from './types'

type CommandRunnerData = {
  settings: AppSettings | null
  shells: ShellInfo[]
  repos: Repo[]
  commands: CommandItem[]
  collections: CollectionsDoc | null
  quickRuns: QuickRun[]
  externalApiStatus: ExternalAPIStatus | null
  loading: boolean
  error: string | null
  refresh: () => Promise<void>
  actions: CommandRunnerActions
}

type CommandRunnerActions = {
  createRepo: (draft: RepoDraft) => Promise<void>
  updateRepo: (id: string, draft: RepoDraft) => Promise<void>
  deleteRepo: (id: string) => Promise<void>
  reorderRepos: (orderedIds: string[]) => Promise<void>
  createCommand: (draft: CommandDraft, parentId: string) => Promise<void>
  updateCommand: (id: string, draft: CommandDraft) => Promise<void>
  deleteCommand: (id: string) => Promise<void>
  createFolder: (repoId: string, parentId: string, name: string) => Promise<void>
  renameFolder: (folderId: string, name: string) => Promise<void>
  deleteFolder: (folderId: string) => Promise<void>
  moveNode: (nodeId: string, targetFolderId: string, index: number) => Promise<void>
  runCommand: (id: string, placeholderValues?: PlaceholderSelection) => Promise<void>
  restartRun: (runId: string, commandId: string, placeholderValues?: PlaceholderSelection) => Promise<{ runId?: string }>
  createQuickRun: (name: string, commandIds: string[]) => Promise<void>
  updateQuickRun: (id: string, name: string, commandIds: string[]) => Promise<void>
  deleteQuickRun: (id: string) => Promise<void>
  runQuickRun: (id: string, placeholderValues?: QuickRunPlaceholderSelection) => Promise<QuickRunRunResult>
  saveSettings: (draft: SettingsDraft) => Promise<void>
  addCustomShell: (name: string, exePath: string, argsTemplate: string) => Promise<void>
  removeCustomShell: (id: string) => Promise<void>
  saveExternalApi: (draft: ExternalAPIDraft) => Promise<ExternalAPIStatus>
  generateExternalApiKey: () => Promise<string>
}

export type SettingsDraft = {
  defaultShellId: string
  defaultCloseMode: string
  defaultCountdownSeconds: number
  defaultRunMode: CommandRunMode
  defaultProcessOwnership: ProcessOwnership
}

function errorMessage(error: unknown, fallback: string): string {
  return String((error as { message?: string })?.message || error || fallback)
}

export function useCommandRunnerData(client: DirectClient | null): CommandRunnerData {
  const [settings, setSettings] = React.useState<AppSettings | null>(null)
  const [shells, setShells] = React.useState<ShellInfo[]>([])
  const [repos, setRepos] = React.useState<Repo[]>([])
  const [commands, setCommands] = React.useState<CommandItem[]>([])
  const [collections, setCollections] = React.useState<CollectionsDoc | null>(null)
  const [quickRuns, setQuickRuns] = React.useState<QuickRun[]>([])
  const [externalApiStatus, setExternalApiStatus] = React.useState<ExternalAPIStatus | null>(null)
  const [loading, setLoading] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  // refreshGate 实现单飞刷新：在途期间到达的刷新合并为一次尾随补拉，
  // 等待中的调用方拿到的是补拉完成后的最新快照，避免旧响应覆盖新数据。
  // gate 绑定所属连接：连接被替换或组件卸载后 gate 作废，在途快照不再落地。
  const refreshGateRef = React.useRef<{ client: DirectClient; running: Promise<void> | null; rerun: boolean } | null>(null)

  React.useEffect(() => () => {
    refreshGateRef.current = null
  }, [client])

  const refresh = React.useCallback(async (): Promise<void> => {
    if (!client) return
    if (refreshGateRef.current?.client !== client) {
      refreshGateRef.current = { client, running: null, rerun: false }
    }
    const gate = refreshGateRef.current
    if (gate.running) {
      gate.rerun = true
      return gate.running
    }

    const isCurrent = () => refreshGateRef.current === gate

    const task = (async () => {
      setLoading(true)
      try {
        do {
          gate.rerun = false
          const [nextSettings, nextShells, nextRepos, nextCommands, nextCollections, nextQuickRuns, nextExternalApiStatus] = await Promise.all([
            client.request<AppSettings>('commandRunner.settings.get'),
            client.request<{ shells: ShellInfo[] }>('commandRunner.terminals.list'),
            client.request<{ repos: Repo[] }>('commandRunner.repos.list'),
            client.request<{ commands: CommandItem[] }>('commandRunner.commands.list', {}),
            client.request<CollectionsDoc>('commandRunner.collections.list'),
            client.request<{ quickRuns: QuickRun[] }>('commandRunner.quickRuns.list'),
            // 外部控制状态是附加信息：后端暂未提供该接口或调用失败时降级为 null，不阻断主数据加载。
            client.request<ExternalAPIStatus>('commandRunner.externalApi.status').catch(() => null),
          ])
          if (!isCurrent()) return
          setSettings(nextSettings)
          setShells(nextShells.shells)
          setRepos(nextRepos.repos)
          setCommands(nextCommands.commands)
          setCollections(nextCollections)
          setQuickRuns(nextQuickRuns.quickRuns)
          setExternalApiStatus(nextExternalApiStatus)
        } while (gate.rerun)
        if (isCurrent()) setError(null)
      } catch (e) {
        if (isCurrent()) setError(errorMessage(e, '读取数据失败'))
      } finally {
        if (isCurrent()) {
          gate.running = null
          setLoading(false)
        }
      }
    })()

    gate.running = task
    return task
  }, [client])

  React.useEffect(() => {
    void refresh()
  }, [refresh])

  // 数据变更广播（含外部控制访问服务的写入）触发快照重拉；退订即卸载清理。
  React.useEffect(() => {
    if (!client) return
    return client.onEvent(event => {
      if (event.name === 'data.changed') void refresh()
    })
  }, [client, refresh])

  const actions = React.useMemo<CommandRunnerActions>(() => {
    if (!client) {
      const unavailable = async (): Promise<never> => {
        throw new Error('后台未连接')
      }
      return {
        createRepo: unavailable,
        updateRepo: unavailable,
        deleteRepo: unavailable,
        reorderRepos: unavailable,
        createCommand: unavailable,
        updateCommand: unavailable,
        deleteCommand: unavailable,
        createFolder: unavailable,
        renameFolder: unavailable,
        deleteFolder: unavailable,
        moveNode: unavailable,
        runCommand: unavailable,
        restartRun: unavailable,
        createQuickRun: unavailable,
        updateQuickRun: unavailable,
        deleteQuickRun: unavailable,
        runQuickRun: unavailable,
        saveSettings: unavailable,
        addCustomShell: unavailable,
        removeCustomShell: unavailable,
        saveExternalApi: unavailable,
        generateExternalApiKey: unavailable,
      }
    }

    const mutate = async (method: string, params: unknown) => {
      await client.request(method, params)
      await refresh()
    }

    // 排序采用乐观更新：本地先按新顺序落位；请求结束后统一以服务端数据为准
    // （成功即确认，失败即回滚），错误向上抛出由界面提示。
    const mutateOrder = async (request: () => Promise<unknown>, optimistic: () => void) => {
      optimistic()
      try {
        await request()
      } finally {
        await refresh()
      }
    }

    // applyLocalOrder 将命中的条目按新顺序放回各自原位置，其余条目保持不动，
    // 与后端「仓库子集重排」的合并语义一致。
    const applyLocalOrder = <T extends { id: string }>(current: T[], orderedIds: string[]): T[] => {
      const byId = new Map(current.map(item => [item.id, item]))
      const reordered = orderedIds
        .map(id => byId.get(id))
        .filter((item): item is T => Boolean(item))
      if (reordered.length !== orderedIds.length) return current
      const ordered = new Set(orderedIds)
      let cursor = 0
      return current.map(item => (ordered.has(item.id) ? reordered[cursor++] : item))
    }

    return {
      createRepo: draft => mutate('commandRunner.repos.create', draft),
      updateRepo: (id, draft) => mutate('commandRunner.repos.update', { id, draft }),
      deleteRepo: id => mutate('commandRunner.repos.delete', { id }),
      reorderRepos: orderedIds => mutateOrder(
        () => client.request('commandRunner.repos.reorder', { orderedIds }),
        () => setRepos(current => applyLocalOrder(current, orderedIds)),
      ),
      createCommand: (draft, parentId) => mutate('commandRunner.commands.create', { ...draft, parentId }),
      updateCommand: (id, draft) => mutate('commandRunner.commands.update', { id, draft }),
      deleteCommand: id => mutate('commandRunner.commands.delete', { id }),
      createFolder: (repoId, parentId, name) => mutate('commandRunner.collections.create', { repoId, parentId, name }),
      renameFolder: (folderId, name) => mutate('commandRunner.collections.rename', { folderId, name }),
      deleteFolder: folderId => mutate('commandRunner.collections.delete', { folderId }),
      moveNode: (nodeId, targetFolderId, index) => mutateOrder(
        () => client.request('commandRunner.collections.move', { nodeId, targetFolderId, index }),
        () => setCollections(current => current
          ? { ...current, nodes: moveCollectionNode(current.nodes, nodeId, targetFolderId, index) }
          : current),
      ),
      // 占位符取值只作用于本次运行，服务端不写回命令定义。
      runCommand: (id, placeholderValues) => mutate('commandRunner.commands.run', { id, placeholderValues }),
      // 重启不改变持久数据：旧实例结束与新实例启动均经运行事件流体现，不触发刷新；
      // 返回新实例标识，供内置空间让新实例接管旧实例的显示位置。
      restartRun: (runId, commandId, placeholderValues) => client.request<{ runId?: string }>('commandRunner.runs.restart', { runId, commandId, placeholderValues }),
      createQuickRun: (name, commandIds) => mutate('commandRunner.quickRuns.create', { name, commandIds }),
      updateQuickRun: (id, name, commandIds) => mutate('commandRunner.quickRuns.update', { id, name, commandIds }),
      deleteQuickRun: id => mutate('commandRunner.quickRuns.delete', { id }),
      // 运行不改变数据，直接返回启动结果供界面反馈，不触发刷新。
      runQuickRun: (id, placeholderValues) => client.request<QuickRunRunResult>('commandRunner.quickRuns.run', { id, placeholderValues }),
      saveSettings: draft => mutate('commandRunner.settings.save', draft),
      addCustomShell: (name, exePath, argsTemplate) =>
        mutate('commandRunner.shells.custom.add', { name, exePath, argsTemplate }),
      removeCustomShell: id => mutate('commandRunner.shells.custom.remove', { id }),
      // 保存外部控制设置：响应同时携带最新设置与运行状态，直接落地为本地事实，无需整表刷新。
      saveExternalApi: async (draft: ExternalAPIDraft): Promise<ExternalAPIStatus> => {
        const result = await client.request<{ settings: AppSettings; status: ExternalAPIStatus }>(
          'commandRunner.externalApi.save',
          { enabled: draft.enabled, port: draft.port, apiKey: draft.apiKey },
        )
        setSettings(result.settings)
        setExternalApiStatus(result.status)
        return result.status
      },
      // 生成新 Key 只返回结果，不落盘；由用户在表单里确认后随保存生效。
      generateExternalApiKey: async (): Promise<string> => {
        const result = await client.request<{ apiKey: string }>('commandRunner.externalApi.generateKey')
        return result.apiKey
      },
    }
  }, [client, refresh])

  return { settings, shells, repos, commands, collections, quickRuns, externalApiStatus, loading, error, refresh, actions }
}
