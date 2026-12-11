import { registerPreset } from './engine/registry.mjs'

// 自由叠层封装：预设只声明「主题组合 + 主题缺省值」，
// 不携带任何生成逻辑，具体产物完全由被引用的主题原子负责。
// base 由引擎自动前置，这里只登记需要显式选择的组合。

registerPreset({
  name: 'fresh-empty',
  description: '仅引擎自动前置的 base：空仓库、空命令、空收藏夹、空快捷执行与引导态设置',
  topics: [],
})

registerPreset({
  name: 'showcase',
  description: '完整演示态：多仓库、占位符、嵌套收藏夹、快捷执行与自定义终端设置',
  topics: ['workspace-showcase'],
})

registerPreset({
  name: 'stress-runner',
  description: '大规模命令列表压力态：演示态之上叠加按 --scale 放缩的批量仓库与命令',
  topics: ['workspace-showcase', 'bulk-commands'],
})
