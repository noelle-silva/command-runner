> 归属：[开发工具](../README.md)

# eucli-testdata：command-runner 测试数据生成器

开发期测试数据生成器：在仓库之外的安全目录里生成可重复、可核验的 `command-runner` 应用数据（仓库、命令、收藏夹、快捷执行与设置），用于全新引导态、完整演示态、批量压力态、定向注入与损坏样本回归。纯 Node ESM 实现，零第三方依赖，不修改产品源码、`package.json` 或 `pnpm-lock.yaml`。

全部 5 颗主题原子（`base` + 4 主题）与 3 套自由叠层封装均已挂载：

- 预设：`fresh-empty`、`showcase`、`stress-runner`；
- 主题：`base`、`workspace-showcase`、`bulk-commands`、`custom-inject`、`corrupt-and-legacy`。

## 快速开始

在仓库根运行：

```powershell
node .dev-tools/eucli-testdata/cli.mjs list --json
node .dev-tools/eucli-testdata/cli.mjs generate --out "$env:TEMP\eucli-demo" --preset showcase
node .dev-tools/eucli-testdata/cli.mjs generate --out "$env:TEMP\eucli-demo" --append --json
node .dev-tools/eucli-testdata/cli.mjs clean --out "$env:TEMP\eucli-demo" --json
```

`generate` 的常用参数：

| 参数 | 说明 |
| --- | --- |
| `--out <dir>` | 输出目录，必填；必须是仓库之外的安全目录 |
| `--root <dir>` | 仓库根，缺省时从工具所在位置向上定位 |
| `--preset <name>` | 预设名称；与 `--topics` 同时给出时先预设后显式去重合并 |
| `--topics <a,b>` | 主题名称列表，逗号分隔 |
| `--seed <int>` | 随机种子，默认 `20261211` |
| `--scale <int>` | 生成规模，默认 `1`，必须大于等于 `1` |
| `--reset` | 清空并重建本工具生成的目录 |
| `--append` | 在已有生成目录追加批次 |
| `--custom-file <path>` | 读取自定义规格原文 |
| `--custom-json <json>` | 直接提供自定义规格原文 |
| `--json` | 以 JSON 输出结果 |

`--reset` 与 `--append` 互斥；`--custom-file` 与 `--custom-json` 互斥。退出码：成功 `0`，运行失败 `1`，参数错误 `2`。`clean --json` 额外返回 `removed`，表示目录是否真的从文件系统消失。

## 预设（自由叠层封装）

封装只声明主题组合与主题缺省值，不携带生成逻辑；`base` 由引擎自动前置，无需写入封装。

| 预设 | 主题组合 | 用途 |
| --- | --- | --- |
| `fresh-empty` | 仅引擎自动前置的 `base` | 全新引导态：空仓库、空命令、空收藏夹、空快捷执行与引导态设置 |
| `showcase` | `workspace-showcase` | 完整演示态：多仓库、占位符、嵌套收藏夹、快捷执行与自定义终端 |
| `stress-runner` | `workspace-showcase`、`bulk-commands` | 大规模命令列表压力态：演示态之上叠加批量仓库与命令 |

## 主题原子

| 主题 | 类别 | 落盘模式 | 职责 |
| --- | --- | --- | --- |
| `base` | base | 常规 | `_meta.json`、`_migrations.json` 与五个领域数据文件；`--append` 时只核验版本并复用 |
| `workspace-showcase` | curated | 常规 | 多仓库（含占位符、关闭模式与运行模式）、嵌套收藏夹、快捷执行与自定义 shell 设置 |
| `bulk-commands` | synthetic | 常规 | 由 `--scale` 线性放缩的确定性仓库与命令集合 |
| `custom-inject` | custom | 常规 | 按 JSON 规格新增仓库、收藏夹、命令与设置字段；同名实体去重安全共存 |
| `corrupt-and-legacy` | legacy | standaloneRaw | 冻结异常样本：截断仓库文件、截断设置文件与高版本数据目录 |

常规主题在 `fresh` / `reset` 批次自动前置 `base`；`corrupt-and-legacy` 独立成批，禁止 `--append` 或与常规主题混跑。

`corrupt-and-legacy` 在 `<outDir>/` 下生成 3 个隔离变体目录：

- `corrupt-repos/`：`repos.json` 被截断，真实侧车读取时显式报告 JSON 解析失败；
- `corrupt-settings/`：`settings.json` 被截断，`commandRunner.settings.get` 显式报错；
- `future-version/`：`_migrations.json` 与 `_meta.json` 的 `dataVersion = 999`，真实侧车启动时显式拒绝高版本数据。

