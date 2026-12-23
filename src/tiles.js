/**
 * 视觉瓦片层：720p 全图之外的原生分辨率局部。
 *
 * 网格按屏幕物理像素计算，瓦片彼此重叠，避免文字/按钮正好落在切缝上。
 * 这里只做纯计算；截图、裁剪和工具注册在 capture/tools 里。
 */
import { makeMapping } from './mapping.js'
import { makeThumb } from './grid.js'

export const DEFAULT_TILE_OVERLAP = 0.2
export const MAX_TILE_SELECTION = 6

function clampInt(value, fallback, min, max) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, Math.trunc(n)))
}

function clampNumber(value, fallback, min, max) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, n))
}

/**
 * 生成瓦片网格。
 * 默认横屏 4x3、竖屏 3x4；每块尺寸和步长保证整屏被完整覆盖且相邻块有重叠。
 */
export function buildTileGrid(screenW, screenH, options = {}) {
  if (!Number.isFinite(screenW) || !Number.isFinite(screenH) || screenW <= 0 || screenH <= 0) {
    throw new Error(`屏幕尺寸无效: ${screenW}x${screenH}`)
  }
  const landscape = screenW >= screenH
  const cols = clampInt(options.cols, landscape ? 4 : 3, 2, 6)
  const rows = clampInt(options.rows, landscape ? 3 : 4, 2, 6)
  const overlap = clampNumber(options.overlap, DEFAULT_TILE_OVERLAP, 0, 0.45)

  const tileW = Math.min(screenW, Math.max(1, Math.ceil(screenW / (1 + (cols - 1) * (1 - overlap)))))
  const tileH = Math.min(screenH, Math.max(1, Math.ceil(screenH / (1 + (rows - 1) * (1 - overlap)))))
  const strideX = cols > 1 ? (screenW - tileW) / (cols - 1) : 0
  const strideY = rows > 1 ? (screenH - tileH) / (rows - 1) : 0

  const tiles = []
  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < cols; col++) {
      const x = Math.round(col * strideX)
      const y = Math.round(row * strideY)
      const width = col === cols - 1 ? screenW - x : Math.min(tileW, screenW - x)
      const height = row === rows - 1 ? screenH - y : Math.min(tileH, screenH - y)
      tiles.push({
        id: `r${row + 1}c${col + 1}`,
        row: row + 1,
        col: col + 1,
        x, y, width, height,
      })
    }
  }
  return {
    screenW, screenH, cols, rows, overlap,
    tileWidth: tileW, tileHeight: tileH,
    tiles,
  }
}

/** 按 ID 找瓦片；找不到返回 null。 */
export function findTile(grid, id) {
  const key = String(id ?? '').trim().toLowerCase()
  return grid.tiles.find((tile) => tile.id === key) ?? null
}

/**
 * 解析一组瓦片 ID，返回它们在屏幕上的外接矩形。
 * 允许任意组合，但一次最多 6 块；工具端建议 1–4 块。
 */
export function selectTiles(grid, ids) {
  if (!Array.isArray(ids) || ids.length === 0) {
    throw new Error('ids 需要是非空的瓦片 ID 数组，例如 ["r2c2"]')
  }
  const unique = [...new Set(ids.map((id) => String(id ?? '').trim().toLowerCase()).filter(Boolean))]
  if (unique.length === 0) throw new Error('ids 里没有有效瓦片 ID')
  if (unique.length > MAX_TILE_SELECTION) {
    throw new Error(`一次最多取 ${MAX_TILE_SELECTION} 块瓦片，收到 ${unique.length} 块`)
  }
  const selected = unique.map((id) => {
    const tile = findTile(grid, id)
    if (!tile) throw new Error(`找不到瓦片 ${id}；可用范围 r1c1..r${grid.rows}c${grid.cols}`)
    return tile
  })
  const x = Math.min(...selected.map((tile) => tile.x))
  const y = Math.min(...selected.map((tile) => tile.y))
  const right = Math.max(...selected.map((tile) => tile.x + tile.width))
  const bottom = Math.max(...selected.map((tile) => tile.y + tile.height))
  return {
    ids: unique.map((id) => findTile(grid, id).id),
    tiles: selected,
    x, y, width: right - x, height: bottom - y,
    rows: selected.map((tile) => tile.row),
    cols: selected.map((tile) => tile.col),
  }
}

