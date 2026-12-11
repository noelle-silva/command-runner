import {
  addFolderNode,
  appendCommandToFolder,
  createCommandRecord,
  createCustomShellRecord,
  createQuickRunRecord,
  createRepoRecord,
  createRepoRootNode,
  createSettingsRecord,
  loadWorkspace,
  saveWorkspace,
} from '../engine/domain-io.mjs'
import { TestDataError } from '../engine/errors.mjs'
import { registerTopic } from '../engine/registry.mjs'

// 展示态只使用安全合成相对路径与确定性数据；绝不出现宿主机真实盘符路径。
const SHELL_POOL = ['cmd', 'powershell', 'pwsh', 'git-bash']
const PORT_POOL = { min: 3000, max: 9000 }

function buildShowcasePlan(context) {
  const prefix = context.batchPrefix
  const repos = [
    {
      id: `repo-${prefix}-workspace`,
      name: `前端工作台-${prefix}`,
      path: `workspaces/frontend-workbench-${prefix}`,
      shellId: 'cmd',
      closeMode: 'keep-open',
      countdownSeconds: 0,
      runMode: 'console',
      processOwnership: 'detached',
      placeholders: [
        { name: '环境', valueMode: 'select', values: ['dev', 'staging', 'prod'] },
      ],
    },
    {
      id: `repo-${prefix}-service`,
      name: `服务端工具-${prefix}`,
      path: `workspaces/service-toolkit-${prefix}`,
      shellId: 'powershell',
      closeMode: 'countdown',
      countdownSeconds: 15,
      runMode: 'embedded',
      processOwnership: 'attached',
      placeholders: [
        { name: '端口', valueMode: 'input', values: [String(context.rng.intRange(PORT_POOL.min, PORT_POOL.max))] },
      ],
    },
    {
      id: `repo-${prefix}-ops`,
      name: `运维脚本库-${prefix}`,
      path: `workspaces/ops-scripts-${prefix}`,
      shellId: 'git-bash',
      closeMode: 'close-immediately',
      countdownSeconds: 0,
      runMode: 'console',
      processOwnership: 'detached',
      placeholders: [],
    },
  ]

  const folders = [
    {
      id: `folder-${prefix}-build`,
      repoIndex: 0,
      name: `构建与测试-${prefix}`,
      parentId: repos[0].id,
    },
    {
      id: `folder-${prefix}-frontend`,
      repoIndex: 0,
      name: `前端构建-${prefix}`,
      parentId: `folder-${prefix}-build`,
    },
    {
      id: `folder-${prefix}-ops`,
      repoIndex: 1,
      name: `服务巡检-${prefix}`,
      parentId: repos[1].id,
    },
  ]

  const commands = [
    {
      id: `cmd-${prefix}-install`,
      repoIndex: 0,
      parentId: `folder-${prefix}-frontend`,
      name: `安装依赖-${prefix}`,
      script: 'pnpm install',
      note: '演示：安装前端依赖',
      notifyOnComplete: true,
    },
    {
      id: `cmd-${prefix}-dev`,
      repoIndex: 0,
      parentId: `folder-${prefix}-build`,
      name: `启动开发服务器-${prefix}`,
      script: 'pnpm run dev -- --host 127.0.0.1 --port {{端口}}',
      note: '演示：以内置空间运行开发服务器',
      runMode: 'embedded',
      maxEmbeddedRuns: 2,
      placeholders: [
        { name: '端口', valueMode: 'input', values: [String(context.rng.intRange(PORT_POOL.min, PORT_POOL.max))] },
      ],
    },
    {
      id: `cmd-${prefix}-test`,
      repoIndex: 0,
      parentId: repos[0].id,
      name: `运行单测-${prefix}`,
      script: 'pnpm test',
      note: '演示：执行前端单测',
      shellId: context.rng.pick(SHELL_POOL),
    },
    {
      id: `cmd-${prefix}-build`,
      repoIndex: 1,
      parentId: repos[1].id,
      name: `编译服务端-${prefix}`,
      script: 'go -C backend-go build ./...',
      note: '演示：倒计时关闭窗口',
      shellId: 'powershell',
      closeMode: 'countdown',
      countdownSeconds: 5,
    },
    {
      id: `cmd-${prefix}-health`,
      repoIndex: 1,
      parentId: `folder-${prefix}-ops`,
      name: `健康检查-${prefix}`,
      script: 'curl http://127.0.0.1:{{端口}}/health',
      note: '演示：运行前二次确认',
      confirmBeforeRun: true,
    },
    {
      id: `cmd-${prefix}-cleanup`,
      repoIndex: 2,
      parentId: repos[2].id,
      name: `清理临时目录-${prefix}`,
      script: 'node scripts/clean-tmp.mjs',
      note: '演示：启动与停止均需确认',
      shellId: 'git-bash',
      closeMode: 'close-immediately',
      confirmBeforeRun: true,
      confirmBeforeStop: true,
    },
  ]

  const quickRuns = [
    {
      id: `quickrun-${prefix}-dev`,
      name: `日常开发-${prefix}`,
      commandIndexes: [0, 1, 2],
    },
    {
      id: `quickrun-${prefix}-service`,
      name: `服务巡检-${prefix}`,
      commandIndexes: [3, 4, 5],
    },
  ]

  const customShell = createCustomShellRecord({
    id: `custom-${prefix}-demo`,
    name: `演示终端-${prefix}`,
    exePath: `tools/demo-shell-${prefix}`,
    argsTemplate: '/c {command}',
  })

  return { repos, folders, commands, quickRuns, customShell }
}

