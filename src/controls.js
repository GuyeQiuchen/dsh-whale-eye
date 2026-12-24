// 前台窗口控件的参数和文本格式化。真正的 UIA 读取在 uia.js。
export const DEFAULT_MAX_ELEMENTS = 300
export const MAX_ELEMENTS_LIMIT = 300
export const DEFAULT_MAX_DEPTH = 20
export const MAX_DEPTH_LIMIT = 20

function clampInt(value, fallback, min, max) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, Math.trunc(n)))
}

export function normalizeControlLimits(args = {}) {
  return {
    maxElements: clampInt(args.maxElements, DEFAULT_MAX_ELEMENTS, 1, MAX_ELEMENTS_LIMIT),
    maxDepth: clampInt(args.maxDepth, DEFAULT_MAX_DEPTH, 0, MAX_DEPTH_LIMIT),
  }
}

function oneLine(value, maxLength) {
  const s = String(value ?? '').replace(/\s+/g, ' ').trim()
  if (s.length <= maxLength) return s
  return `${s.slice(0, Math.max(1, maxLength - 1))}…`
}

function integer(value) {
  const n = Number(value)
  return Number.isFinite(n) ? Math.round(n) : 0
}

/** 把 screen_controls 返回的控件变成 screen_click(ref) 可用的 U 编号索引。 */
export function buildControlRefs(controls = []) {
  const refs = new Map()
  ;(Array.isArray(controls) ? controls : []).forEach((control, index) => {
    const width = Number(control?.width)
    const height = Number(control?.height)
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return
    const x = Number(control?.x)
    const y = Number(control?.y)
    if (!Number.isFinite(x) || !Number.isFinite(y)) return
    const id = `U${index + 1}`
    refs.set(id, {
      id,
      kind: 'uia',
      name: oneLine(control?.name, 100),
      type: oneLine(control?.type || 'Control', 40),
      x: Math.round(x + width / 2),
      y: Math.round(y + height / 2),
      rect: { x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) },
    })
  })
  return refs
}

export function formatForegroundControls(payload) {
  if (!payload || payload.ok === false) {
    const error = oneLine(payload?.error || '未知错误', 200)
    return `读取前台控件失败：${error}。继续用 observe 截图`
  }

  const win = payload.window ?? {}
  const title = oneLine(win.title || '（无标题）', 140)
  const meta = [win.process, win.class].map((v) => oneLine(v, 80)).filter(Boolean)
  const header = `前台窗口: ${title}${meta.length ? `（${meta.join(' / ')}）` : ''}`
  const controls = Array.isArray(payload.controls) ? payload.controls : []

  if (!controls.length) {
    return `${header}\n未读到可用控件（该窗口可能不暴露 UI Automation）；继续用截图`
  }

  const lines = [
    header,
    `控件 ${controls.length} 个${payload.truncated ? '（可能已截断）' : ''}:`,
  ]
  controls.forEach((control, index) => {
    const depth = Math.max(0, Math.min(6, clampInt(control?.depth, 0, 0, 6)))
    const indent = '  '.repeat(depth)
    const type = oneLine(control?.type || 'Control', 40)
    const name = oneLine(control?.name, 90)
    const id = oneLine(control?.automationId, 60)
    const label = `${name ? `${type} "${name}"` : type}${id ? ` id=${id}` : ''}`
    const state = []
    if (control?.enabled === false) state.push('禁用')
    if (control?.focused === true) state.push('聚焦')
    lines.push(
      `${indent}U${index + 1}. ${label}  (x=${integer(control?.x)}, y=${integer(control?.y)}, w=${integer(control?.width)}, h=${integer(control?.height)})`
        + (state.length ? `  ${state.join(' ')}` : ''),
    )
  })
  lines.push('坐标是屏幕物理像素；U 编号可以给 click 的 ref 直接点击中心；控件来自 UI Automation 快照，操作前先看画面确认')
  return lines.join('\n')
}

export const CONTROL_ACTIONS = [
  'invoke', 'setValue', 'toggle', 'select', 'expand', 'collapse', 'focus', 'wait',
]
export const MAX_CONTROL_STEPS = 20
export const DEFAULT_CONTROL_STEP_DELAY_MS = 120
export const MAX_CONTROL_STEP_DELAY_MS = 2000

const TARGET_FIELDS = ['name', 'type', 'automationId', 'path']
const MAX_TARGET_TEXT = 200

function requiredText(value, label, index) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`第 ${index} 步缺少 ${label}`)
  }
  const text = value.trim()
  if (text.length > MAX_TARGET_TEXT) {
    throw new Error(`第 ${index} 步的 ${label} 太长（最多 ${MAX_TARGET_TEXT} 个字符）`)
  }
  return text
}

