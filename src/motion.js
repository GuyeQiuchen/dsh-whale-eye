/**
 * 人手轨迹：指针沿带轻微弧度的路径移动，滚轮分几次加速、减速。
 * 这里只生成计划；真正的等待和 SendInput 在 win32/input.js 里执行。
 */

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value))
}

function finitePoint(point) {
  const x = Number(point?.x)
  const y = Number(point?.y)
  if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error('鼠标轨迹需要有限坐标')
  return { x, y }
}

function easeInOut(t) {
  const x = clamp(t, 0, 1)
  return x * x * (3 - 2 * x)
}

function cubic(a, b, c, d, t) {
  const u = 1 - t
  return u * u * u * a + 3 * u * u * t * b + 3 * u * t * t * c + t * t * t * d
}

/**
 * 从当前指针位置到目标位置生成一条短弧线。
 * 默认时长随距离增加，但限制在 160–380ms；每步约 16ms，末点精确落在目标。
 */
export function pointerMovePlan(from, to, options = {}) {
  const start = finitePoint(from)
  const end = finitePoint(to)
  const dx = end.x - start.x
  const dy = end.y - start.y
  const distance = Math.hypot(dx, dy)

  if (distance < 1) {
    return {
      from: start, to: end, distance, durationMs: 0, steps: 0,
      points: [{ x: Math.round(end.x), y: Math.round(end.y), delayMs: 0 }],
    }
  }

  const defaultDuration = Math.min(380, 160 + Math.sqrt(distance) * 7)
  const requestedDuration = Number(options.durationMs)
  const durationMs = clamp(Number.isFinite(requestedDuration) ? requestedDuration : defaultDuration, 60, 1200)
  const steps = clamp(Math.round(durationMs / 16), 4, 32)
  const random = typeof options.random === 'function' ? options.random : Math.random

  // 稍微偏离直线，而不是每次都像尺子画出来；靠近目标时弧线仍然很小。
  const bendMagnitude = clamp(distance * 0.035, 0.8, 28) * (0.7 + random() * 0.6)
  const bend = (random() < 0.5 ? -1 : 1) * bendMagnitude
  const normalX = -dy / distance
  const normalY = dx / distance
  const c1 = { x: start.x + dx / 3 + normalX * bend, y: start.y + dy / 3 + normalY * bend }
  const c2 = { x: start.x + dx * 2 / 3 + normalX * bend, y: start.y + dy * 2 / 3 + normalY * bend }

  const interval = durationMs / steps
  const points = []
  for (let i = 1; i <= steps; i++) {
    const t = i / steps
    const e = i === steps ? 1 : easeInOut(t)
    const jitter = i < steps ? (random() - 0.5) * Math.min(0.9, distance * 0.002) : 0
    const x = cubic(start.x, c1.x, c2.x, end.x, e) + jitter
    const y = cubic(start.y, c1.y, c2.y, end.y, e) - jitter
    points.push({ x: Math.round(x), y: Math.round(y), delayMs: Math.round(interval) })
  }
  points[points.length - 1] = {
    x: Math.round(end.x),
    y: Math.round(end.y),
    delayMs: Math.max(0, Math.round(durationMs - interval * (steps - 1))),
  }

  return { from: start, to: end, distance, durationMs, steps, points }
}

function wheelIntervals(count, totalMs) {
  // 起步慢一点、中段快、结尾收住；权重之和为 1。
  const weights = Array.from({ length: count }, (_, i) => {
    const phase = (i + 0.5) / count
    return 0.55 + 0.9 * Math.sin(Math.PI * phase)
  })
  const sum = weights.reduce((acc, value) => acc + value, 0) || 1
  return weights.map((weight) => Math.max(1, Math.round((weight / sum) * totalMs)))
}

/**
 * 把一次 scroll 调用拆成多次滚轮事件。delta 仍以 120 为一格，
 * 先纵后横；时长随格数增加，但不按比例无限拉长。
 */
export function wheelScrollPlan({ deltaY = 0, deltaX = 0, initialDelayMs = 45, settleMs = 70 } = {}) {
  const events = []
  const axisPlan = (delta, axis) => {
    const notches = Math.round((Number(delta) || 0) / 120)
    if (!notches) return
    const count = Math.abs(notches)
    const sign = Math.sign(notches)
    const duration = clamp(120 + count * 28, 150, 650)
    const intervals = wheelIntervals(count, duration)
    for (let i = 0; i < count; i++) {
      events.push({
        axis,
        delta: sign * 120,
        delayMs: (i === 0 ? initialDelayMs : 0) + intervals[i],
      })
    }
  }
  axisPlan(deltaY, 'y')
  axisPlan(deltaX, 'x')
  return {
    events,
    notchesY: Math.abs(Math.round((Number(deltaY) || 0) / 120)),
    notchesX: Math.abs(Math.round((Number(deltaX) || 0) / 120)),
    settleMs: events.length > 0 ? Math.max(0, Number(settleMs) || 0) : 0,
  }
}
