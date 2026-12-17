/**
 * 坐标映射：截图像素 <-> 屏幕物理像素。
 *
 * 截图等比缩到 imgW x imgH（宽 ≤1280、高 ≤720），屏幕 screenW x screenH 与它成同一比例：
 *   scaleX = screenW / imgW,  scaleY = screenH / imgH
 * 截图像素 (ix, iy) 覆盖屏幕区间 [ix*scaleX, (ix+1)*scaleX) x [iy*scaleY, (iy+1)*scaleY)。
 * 返回该区间中心所在的屏幕像素（像素中心法则），反向用 floor 归入唯一图像像素。
 * 正向等价于 round(ix*scaleX + (scaleX-1)/2)：floor((ix+0.5)*scaleX + 0.5) 与它同解。
 *
 * 两个方向都要过边界检查：越界返回明确错误，不静默截断。
 */

export class MappingError extends Error {
  constructor(message) {
    super(message)
    this.name = 'MappingError'
  }
}

/**
 * @param {{screenX?:number, screenY?:number, screenW:number, screenH:number,
 *          imgW:number, imgH:number}} opts
 */
export function makeMapping({ screenX = 0, screenY = 0, screenW, screenH, imgW, imgH }) {
  for (const [name, value] of Object.entries({ screenW, screenH, imgW, imgH })) {
    if (!Number.isFinite(value) || value <= 0) {
      throw new MappingError(`${name} 必须是正数，收到 ${value}`)
    }
  }
  if (!Number.isFinite(screenX) || !Number.isFinite(screenY)) {
    throw new MappingError('screenX/screenY 必须是数字')
  }
  return {
    screenX,
    screenY,
    screenW,
    screenH,
    imgW,
    imgH,
    scaleX: screenW / imgW,
    scaleY: screenH / imgH,
  }
}

/** 截图像素中心 -> 屏幕像素坐标（取该像素覆盖屏幕区间的中心像素）。 */
export function imageToScreen(m, ix, iy) {
  if (!Number.isFinite(ix) || !Number.isFinite(iy)) {
    throw new MappingError(`截图像素坐标必须是数字，收到 (${ix}, ${iy})`)
  }
  if (ix < 0 || ix >= m.imgW || iy < 0 || iy >= m.imgH) {
    throw new MappingError(`截图像素 (${ix}, ${iy}) 越界（图 ${m.imgW}x${m.imgH}）`)
  }
  // 该像素覆盖 [ix*scale, (ix+1)*scale)，中心 = ix*scale + scale/2；四舍五入到最近的屏幕像素。
  return {
    x: m.screenX + Math.round(ix * m.scaleX + (m.scaleX - 1) / 2),
    y: m.screenY + Math.round(iy * m.scaleY + (m.scaleY - 1) / 2),
  }
}

/** 屏幕像素 -> 截图像素（唯一归属，floor）。 */
export function screenToImage(m, sx, sy) {
  if (!Number.isFinite(sx) || !Number.isFinite(sy)) {
    throw new MappingError(`屏幕坐标必须是数字，收到 (${sx}, ${sy})`)
  }
  const ix = Math.floor((sx - m.screenX) / m.scaleX)
  const iy = Math.floor((sy - m.screenY) / m.scaleY)
  if (ix < 0 || ix >= m.imgW || iy < 0 || iy >= m.imgH) {
    throw new MappingError(`屏幕坐标 (${sx}, ${sy}) 不在截图范围内`)
  }
  return { ix, iy }
}

/** 截图整块区域对应的屏幕矩形（用于整图到屏幕的换算）。 */
export function imageRectToScreen(m) {
  return { x: m.screenX, y: m.screenY, width: m.screenW, height: m.screenH }
}

/** 把映射写成工具结果里可直接读的说明。 */
export function describeMapping(m) {
  return {
    screen: { x: m.screenX, y: m.screenY, w: m.screenW, h: m.screenH },
    image: { w: m.imgW, h: m.imgH },
    scaleX: m.scaleX,
    scaleY: m.scaleY,
    formula: {
      imageToScreen: 'sx = screen.x + floor((ix + 0.5) * scaleX), sy = screen.y + floor((iy + 0.5) * scaleY)',
      screenToImage: 'ix = floor((sx - screen.x) / scaleX), iy = floor((sy - screen.y) / scaleY)',
    },
  }
}