// 把批次参数收成确定形状。校验在 Node 侧做完，PowerShell 只执行已经过检查的步骤。
export function validateControlSteps(input) {
  if (!Array.isArray(input) || input.length === 0) {
    throw new Error('steps 必须是非空数组')
  }
  if (input.length > MAX_CONTROL_STEPS) {
    throw new Error(`steps 最多 ${MAX_CONTROL_STEPS} 步（收到 ${input.length} 步）`)
  }
  return input.map((raw, i) => {
    const index = i + 1
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error(`第 ${index} 步必须是对象`)
    }
    const action = String(raw.action ?? '').trim()
    if (!CONTROL_ACTIONS.includes(action)) {
      throw new Error(`第 ${index} 步的 action 不支持：${action || '（空）'}；可用 ${CONTROL_ACTIONS.join(' / ')}`)
    }
    const step = { action }
    if (action === 'wait') {
      const ms = clampInt(raw.ms, 300, 0, 60000)
      if (raw.ms !== undefined && !Number.isFinite(Number(raw.ms))) {
        throw new Error(`第 ${index} 步的 ms 必须是数字`)
      }
      step.ms = ms
      return step
    }
    if (!raw.target || typeof raw.target !== 'object' || Array.isArray(raw.target)) {
      throw new Error(`第 ${index} 步缺少 target。可用字段 ${TARGET_FIELDS.join(' / ')} 和 nth`)
    }
    const target = {}
    for (const field of TARGET_FIELDS) {
      if (raw.target[field] !== undefined) {
        target[field] = requiredText(raw.target[field], `target.${field}`, index)
      }
    }
    if (!Object.keys(target).length) {
      throw new Error(`第 ${index} 步的 target 至少要写 ${TARGET_FIELDS.join(' / ')} 之一`)
    }
    if (raw.target.nth !== undefined) {
      if (!Number.isInteger(Number(raw.target.nth)) || Number(raw.target.nth) < 0) {
        throw new Error(`第 ${index} 步的 target.nth 必须是从 0 开始的整数`)
      }
      target.nth = Number(raw.target.nth)
    }
    step.target = target
    if (action === 'setValue') {
      if (typeof raw.value !== 'string') throw new Error(`第 ${index} 步 setValue 需要字符串 value`)
      if (raw.value.length > 1000) throw new Error(`第 ${index} 步的 value 太长（最多 1000 个字符）`)
      step.value = raw.value
    }
    return step
  })
}

export function normalizeActionOptions(args = {}) {
  return {
    stepDelayMs: clampInt(args.stepDelayMs, DEFAULT_CONTROL_STEP_DELAY_MS, 0, MAX_CONTROL_STEP_DELAY_MS),
  }
}

function describeTarget(target) {
  if (!target) return '（无）'
  const parts = []
  for (const field of TARGET_FIELDS) {
    if (target[field] !== undefined) parts.push(`${field}=${oneLine(target[field], 70)}`)
  }
  if (target.nth !== undefined) parts.push(`nth=${target.nth}`)
  return parts.join(' ') || '（无）'
}

function nodeText(node) {
  if (!node) return ''
  const type = oneLine(node.type || 'Control', 40)
  const name = oneLine(node.name, 40)
  const id = oneLine(node.automationId, 40)
  return `${type}${name ? ` "${name}"` : ''}${id ? ` id=${id}` : ''}`
}

function formatNodePath(nodes) {
  if (!Array.isArray(nodes) || !nodes.length) return ''
  const shown = nodes.slice(-8).map(nodeText).filter(Boolean)
  return shown.join(' > ')
}

// 成功只回一行；失败给出停在哪个节点、已经完成几步，以及一张当时的前台截图。
export function formatControlActResult(result) {
  const done = Number.isFinite(Number(result?.completed)) ? Number(result.completed) : 0
  if (result?.ok) {
    const total = Number.isFinite(Number(result?.steps)) ? Number(result.steps) : done
    return `控件操作完成：${total} 步`
  }
  const lines = []
  const stepNo = result?.failedStep
  const action = oneLine(result?.action, 20)
  const reason = oneLine(result?.error || '未知错误', 200)
  lines.push(`控件操作失败${stepNo ? `（第 ${stepNo} 步${action ? ` ${action}` : ''}）` : ''}：${reason}`)
  if (result?.target) lines.push(`目标: ${describeTarget(result.target)}`)
  const win = result?.window ?? {}
  if (win.title || win.process) {
    const meta = [win.process, win.class].filter(Boolean).join(' / ')
    lines.push(`当前窗口: ${oneLine(win.title || '（无标题）', 120)}${meta ? `（${oneLine(meta, 80)}）` : ''}`)
  }
  const failedPath = formatNodePath(result?.nodePath)
  if (failedPath) lines.push(`失败控件路径: ${failedPath}`)
  else if (result?.errorCode === 'TARGET_NOT_FOUND' || result?.errorCode === 'TARGET_AMBIGUOUS') {
    lines.push('失败控件路径: 未定位到唯一控件')
  }
  const focusPath = formatNodePath(result?.focusPath)
  if (focusPath) lines.push(`当前聚焦: ${focusPath}`)
  lines.push(`已完成 ${done} 步`)
  if (result?.screenshot) lines.push(`当前画面: ${result.screenshot}`)
  lines.push('看画面后用 observe({controls:true}) 重新定位，再继续剩余步骤')
  return lines.join('\n')
}