可通过 `--custom-json '{"variant":"future-version"}'` 只生成指定变体；`variant` 为空或 `all-variants` 时生成全部变体。

## custom-inject 规格

```json
{
  "repos": [
    { "name": "注入仓库", "path": "workspaces/injected", "closeMode": "countdown", "countdownSeconds": 8 }
  ],
  "collections": [
    { "repo": "注入仓库", "name": "注入分组" },
    { "repo": "注入仓库", "name": "注入子分组", "parent": "注入分组" }
  ],
  "commands": [
    { "repo": "注入仓库", "name": "注入命令", "script": "echo injected", "parent": "注入子分组" }
  ],
  "settings": {
    "defaultCountdownSeconds": 17,
    "customShells": [{ "name": "注入终端", "exePath": "tools/injected-shell", "argsTemplate": "/c {command}" }]
  }
}
```

- 四个顶层段至少提供一个非空段；未知顶层键或未知字段立即报错；
- 仓库、命令与收藏夹按名称去重：重复追加同名实体不会产生重复数据；
- `commands[].parent` 与 `collections[].parent` 按仓库内收藏夹名称解析，省略时挂到仓库根；
- `repos[].path` 与 `settings.customShells[].exePath` 必须是安全合成相对路径，绝对路径与盘符路径一律拒绝；
- 未提供 `repos[].path` 时自动生成 `workspaces/injected/<批次>/repo-<序号>`。

## 数据契约来源

所有文件名、字段名与契约版本号均以真实 Go 源码为准，引擎不硬编码版本数字：

- `backend-go/domain.go`：`dataSchemaVersion`、`dataVersion` 与 `appSettings`、`repo`、`command`、`collectionNode`、`quickRun` 等真实结构；
- `backend-go/main.go`：`_meta.json`、`_migrations.json`、`repos.json`、`commands.json`、`collections.json`、`quick-runs.json`、`settings.json` 的真实文件名；
- `backend-go/storage.go`：空数据文件的合法初始化形状与版本写入语义；
- `backend-go/placeholders.go`、`collections.go`、`quick_runs.go`：占位符、收藏夹树与快捷执行的引用约束。

`engine/paths.mjs` 在每次运行时解析 `backend-go/domain.go` 中的 `dataSchemaVersion` 与 `dataVersion` 常量（同时兼容 `SCHEMA_VERSION` / `DATA_VERSION` 命名），分支升级数据版本后生成器自动跟随。

## 输出结构

常规主题在 `fresh` / `reset` 批次写入：

```text
<outDir>/
  .testdata-manifest.json
  _meta.json
  _migrations.json
  repos.json
  commands.json
  collections.json
  quick-runs.json
  settings.json
```

- `_meta.json`：`schemaVersion`、`dataVersion`、`updatedAt`（取本批次的确定性基准时间）；
- `_migrations.json`：`schemaVersion`、`dataVersion`、`applied: []`；
- `repos.json` / `commands.json` / `quick-runs.json`：与真实结构体逐字段对齐的数组文档；
- `collections.json`：`nodes` 对象，只存收藏夹（含每个仓库的隐式根节点，根节点 id = 仓库 id）；
- `settings.json`：全局默认项、`customShells` 与 `externalApi`（生成数据固定 `enabled = false`、`port = 0`）。

清单 `.testdata-manifest.json` 由本工具独占维护：

```json
{
  "tool": "command-runner-testdata",
  "schemaVersion": 1,
  "dataSchemaVersion": 1,
  "dataVersion": 1,
  "batches": [
    {
      "batchIndex": 1,
      "batchPrefix": "b001",
      "mode": "fresh",
      "seed": 20261211,
      "preset": "showcase",
      "topics": ["base", "workspace-showcase"],
      "counts": { "workspace-showcase": { "repos": 3 } }
    }
  ]
}
```

`counts` 按主题名分组，指标值均为非负整数。清单采用同目录临时文件 + 原子重命名落盘。

## 确定性

- 批次基准时间固定为 `Date.UTC(2026, 0, 1) + batchIndex * 86400000`，绝不读取当前时钟；
- 每个主题的伪随机源由 `(seed, batchIndex, topicName)` 经 FNV-1a 与 mulberry32 派生，相同输入产出逐位一致的序列；
- 相同参数在两个独立目录运行必须产出逐字节一致的产物；
- 批次前缀 `b001`、`b002` 会写入实体 id、名称与合成路径，保证 `--append` 新旧批次互不冲突。

