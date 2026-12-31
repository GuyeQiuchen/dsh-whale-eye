// 工具壳：负责 action 分发、参数校验和 help 文本；高层组合由 engine.js 做。
import { defineTool } from './runtime.js'
import { receiptOutput } from './receipt.js'
import { ACTION_GROUPS, ACTION_META } from './action-meta.js'

export const WHALE_TOOL_NAME = 'whale'

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/**
 * tools.js 里的参数既可能是宿主转换后的 JSON Schema，也可能是运行时的参数映射。
 * 统一转换成 JSON Schema 形状，校验和 help 都走同一套。
 */
export function normalizeParameters(parameters) {
  if (!isObject(parameters)) return { type: 'object', properties: {} }
  if (parameters.type === 'object' || isObject(parameters.properties)) {
    return normalizeNode(parameters)
  }
  return normalizePropertyMap(parameters)
}

function normalizePropertyMap(map) {
  const properties = {}
  const required = []
  for (const [key, value] of Object.entries(map)) {
    properties[key] = normalizeNode(value)
    if (isObject(value) && value.required === true) required.push(key)
  }
  return {
    type: 'object',
    properties,
    ...(required.length > 0 ? { required } : {}),
  }
}

function normalizeNode(node) {
  if (!isObject(node)) return node
  const out = { ...node }
  if (isObject(node.properties)) {
    const properties = {}
    const required = Array.isArray(node.required) ? [...node.required] : []
    for (const [key, value] of Object.entries(node.properties)) {
      properties[key] = normalizeNode(value)
      if (isObject(value) && value.required === true && !required.includes(key)) required.push(key)
    }
    out.properties = properties
    if (required.length > 0) out.required = required
    else delete out.required
  }
  if (Array.isArray(node.required) && !isObject(node.properties)) out.required = [...node.required]
  if (isObject(node.items)) out.items = normalizeNode(node.items)
  if (typeof node.required === 'boolean') delete out.required
  return out
}

function typeMatches(type, value) {
  if (type === 'object') return isObject(value)
  if (type === 'array') return Array.isArray(value)
  if (type === 'string') return typeof value === 'string'
  if (type === 'number') return typeof value === 'number' && Number.isFinite(value)
  if (type === 'integer') return Number.isInteger(value)
  if (type === 'boolean') return typeof value === 'boolean'
  if (type === 'null') return value === null
  return true
}

const TYPE_LABEL = {
  string: '文本',
  number: '数字',
  integer: '整数',
  boolean: '布尔值',
  array: '数组',
  object: '对象',
}

function typeLabel(schema) {
  if (Array.isArray(schema?.enum)) return '可选值'
  if (!schema?.type) return '任意'
  return TYPE_LABEL[schema.type] ?? schema.type
}

function validateNode(schema, value, path, errors) {
  if (!isObject(schema)) return
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    errors.push(`${path} 只能是 ${schema.enum.join(' / ')}`)
    return
  }
  if (schema.type && !typeMatches(schema.type, value)) {
    errors.push(`${path} 应为 ${typeLabel(schema)}`)
    return
  }
  if (schema.type === 'object' && isObject(value)) {
    const required = Array.isArray(schema.required) ? schema.required : []
    for (const key of required) {
      if (value[key] === undefined) errors.push(`${path}.${key} 必填`)
    }
    const properties = isObject(schema.properties) ? schema.properties : {}
    for (const [key, item] of Object.entries(value)) {
      if (Object.prototype.hasOwnProperty.call(properties, key)) {
        validateNode(properties[key], item, `${path}.${key}`, errors)
      } else if (schema.additionalProperties === false) {
        errors.push(`${path}.${key} 不支持`)
      } else if (isObject(schema.additionalProperties)) {
        validateNode(schema.additionalProperties, item, `${path}.${key}`, errors)
      }
    }
  } else if (schema.type === 'array' && Array.isArray(value) && isObject(schema.items)) {
    value.forEach((item, index) => validateNode(schema.items, item, `${path}[${index}]`, errors))
  }
}

