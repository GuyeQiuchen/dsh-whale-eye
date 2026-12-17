/**
 * 帧差分与网格拼图 —— 连续看视频/游戏时的「减速层」。
 *
 * 采集侧每秒 5–15 帧进缓冲，但模型一次只看一张图：
 *   makeThumb   把帧缩成 64×36 的小指纹
 *   diffThumbs  两帧指纹的「变化像素占比」（肉眼可见差异的像素比例，0–1）
 *   composeGrid 把最近的若干帧拼成一张网格图（默认 3×3）
 *
 * 这样「看一段过程」是看一张网格 + 可选一张关键帧全图，而不是逐帧看 n 张。
 */

/** 从帧提取 64×36 缩略指纹（中心采样，够快也够判变化）。 */
export function makeThumb(frame, tw = 64, th = 36) {
  const { width, height, data } = frame
  const thumb = new Uint8Array(tw * th * 3)
  for (let y = 0; y < th; y++) {
    const sy = Math.min(height - 1, Math.floor(((y + 0.5) * height) / th))
    for (let x = 0; x < tw; x++) {
      const sx = Math.min(width - 1, Math.floor(((x + 0.5) * width) / tw))
      const si = (sy * width + sx) * 3
      const di = (y * tw + x) * 3
      thumb[di] = data[si]
      thumb[di + 1] = data[si + 1]
      thumb[di + 2] = data[si + 2]
    }
  }
  return thumb
}

/**
 * 两帧指纹的「变化像素占比」：肉眼可见差异（三通道差和 > 30）的像素比例，0–1。
 *
 * 不用平均像素差——视频窗口只占屏幕一小块时，全屏平均差会被大面积静态 UI 稀释到
 * 0.5%，看起来像「静止」。改用变化像素占比后，视频窗口里的动作能占到 5–30%，
 * 阈值 2% 就能正确判为「变化」。
 */
export function diffThumbs(a, b) {
  if (!a || !b || a.length !== b.length) return 1
  let changed = 0
  const total = a.length / 3
  for (let i = 0; i < a.length; i += 3) {
    const d = Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2])
    if (d > 30) changed++
  }
  return changed / total
}

/**
 * 把若干帧拼成一张网格图（最近邻缩放，网格用来看变化，不追求清晰度）。
 * @param {Array<{width:number,height:number,data:Buffer}>} frames
 * @param {{cols?:number, cellW?:number, cellH?:number}} [options]
 */
export function composeGrid(frames, options = {}) {
  const cols = Math.max(1, Math.min(4, Math.round(options.cols ?? 3)))
  const cellW = Math.max(64, Math.round(options.cellW ?? 426))
  const cellH = Math.max(48, Math.round(options.cellH ?? 240))
  const rows = Math.max(1, Math.ceil(frames.length / cols))
  const width = cols * cellW
  const height = rows * cellH
  const out = Buffer.alloc(width * height * 3)

  for (let i = 0; i < frames.length; i++) {
    const f = frames[i]
    const cx = (i % cols) * cellW
    const cy = Math.floor(i / cols) * cellH
    for (let y = 0; y < cellH; y++) {
      const sy = Math.min(f.height - 1, Math.floor((y * f.height) / cellH))
      for (let x = 0; x < cellW; x++) {
        const sx = Math.min(f.width - 1, Math.floor((x * f.width) / cellW))
        const si = (sy * f.width + sx) * 3
        const di = ((cy + y) * width + cx + x) * 3
        out[di] = f.data[si]
        out[di + 1] = f.data[si + 1]
        out[di + 2] = f.data[si + 2]
      }
    }
  }
  return { width, height, data: out }
}