/**
 * 两帧画面之间的变化落在哪些瓦片上。
 * 小变化返回变化最多的 1–2 块；大范围变化返回 full，让调用方改发全屏。
 */
export function changedTilesBetween(before, after, grid, options = {}) {
  if (!before || !after || !grid) return null
  if (before.width !== after.width || before.height !== after.height) return { full: true, reason: 'size' }
  const thumbW = Math.max(16, Math.round(options.thumbWidth ?? 256))
  const thumbH = Math.max(9, Math.round(options.thumbHeight ?? 144))
  const a = makeThumb(before, thumbW, thumbH)
  const b = makeThumb(after, thumbW, thumbH)
  const counts = new Map(grid.tiles.map((tile) => [tile.id, 0]))
  let changed = 0
  for (let y = 0; y < thumbH; y++) {
    const sy = ((y + 0.5) / thumbH) * grid.screenH
    for (let x = 0; x < thumbW; x++) {
      const i = (y * thumbW + x) * 3
      const d = Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2])
      if (d <= 30) continue
      changed += 1
      const sx = ((x + 0.5) / thumbW) * grid.screenW
      for (const tile of grid.tiles) {
        if (sx >= tile.x && sx < tile.x + tile.width && sy >= tile.y && sy < tile.y + tile.height) {
          counts.set(tile.id, counts.get(tile.id) + 1)
        }
      }
    }
  }
  if (changed === 0) return null
  const fraction = changed / (thumbW * thumbH)
  if (fraction >= (options.fullFraction ?? 0.25)) return { full: true, reason: 'large', fraction }
  const ranked = [...counts.entries()]
    .filter(([, count]) => count > 0)
    .sort((a, b) => b[1] - a[1])
    .slice(0, Math.max(1, Math.min(MAX_TILE_SELECTION, Math.round(options.maxTiles ?? 2))))
  if (ranked.length === 0) return null
  const ids = ranked.map(([id]) => id)
  let selection
  try { selection = selectTiles(grid, ids) } catch { return null }
  const areaFraction = (selection.width * selection.height) / (grid.screenW * grid.screenH)
  if (areaFraction >= (options.fullAreaFraction ?? 0.6)) return { full: true, reason: 'large-area', fraction, ids, selection }
  return { full: false, ids, selection, fraction }
}

/** 工具结果里的紧凑索引说明。 */
export function formatTileIndex(grid) {
  return `瓦片索引 ${grid.cols}x${grid.rows}（重叠 ${Math.round(grid.overlap * 100)}%）：r1c1 左上，行号向下、列号向右；单块约 ${grid.tileWidth}x${grid.tileHeight} 屏幕像素。`
    + ' 需要看清局部时调用 screen_tile({ids:["r2c2"]})；可一次合并相邻 1–4 块，不要一次取完整屏。'
}

/**
 * 裁剪后的图映射：以 crop 的屏幕原点为基准，尺寸按输出图（可能被放大）。
 * 生成的 mapping 可直接交给 imageToScreen，支持点击时的 imgX/imgY。
 */
export function makeCropMapping(baseMapping, crop, outW, outH) {
  return makeMapping({
    screenX: baseMapping.screenX + crop.x * baseMapping.scaleX,
    screenY: baseMapping.screenY + crop.y * baseMapping.scaleY,
    screenW: crop.width * baseMapping.scaleX,
    screenH: crop.height * baseMapping.scaleY,
    imgW: outW,
    imgH: outH,
  })
}
