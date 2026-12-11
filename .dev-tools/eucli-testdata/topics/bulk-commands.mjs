import {
  CLOSE_MODES,
  PROCESS_OWNERSHIPS,
  RUN_MODES,
  appendCommandToFolder,
  createCommandRecord,
  createRepoRecord,
  createRepoRootNode,
  loadWorkspace,
  saveWorkspace,
} from '../engine/domain-io.mjs'
import { TestDataError } from '../engine/errors.mjs'
import { registerTopic } from '../engine/registry.mjs'

const BULK_REPOS_PER_SCALE = 2
const BULK_COMMANDS_PER_REPO = 4
const SHELL_POOL = ['cmd', 'powershell', 'pwsh', 'git-bash']
const REPO_NAME_POOL = ['批量仓库', '压测仓库', '命令工厂', '流程集线器']
const COMMAND_NAME_POOL = ['构建任务', '检查任务', '发布任务', '巡检任务']
const ENV_VALUE_POOL = ['dev', 'staging', 'prod']

function padded(index) {
  return String(index).padStart(3, '0')
}

function buildBulkPlan(context) {
  const scale = Math.max(1, context.scale)
  const repoCount = scale * BULK_REPOS_PER_SCALE
  const repos = []
  const commands = []

  for (let repoIndex = 1; repoIndex <= repoCount; repoIndex += 1) {
    const suffix = padded(repoIndex)
    const closeMode = context.rng.pick(CLOSE_MODES)
    const repoId = `repo-${context.batchPrefix}-bulk-${suffix}`
    repos.push({
      id: repoId,
      name: `${context.rng.pick(REPO_NAME_POOL)}-${context.batchPrefix}-${suffix}`,
      path: `workspaces/bulk/${context.batchPrefix}/repo-${suffix}`,
      shellId: context.rng.pick(SHELL_POOL),
      closeMode,
      countdownSeconds: closeMode === 'countdown' ? context.rng.intRange(5, 30) : 0,
      runMode: context.rng.pick(RUN_MODES),
      processOwnership: context.rng.pick(PROCESS_OWNERSHIPS),
      placeholders: [
        { name: '环境', valueMode: 'select', values: [...ENV_VALUE_POOL] },
      ],
    })

    for (let commandIndex = 1; commandIndex <= BULK_COMMANDS_PER_REPO; commandIndex += 1) {
      const commandSuffix = padded(commandIndex)
      commands.push({
        id: `cmd-${context.batchPrefix}-bulk-${suffix}-${commandSuffix}`,
        repoId,
        name: `${context.rng.pick(COMMAND_NAME_POOL)}-${context.batchPrefix}-${suffix}-${commandSuffix}`,
        script: `echo bulk-${context.batchPrefix}-${suffix}-${commandSuffix}`,
        note: `批量命令 ${suffix}/${commandSuffix}`,
        shellId: context.rng.pick(SHELL_POOL),
        closeMode: context.rng.pick(['', '', 'countdown']),
        countdownSeconds: context.rng.intRange(5, 20),
        runMode: context.rng.pick(['', 'console', 'embedded']),
        processOwnership: context.rng.pick(['', 'detached', 'attached']),
        maxEmbeddedRuns: context.rng.pick([0, 1, 2, 4]),
      })
    }
  }

  return { repos, commands }
}

export const bulkCommandsTopic = {
  name: 'bulk-commands',
  category: 'synthetic',
  description: '确定性大规模命令集合：按 --scale 线性放缩仓库与命令数量',
  standaloneRaw: false,
  generate(context) {
    const plan = buildBulkPlan(context)
    const workspace = loadWorkspace(context)

    for (const repoPlan of plan.repos) {
      if (workspace.repos.repos.some((repo) => repo.id === repoPlan.id)) {
        throw new TestDataError(`批量仓库 id 已存在：${repoPlan.id}`)
      }
      const repo = createRepoRecord(context, repoPlan)
      workspace.repos.repos.push(repo)
      createRepoRootNode(context, workspace, repo.id)
    }

    for (const commandPlan of plan.commands) {
      if (workspace.commands.commands.some((item) => item.id === commandPlan.id)) {
        throw new TestDataError(`批量命令 id 已存在：${commandPlan.id}`)
      }
      const command = createCommandRecord(context, commandPlan)
      workspace.commands.commands.push(command)
      appendCommandToFolder(context, workspace, {
        repoId: command.repoId,
        commandId: command.id,
      })
    }

    saveWorkspace(context, workspace)

    return {
      counts: {
        repos: plan.repos.length,
        commands: plan.commands.length,
        scale: Math.max(1, context.scale),
      },
      notes: [
        `按 scale=${Math.max(1, context.scale)} 生成 ${plan.repos.length} 个仓库与 ${plan.commands.length} 条命令`,
      ],
    }
  },
}

registerTopic(bulkCommandsTopic)
