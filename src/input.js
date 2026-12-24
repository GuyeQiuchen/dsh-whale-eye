/**
 * 动作封装：坐标统一解析（屏幕坐标或截图坐标），动作落到 win32 的 SendInput 上。
 */
import { click, drag, scroll, typeText, pressKey, hotkey, moveCursorHuman } from './win32.js'
import { imageToScreen } from './mapping.js'

/**
 * 解析动作点：给 {x,y} 用屏幕坐标；给 {imgX,imgY} 用截图坐标按 mapping 换算。
 * 两样都缺或同时给，直接报错，不猜。
 */
export function resolvePoint(mapping, point) {
  if (!point || typeof point !== 'object') throw new Error('缺少坐标')
  const hasScreen = Number.isFinite(point.x) && Number.isFinite(point.y)
  const hasImage = Number.isFinite(point.imgX) && Number.isFinite(point.imgY)
  if (hasScreen && hasImage) throw new Error('x/y 和 imgX/imgY 只能给一种')
  if (hasScreen) return { x: point.x, y: point.y, source: 'screen' }
  if (hasImage) {
    const p = imageToScreen(mapping, point.imgX, point.imgY)
    return { ...p, source: 'image' }
  }
  throw new Error('坐标不完整：要么 x/y（屏幕），要么 imgX/imgY（截图）')
}

export function clickAt(mapping, point, { button = 'left', count = 1 } = {}) {
  const p = resolvePoint(mapping, point)
  click(p.x, p.y, { button, count })
  return p
}

export function dragFromTo(mapping, from, to, { button = 'left', durationMs = 400, steps = 20 } = {}) {
  const a = resolvePoint(mapping, from)
  const b = resolvePoint(mapping, to)
  drag({ x: a.x, y: a.y }, { x: b.x, y: b.y }, { button, durationMs, steps })
  return { from: a, to: b }
}

export function scrollAt(mapping, point, { deltaY = 0, deltaX = 0 } = {}) {
  const p = resolvePoint(mapping, point)
  scroll(p.x, p.y, { deltaY, deltaX })
  return p
}

export function moveTo(mapping, point) {
  const p = resolvePoint(mapping, point)
  moveCursorHuman(p.x, p.y)
  return p
}

export function typeString(text, { perCharDelayMs = 0 } = {}) {
  typeText(text, { perCharDelayMs })
  return { length: text.length }
}

export function pressKeyName(name, { count = 1 } = {}) {
  pressKey(name, { count })
  return { key: name }
}

export function hotkeyCombo(keys) {
  hotkey(keys)
  return { keys }
}
