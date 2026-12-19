// 图片 OCR 文字层的纯逻辑：screen_shot 在 ocr:true 时把它作为图片的加强一起返回。
// 不读取控件，也不点击；控件读取和操作属于 screen_controls / screen_act。
export const DEFAULT_LOOK_MAX_OCR_LINES = 40
export const MAX_LOOK_OCR_LINES = 100

function clampInt(value, fallback, min, max) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, Math.trunc(n)))
}

export function normalizeOcrOptions(args = {}) {
  return {
    maxOcrLines: clampInt(args.maxOcrLines, DEFAULT_LOOK_MAX_OCR_LINES, 1, MAX_LOOK_OCR_LINES),
  }
}

function oneLine(value, maxLength = 80) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim()
  if (text.length <= maxLength) return text
  return `${text.slice(0, Math.max(1, maxLength - 1))}…`
}

function quote(value) {
  return oneLine(value, 90).replace(/"/g, "'")
}

function finite(value) {
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

export function centerOf(rect) {
  return {
    x: Math.round(rect.x + rect.width / 2),
    y: Math.round(rect.y + rect.height / 2),
  }
}

/** 图片像素矩形 -> 屏幕物理像素矩形。 */
export function ocrRectToScreen(line, mapping) {
  const x = finite(line?.x)
  const y = finite(line?.y)
  const width = finite(line?.width)
  const height = finite(line?.height)
  if (x === null || y === null || width === null || height === null || width <= 0 || height <= 0) return null
  if (!mapping || !Number.isFinite(mapping.scaleX) || !Number.isFinite(mapping.scaleY)) return null
  const screenX = finite(mapping.screenX) ?? 0
  const screenY = finite(mapping.screenY) ?? 0
  const left = screenX + x * mapping.scaleX
  const top = screenY + y * mapping.scaleY
  return {
    x: Math.round(left),
    y: Math.round(top),
    width: Math.max(1, Math.round(width * mapping.scaleX)),
    height: Math.max(1, Math.round(height * mapping.scaleY)),
  }
}

/**
 * @param {{ocrLines?:Array<object>, mapping?:object, maxOcrLines?:number, ocrTotal?:number}} input
 */
export function buildOcrElements(input = {}) {
  const maxOcrLines = clampInt(input.maxOcrLines, DEFAULT_LOOK_MAX_OCR_LINES, 1, MAX_LOOK_OCR_LINES)
  const validOcr = []
  for (const line of Array.isArray(input.ocrLines) ? input.ocrLines : []) {
    const text = oneLine(line?.text, 200)
    if (!text) continue
    const rect = ocrRectToScreen(line, input.mapping)
    if (!rect) continue
    validOcr.push({ text, ...rect })
  }
  // OCR 引擎按检测顺序返回，按阅读顺序排一下，便于和截图对照。
  validOcr.sort((a, b) => a.y - b.y || a.x - b.x)
  return {
    ocr: validOcr.slice(0, maxOcrLines),
    ocrTotal: Number.isFinite(Number(input.ocrTotal)) ? Number(input.ocrTotal) : validOcr.length,
    ocrTruncated: validOcr.length > maxOcrLines,
  }
}

function formatCenter(rect) {
  const c = centerOf(rect)
  return `中心=(${c.x}, ${c.y}) 矩形=(${rect.x}, ${rect.y}, ${rect.width}, ${rect.height})`
}

/** screen_shot 的 OCR 段：截图行由调用方输出，这里只输出文字层和边界说明。 */
export function formatOcrSection(input = {}) {
  const ocr = input.ocr ?? {}
  const elements = input.elements ?? buildOcrElements()
  const lines = []

  if (!ocr.ok) {
    lines.push(`OCR: 读取失败：${oneLine(ocr.error || '未知错误', 160)}`)
  } else if (!elements.ocr.length) {
    lines.push('OCR: 没有读到可用文字')
  } else {
    const notes = ['整屏']
    if (ocr.language) notes.push(ocr.language)
    if (ocr.recognizeMs) notes.push(`引擎 ${ocr.recognizeMs}ms`)
    if (elements.ocrTruncated) notes.push(`共 ${elements.ocrTotal} 行，已截断`)
    lines.push(`OCR 文本 ${elements.ocr.length} 行（${notes.join('，')}）:`)
    elements.ocr.forEach((line, index) => {
      lines.push(`O${index + 1}. [OCR] "${quote(line.text)}"  ${formatCenter(line)}`)
    })
  }

  lines.push('说明: OCR 是图片的文字加强，坐标是屏幕物理像素；不读取控件。控件读取用 screen_controls，操作用 screen_act 或 screen_click 的 U 编号。')
  return lines.join('\n')
}