export function validateCommandArgs(parameters, args) {
  const errors = []
  validateNode(normalizeParameters(parameters), args, 'args', errors)
  return errors
}

function propertyLine(key, schema, required) {
  const value = isObject(schema) ? schema : {}
  const bits = [`- ${key} (${typeLabel(value)}${required ? '，必填' : ''})`]
  if (Array.isArray(value.enum) && value.type !== 'boolean') {
    bits.push('可选：' + value.enum.join(' / '))
  }
  if (value.description) bits.push(value.description)
  if (value.type === 'object' && isObject(value.properties)) {
    bits.push('子字段：' + Object.keys(value.properties).join(', '))
  }
  if (value.type === 'array' && isObject(value.items)) {
    if (isObject(value.items.properties)) bits.push('每项字段：' + Object.keys(value.items.properties).join(', '))
    else if (value.items.type) bits.push('每项类型：' + typeLabel(value.items))
  }
  return bits.join('：')
}

function formatParameterList(parameters) {
  const schema = normalizeParameters(parameters)
  const properties = isObject(schema.properties) ? schema.properties : {}
  const required = Array.isArray(schema.required) ? schema.required : []
  const keys = Object.keys(properties)
  if (keys.length === 0) return '（这个动作不需要参数）'
  return keys.map((key) => propertyLine(key, properties[key], required.includes(key))).join('\n')
}

function buildDescription(commands, { groups, meta }) {
  const grouped = new Map(groups.map((group) => [group, []]))
  for (const command of commands) {
    const item = meta[command.name]
    const group = item?.group ?? '其他'
    if (!grouped.has(group)) grouped.set(group, [])
    grouped.get(group).push(`${command.name}（${item?.risk ?? '动作'}）：${item?.summary ?? '内置动作'}`)
  }
  const lines = [
    'dsh-whale-eye 的唯一入口：用 action 选择内置动作，动作参数放在 args 对象；没有参数时可省略 args。为减少模型填错，参数也可以直接平铺在调用里（兼容，推荐仍放 args）。',
    '动作说明里提到的 screen_* 和 whale_playbook_* 都是这个工具的 action 名，不是独立工具。',
    '',
  ]
  for (const group of groups) {
    const items = grouped.get(group)
    if (items?.length) lines.push(`${group}：` + items.join('；'))
  }
  lines.push(
    '',
    'help：不带 args.name 时列出动作；传 args.name（例如 screen_click）看某个动作的完整说明和参数。',
    '规则：先看后操作；图片坐标用 imgX/imgY，屏幕坐标用 x/y；动作成功后回“已执行”；默认附动作结束后的结果图（observe:false 可跳过并关闭这次动作后的主动观察）；部分操作支持 purpose 和 expect（动作后的结果验收）；图片已随结果返回，不必再 read_image；本会话 reasoningEffort 建议 low/medium。',
  )
  return lines.join('\n')
}

function helpText(commands, byName, args, { meta, hiddenCommands, hiddenByName }) {
  const target = typeof args?.name === 'string' && args.name.trim() ? args.name.trim() : ''
  if (!target) {
    const lines = [
      'whale 内置动作（统一入口 action）：',
      ...commands.map((command) => {
        const item = meta[command.name]
        return `- ${command.name} [${item?.group ?? '其他'}/${item?.risk ?? '动作'}]${item?.summary ? '：' + item.summary : ''}`
      }),
    ]
    if (hiddenCommands.length > 0) {
      lines.push(
        '',
        '底层应急动作（用 advanced 调用；也可用 help 直接查某个名字）：' + hiddenCommands.map((item) => item.name).join(', '),
      )
    }
    lines.push(
      '',
      `看某个动作的完整参数：whale({action:"help", args:{name:"${commands[0]?.name ?? 'help'}"}})。`,
    )
    return lines.join('\n')
  }
  const command = byName.get(target)
  if (command) {
    const item = meta[command.name]
    return [
      `动作：${command.name}`,
      `分组：${item?.group ?? '其他'}；风险：${item?.risk ?? '动作'}`,
      `说明：${command.description}`,
      '参数（args）：',
      formatParameterList(command.parameters),
      '',
      '调用示例：whale({action:"' + command.name + '", args:{…}})',
    ].join('\n')
  }
  const hidden = hiddenByName.get(target)
  if (!hidden) {
    return `未知动作 "${target}"。可用：${commands.map((item) => item.name).join(', ')}`
  }
  const item = meta[target]
  return [
    `底层动作：${target}（通过 advanced 调用）`,
    `分组：${item?.group ?? '其他'}；风险：${item?.risk ?? '动作'}`,
    `说明：${hidden.description}`,
    '参数（args）：',
    formatParameterList(hidden.parameters),
    '',
    `调用示例：whale({action:"advanced", args:{name:"${target}", args:{…}}})`,
  ].join('\n')
}