function assertRepoPathFree(workspace, repoPath) {
  for (const existing of workspace.repos.repos) {
    if (existing.path.toLowerCase() === repoPath.toLowerCase()) {
      throw new TestDataError(`仓库路径已被占用：${repoPath}`)
    }
  }
}

function assertPlannedRepoPathsUnique(repos) {
  const seen = new Set()
  for (const repo of repos) {
    const key = repo.path.toLowerCase()
    if (seen.has(key)) {
      throw new TestDataError(`展示态仓库路径重复：${repo.path}`)
    }
    seen.add(key)
  }
}

function assertCommandPlaceholdersFree(workspace, repo, commandName, placeholders) {
  const occupied = new Set(repo.placeholders.map((item) => item.name))
  for (const existing of workspace.commands.commands) {
    if (existing.repoId !== repo.id) continue
    for (const item of existing.placeholders) occupied.add(item.name)
  }
  for (const item of placeholders) {
    if (occupied.has(item.name)) {
      throw new TestDataError(`仓库「${repo.name}」中的占位符「${item.name}」已被占用，无法用于命令「${commandName}」`)
    }
  }
}

export const workspaceShowcaseTopic = {
  name: 'workspace-showcase',
  category: 'curated',
  description: '完整演示态：多仓库、占位符、嵌套收藏夹、快捷执行与自定义终端设置',
  standaloneRaw: false,
  generate(context) {
    const plan = buildShowcasePlan(context)
    assertPlannedRepoPathsUnique(plan.repos)
    const workspace = loadWorkspace(context)
    const repos = plan.repos.map((repoPlan) => {
      assertRepoPathFree(workspace, repoPlan.path)
      const repo = createRepoRecord(context, repoPlan)
      workspace.repos.repos.push(repo)
      createRepoRootNode(context, workspace, repo.id)
      return repo
    })

    for (const folderPlan of plan.folders) {
      addFolderNode(context, workspace, {
        id: folderPlan.id,
        repoId: repos[folderPlan.repoIndex].id,
        name: folderPlan.name,
        parentId: folderPlan.parentId,
      })
    }

    const commands = plan.commands.map((commandPlan) => {
      const repo = repos[commandPlan.repoIndex]
      if (workspace.commands.commands.some((item) => item.id === commandPlan.id)) {
        throw new TestDataError(`命令 id 已存在：${commandPlan.id}`)
      }
      const command = createCommandRecord(context, {
        ...commandPlan,
        repoId: repo.id,
      })
      assertCommandPlaceholdersFree(workspace, repo, command.name, command.placeholders)
      workspace.commands.commands.push(command)
      appendCommandToFolder(context, workspace, {
        repoId: repo.id,
        parentId: commandPlan.parentId === repo.id ? undefined : commandPlan.parentId,
        commandId: command.id,
      })
      return command
    })

    for (const quickRunPlan of plan.quickRuns) {
      workspace.quickRuns.quickRuns.push(createQuickRunRecord(context, {
        id: quickRunPlan.id,
        name: quickRunPlan.name,
        commandIds: quickRunPlan.commandIndexes.map((index) => commands[index].id),
      }))
    }

    const existingSettings = workspace.settings
    const customShells = [...existingSettings.customShells]
    if (!customShells.some((shell) => shell.id === plan.customShell.id)) {
      customShells.push(plan.customShell)
    }
    workspace.settings = createSettingsRecord(context, {
      defaultShellId: existingSettings.defaultShellId,
      defaultCloseMode: existingSettings.defaultCloseMode,
      defaultCountdownSeconds: existingSettings.defaultCountdownSeconds,
      defaultRunMode: existingSettings.defaultRunMode,
      defaultProcessOwnership: existingSettings.defaultProcessOwnership,
      customShells,
      externalApi: existingSettings.externalApi,
    })

    saveWorkspace(context, workspace)

    return {
      counts: {
        repos: repos.length,
        folders: plan.folders.length,
        commands: commands.length,
        quickRuns: plan.quickRuns.length,
        customShells: 1,
      },
      notes: [`已铺设演示仓库、嵌套收藏夹、快捷执行与自定义终端（批次 ${context.batchPrefix}）`],
    }
  },
}

registerTopic(workspaceShowcaseTopic)