## 安全守则

- 输出目录必须先消解已存在祖先目录的符号链接，再拒绝仓库根、仓库内任意子路径、仓库上级目录、当前工作目录、文件系统根目录与当前用户主目录；
- `fresh` 只接受不存在或为空的目录；主题执行抛错时自动回滚，不留下半成品；
- `reset` 只接受空目录或带本工具合法清单的生成器目录；
- `append` 要求目录存在合法清单，且清单的数据契约版本与当前源码一致；
- `clean` 只删除带本工具合法清单的目录，普通目录与外来清单一律拒绝；
- 生成数据中的仓库路径与自定义终端路径一律使用安全合成相对标识，绝不出现宿主机真实盘符路径。

## 单仓用法

```powershell
# 全新引导态
node .dev-tools/eucli-testdata/cli.mjs generate --out "$env:TEMP\eucli-fresh" --preset fresh-empty --json

# 完整演示态
node .dev-tools/eucli-testdata/cli.mjs generate --out "$env:TEMP\eucli-showcase" --preset showcase --json

# 追加定向注入（批次 2），与既有数据共存
node .dev-tools/eucli-testdata/cli.mjs generate --out "$env:TEMP\eucli-showcase" --append `
  --topics custom-inject --custom-json '{"settings":{"defaultCountdownSeconds":17}}' --json

# 大规模命令压力态
node .dev-tools/eucli-testdata/cli.mjs generate --out "$env:TEMP\eucli-stress" --preset stress-runner --scale 3 --json

# 冻结异常样本（独立目录，不支持 --append）
node .dev-tools/eucli-testdata/cli.mjs generate --out "$env:TEMP\eucli-legacy" --topics corrupt-and-legacy --json
```

## 目录与模块

```text
.dev-tools/eucli-testdata/
  cli.mjs                 CLI 入口：挂载全部主题与预设
  presets.mjs             3 套自由叠层封装
  engine/
    errors.mjs            统一错误类型
    validation.mjs        共享值校验
    atomic-file.mjs       原子落盘
    paths.mjs             仓库根定位、契约版本读取、输出目录守卫
    prng.mjs              确定性伪随机源
    registry.mjs          主题与预设注册表、叠层展开
    manifest.mjs          清单结构与读写
    lifecycle.mjs         fresh / reset / append / clean 生命周期
    domain-io.mjs         领域数据契约、实体工厂与文件读写
    runner.mjs            批次上下文与主题编排
  topics/
    base.mjs              必备基底主题
    workspace-showcase.mjs 完整演示态主题
    bulk-commands.mjs     确定性批量命令主题
    custom-inject.mjs     定向注入主题
    corrupt-and-legacy.mjs 冻结异常样本主题
  tests/                  node:test 单测
```

## 主题接口

```js
{
  name: 'topic-name',
  category: 'base' | 'curated' | 'synthetic' | 'custom' | 'legacy',
  description: '主题说明',
  standaloneRaw: false,
  generate(context) {
    return { counts: { metric: 1 }, notes: ['可选说明'] }
  },
}
```

- `generate` 返回对象可省略；`counts` 为可选的非负整数指标表，`notes` 为可选的字符串说明数组；
- `standaloneRaw: true` 的主题不前置 `base`，且禁止与常规主题混跑、禁止用于 `--append`；
- 常规主题自动前置 `base`；
- 预设对象为 `{ name, description, topics, defaults? }`，`defaults` 会以浅拷贝写入共享的 `context.state.presetDefaults`。

## 验证

```text
node --test ".dev-tools/eucli-testdata/tests/**/*.test.mjs" ".dev-tools/general-verification-tools/verify-testdata/**/*.test.mjs"
node .dev-tools/eucli-testdata/cli.mjs list --json
node .dev-tools/general-verification-tools/verify-testdata/run.mjs
```

单测覆盖受保护路径守卫、完整生命周期、逐字节确定性、非生成器目录拒绝、版本不匹配拒绝、`standaloneRaw` 约束、预设展开与叠加去重、各主题产物合法性与 CLI 退出码 `0` / `1` / `2`；`verify-testdata` 覆盖真实 `eucli-inst` 租约、真实本地侧车 WebSocket IPC、冻结样本反证与 `clean` 安全回收。
