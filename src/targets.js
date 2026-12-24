/**
 * 目标定位：按可见文字在 UI Automation 控件里找，找不到再交给 OCR。
 * 只做匹配和坐标换算，不执行动作。
 */
import { imageToScreen } from './mapping.js'

function fold(value) {
  return String(value ?? '')
    .normalize('NFKC')
    .replace(/\s+/g, ' ')
    .trim()
    .toLocaleLowerCase()
}

/** 统一目标参数：目前只接受可见文字，避免把绝对坐标当成“目标”。 */
export function normalizeTarget(input) {
  if (typeof input === 'string') input = { text: input }
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('target 需要对象，例如 {"text":"继续"}')
  }
  const text = typeof input.text === 'string' ? input.text.trim() : ''
  if (!text) throw new Error('target.text 不能为空')
  if (text.length > 200) throw new Error('target.text 最多 200 个字符')
  return { text }
}

function textScore(candidate, query) {
  const c = fold(candidate)
  const q = fold(query)
  if (!c || !q) return -1
  if (c === q) return 100
  if (c.startsWith(q)) return 75
  if (c.includes(q)) return 55
  return -1
}

function validRect(item) {
  const x = Number(item?.x)
  const y = Number(item?.y)
  const width = Number(item?.width)
  const height = Number(item?.height)
  return Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(width) && Number.isFinite(height)
    && width > 0 && height > 0
}

/** 在 UIA 控件快照里找目标；同名时优先 enabled，再按精确匹配排序。 */
export function matchControls(controls, query) {
  let best = null
  for (const control of Array.isArray(controls) ? controls : []) {
    if (!validRect(control)) continue
    const score = textScore(control?.name, query)
    if (score < 0) continue
    const adjusted = score + (control?.enabled === false ? -10 : 5)
    const candidate = {
      source: 'uia',
      text: String(control?.name ?? ''),
      type: String(control?.type ?? 'Control'),
      x: Math.round(Number(control.x) + Number(control.width) / 2),
      y: Math.round(Number(control.y) + Number(control.height) / 2),
      score: adjusted,
      enabled: control?.enabled !== false,
      rect: { x: Math.round(control.x), y: Math.round(control.y), width: Math.round(control.width), height: Math.round(control.height) },
    }
    if (!best || candidate.score > best.score) best = candidate
  }
  if (!best) return null
  const { score, ...result } = best
  return result
}

/** 在 Windows OCR 行里找目标，返回截图映射换算后的屏幕中心点。 */
export function matchOcrLines(lines, query, mapping) {
  let best = null
  for (const line of Array.isArray(lines) ? lines : []) {
    const score = textScore(line?.text, query)
    if (score < 0) continue
    const x = Number(line?.x)
    const y = Number(line?.y)
    const width = Number(line?.width)
    const height = Number(line?.height)
    if (![x, y, width, height].every(Number.isFinite) || width <= 0 || height <= 0) continue
    let point
    try {
      point = imageToScreen(mapping, x + width / 2, y + height / 2)
    } catch {
      continue
    }
    const candidate = {
      source: 'ocr',
      text: String(line?.text ?? ''),
      x: Math.round(point.x),
      y: Math.round(point.y),
      score,
      rect: { x: Math.round(point.x - (width / 2) * mapping.scaleX), y: Math.round(point.y - (height / 2) * mapping.scaleY), width: Math.round(width * mapping.scaleX), height: Math.round(height * mapping.scaleY) },
    }
    if (!best || candidate.score > best.score) best = candidate
  }
  if (!best) return null
  const { score, ...result } = best
  return result
}

/** 给定一帧内的控件和 OCR 行，先控件后 OCR 找目标。 */
export function resolveTarget({ controls = [], ocrLines = [], mapping, query } = {}) {
  return matchControls(controls, query) ?? matchOcrLines(ocrLines, query, mapping)
}
