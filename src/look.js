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
    ocrRegion: args.ocrRegion == null ? null : normalizeOcrRegion(args.ocrRegion),
  }
}

/** 截图坐标里的 OCR 区域：只收截图坐标，原生像素换算交给插件。 */
export function normalizeOcrRegion(region) {
  if (!region || typeof region !== 'object') {
    throw new Error('ocrRegion 需要截图坐标里的 imgX、imgY、width、height')
  }
  const imgX = finite(region.imgX)
  const imgY = finite(region.imgY)
  const width = finite(region.width)
  const height = finite(region.height)
  if (imgX === null || imgY === null || width === null || height === null) {
    throw new Error('ocrRegion 需要数字 imgX、imgY、width、height')
  }
  if (imgX < 0 || imgY < 0 || width <= 0 || height <= 0) {
    throw new Error('ocrRegion 的 imgX/imgY 不能为负，width/height 必须大于 0')
  }
  const rounded = {
    imgX: Math.round(imgX),
    imgY: Math.round(imgY),
    width: Math.round(width),
    height: Math.round(height),
  }
  if (rounded.width < 1 || rounded.height < 1) {
    throw new Error('ocrRegion 的 width/height 太小')
  }
  return rounded
}

/** 校验区域在当前截图范围内；越界就报错，不静默截断。 */
export function validateOcrRegion(region, mapping) {
  if (!region) throw new Error('缺少 ocrRegion')
  if (!mapping || !Number.isFinite(mapping.imgW) || !Number.isFinite(mapping.imgH)) {
    throw new Error('当前截图没有可用的尺寸映射')
  }
  if (region.imgX < 0 || region.imgY < 0 || region.width <= 0 || region.height <= 0) {
    throw new Error('ocrRegion 的 imgX/imgY 不能为负，width/height 必须大于 0')
  }
  if (region.imgX + region.width > mapping.imgW || region.imgY + region.height > mapping.imgH) {
    throw new Error(`ocrRegion 超出当前截图范围（${mapping.imgW}x${mapping.imgH}）`)
  }
  return region
}

/** 截图坐标矩形 -> 屏幕物理像素矩形。用于把区域交给原生 OCR 图。 */
export function ocrRegionToScreenRect(region, mapping) {
  if (!mapping || !Number.isFinite(mapping.scaleX) || !Number.isFinite(mapping.scaleY)) {
    throw new Error('当前截图没有可用的坐标映射')
  }
  const screenX = finite(mapping.screenX) ?? 0
  const screenY = finite(mapping.screenY) ?? 0
  const left = screenX + region.imgX * mapping.scaleX
  const top = screenY + region.imgY * mapping.scaleY
  const right = screenX + (region.imgX + region.width) * mapping.scaleX
  const bottom = screenY + (region.imgY + region.height) * mapping.scaleY
  return {
    x: Math.floor(left),
    y: Math.floor(top),
    width: Math.max(1, Math.ceil(right) - Math.floor(left)),
    height: Math.max(1, Math.ceil(bottom) - Math.floor(top)),
  }
}

/** 屏幕物理像素矩形 -> OCR 图片像素矩形。覆盖该屏幕区域，不丢边。 */
export function screenRectToOcrRect(rect, mapping) {
  if (!mapping || !Number.isFinite(mapping.scaleX) || !Number.isFinite(mapping.scaleY)) {
    throw new Error('OCR 图片没有可用的坐标映射')
  }
  const screenX = finite(mapping.screenX) ?? 0
  const screenY = finite(mapping.screenY) ?? 0
  const imgW = finite(mapping.imgW)
  const imgH = finite(mapping.imgH)
  const left = Math.max(0, Math.floor((rect.x - screenX) / mapping.scaleX))
  const top = Math.max(0, Math.floor((rect.y - screenY) / mapping.scaleY))
  const right = Math.min(imgW ?? Infinity, Math.ceil((rect.x + rect.width - screenX) / mapping.scaleX))
  const bottom = Math.min(imgH ?? Infinity, Math.ceil((rect.y + rect.height - screenY) / mapping.scaleY))
  if (!Number.isFinite(right) || !Number.isFinite(bottom) || right <= left || bottom <= top) {
    throw new Error('OCR 区域换算后为空')
  }
  return { x: left, y: top, width: right - left, height: bottom - top }
}

/** 给裁剪后、可能放大的 OCR 图用的映射；OCR 行坐标仍能换算回屏幕。 */
export function cropOcrMapping(mapping, crop, scale = 1) {
  const factor = Number.isFinite(scale) && scale > 0 ? scale : 1
  return {
    ...mapping,
    scaleX: mapping.scaleX / factor,
    scaleY: mapping.scaleY / factor,
    screenX: (finite(mapping.screenX) ?? 0) + crop.x * mapping.scaleX,
    screenY: (finite(mapping.screenY) ?? 0) + crop.y * mapping.scaleY,
  }
}

/** 小区域自动放大，最多 3 倍；够大就不放大。 */
export function pickOcrCropScale(crop) {
  const maxDim = Math.max(crop?.width ?? 0, crop?.height ?? 0)
  if (!Number.isFinite(maxDim) || maxDim <= 0) return 1
  return Math.max(1, Math.min(3, Math.floor(1600 / maxDim)))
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
    const notes = []
    const region = input.region
    if (region) {
      notes.push(`区域 imgX=${region.imgX}, imgY=${region.imgY}, width=${region.width}, height=${region.height}`)
    } else {
      notes.push('整屏')
    }
    if (input.scale && input.scale > 1) notes.push(`放大 ${input.scale}x`)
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