function collectArgs(input) {
  if (!isObject(input)) return { action: undefined, args: {} }
  const { action, args, ...flat } = input
  if (args === undefined || args === null) return { action, args: flat }
  if (!isObject(args)) return { action, args }
  return { action, args: { ...flat, ...args } }
}

function normalizeResult(value) {
  if (typeof value === 'string') return { text: value }
  if (isObject(value)) {
    const out = { text: typeof value.text === 'string' ? value.text : '' }
    if (value.image) out.image = value.image
    return out
  }
  return { text: String(value ?? '') }
}

export function createWhaleTool({
  commands,
  timeoutMs = 120000,
  meta = ACTION_META,
  groups = ACTION_GROUPS,
  hiddenCommands = [],
  description,
  onExecuted,
}) {
  const list = Array.from(commands instanceof Map ? commands.values() : commands)
  const byName = new Map(list.map((command) => [command.name, command]))
  const hiddenList = Array.from(hiddenCommands instanceof Map ? hiddenCommands.values() : hiddenCommands)
  const hiddenByName = new Map(hiddenList.map((command) => [command.name, command]))
  const sorted = list.slice().sort((a, b) => {
    const ai = groups.indexOf(meta[a.name]?.group ?? '其他')
    const bi = groups.indexOf(meta[b.name]?.group ?? '其他')
    return (ai < 0 ? 99 : ai) - (bi < 0 ? 99 : bi)
  })
  const actionNames = ['help', ...sorted.map((command) => command.name)]
  return defineTool({
    name: WHALE_TOOL_NAME,
    description: description ?? buildDescription(sorted, { groups, meta }),
    parameters: {
      action: {
        type: 'string',
        required: true,
        enum: actionNames,
        description: '内置动作名；help 用于查看动作说明和参数',
      },
      args: {
        type: 'object',
        additionalProperties: true,
        description: '动作参数对象；不同 action 字段不同，没有参数时可省略或传 {}。也可直接把参数平铺在 whale 调用里（兼容）。',
      },
    },
    output: receiptOutput,
    timeoutMs,
    isConcurrencySafe: () => false,
    async execute(input, exec) {
      const { action, args } = collectArgs(input)
      if (!action) return { text: 'whale 需要 action；用 action:"help" 查看可用动作。' }
      if (action === 'help') return { text: helpText(sorted, byName, args, { meta, hiddenCommands: hiddenList, hiddenByName }) }
      const command = byName.get(action)
      if (!command) {
        return { text: `未知 action "${action}"；用 action:"help" 查看可用动作。` }
      }
      if (!isObject(args)) return { text: 'args 必须是对象；没有参数可省略或传 {}。' }
      const errors = validateCommandArgs(command.parameters, args)
      if (errors.length > 0) {
        return {
          text: `action "${action}" 参数不合法：\n- ${errors.join('\n- ')}\n用 whale({action:"help", args:{name:"${action}"}}) 查看完整参数。`,
        }
      }
      const result = normalizeResult(await command.execute(args, exec))
      if (typeof onExecuted === 'function') {
        try { await onExecuted({ action, args, result, exec }) } catch { /* 旁路观察不能影响工具结果 */ }
      }
      return result
    },
  })
}
