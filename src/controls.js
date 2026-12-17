// 前台窗口控件的参数和文本格式化。真正的 UIA 读取在 uia.js。
export const DEFAULT_MAX_ELEMENTS = 120
export const MAX_ELEMENTS_LIMIT = 300
export const DEFAULT_MAX_DEPTH = 10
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

export function formatForegroundControls(payload) {
  if (!payload || payload.ok === false) {
    const error = oneLine(payload?.error || '未知错误', 200)
    return `读取前台控件失败：${error}。继续用 screen_shot`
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
    const label = name ? `${type} "${name}"` : type
    const state = []
    if (control?.enabled === false) state.push('禁用')
    if (control?.focused === true) state.push('聚焦')
    lines.push(
      `${indent}${index + 1}. ${label}  (x=${integer(control?.x)}, y=${integer(control?.y)}, w=${integer(control?.width)}, h=${integer(control?.height)})`
        + (state.length ? `  ${state.join(' ')}` : ''),
    )
  })
  lines.push('坐标是屏幕物理像素；控件来自 UI Automation 快照，点击前先用 screen_shot 确认')
  return lines.join('\n')
}
