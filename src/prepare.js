/**
 * 目标准备：按可见文字找目标、必要时滚动露出、再平滑移动鼠标。
 * 不点击、不输入；执行动作的依赖由调用方注入，便于离线测试。
 */
import { normalizeTarget, matchControls, matchOcrLines } from './targets.js'

export function createPreparation(deps) {
  const {
    grabFrame,
    grabNativeFrame,
    saveFramePng,
    readForegroundControls,
    readScreenText,
    foregroundWindow,
    scrollAt,
    moveTo,
    framesChanged,
    sleep,
  } = deps

  async function locateTargetInFrame(frame, targetText) {
    if (!frame) return null
    try {
      const payload = await readForegroundControls({ maxElements: 300, maxDepth: 20 })
      if (payload?.ok) {
        const hit = matchControls(payload.controls, targetText)
        if (hit) return { ...hit, windowTitle: payload.window?.title ?? null }
      }
    } catch { /* UIA 失败时继续 OCR */ }

    let native = null
    try { native = grabNativeFrame() } catch { native = null }
    const ocrFrame = native ?? frame
    try {
      const saved = saveFramePng(ocrFrame, 'prepare-ocr')
      const ocr = await readScreenText(saved.path)
      if (ocr?.ok) {
        const hit = matchOcrLines(ocr.lines, targetText, ocrFrame.mapping)
        if (hit) return { ...hit, windowTitle: foregroundWindow()?.title ?? null }
      }
    } catch { /* OCR 失败只表示这次没找到，不能让准备动作崩掉 */ }
    return null
  }

  /**
   * 把目标滚进视野并（可选）把鼠标平滑移过去。不点击、不输入。
   * 返回的 startFrame/frame 交给调用方决定是否附图，以及更新坐标基准。
   */
  async function prepareTarget(targetInput, options = {}) {
    let target
    try {
      target = normalizeTarget(targetInput)
    } catch (error) {
      return { found: false, error: error?.message ?? String(error), scrolls: 0, moved: false }
    }
    const reveal = options.reveal !== false
    const direction = options.direction === 'up' ? 'up' : 'down'
    const rawMax = options.maxScrolls === undefined ? 4 : Number(options.maxScrolls)
    const maxScrolls = Number.isFinite(rawMax) ? Math.max(0, Math.min(10, Math.round(rawMax))) : 4
    const move = options.move !== false
    const rawHover = options.hoverMs === undefined ? 120 : Number(options.hoverMs)
    const hoverMs = Number.isFinite(rawHover) ? Math.max(0, Math.min(2000, Math.round(rawHover))) : 120
    const rawSettle = options.settleMs === undefined ? 500 : Number(options.settleMs)
    const settleMs = Number.isFinite(rawSettle) ? Math.max(200, Math.min(1500, Math.round(rawSettle))) : 500

    let frame = grabFrame()
    if (!frame) {
      return { target, found: false, error: '取不到当前画面', frame: null, startFrame: null, scrolls: 0, moved: false }
    }
    const startFrame = frame
    let hit = await locateTargetInFrame(frame, target.text)
    let scrolls = 0

    if (!hit && reveal && maxScrolls > 0) {
      const sign = direction === 'up' ? -1 : 1
      for (let i = 0; i < maxScrolls; i++) {
        const m = frame.mapping
        const point = { x: m.screenX + m.screenW / 2, y: m.screenY + m.screenH / 2 }
        try {
          scrollAt(m, point, { deltaY: sign * 5 * 120 })
        } catch (error) {
          return { target, found: false, error: `滚动失败: ${error?.message ?? error}`, frame, startFrame, scrolls, moved: false }
        }
        await sleep(settleMs)
        const after = grabFrame()
        if (!after) {
          return { target, found: false, error: '滚动后取不到画面', frame, startFrame, scrolls, moved: false }
        }
        const changed = framesChanged(frame, after)
        frame = after
        if (!changed) break
        scrolls++
        hit = await locateTargetInFrame(frame, target.text)
        if (hit) break
      }
    }

    if (!hit) {
      return {
        target, found: false, frame, startFrame, scrolls, moved: false,
        error: reveal ? `滚动查找 ${scrolls} 次后仍未找到目标「${target.text}」` : `当前画面没有找到目标「${target.text}」`,
      }
    }

    let moved = false
    let finalFrame = frame
    if (move) {
      try {
        moveTo(frame.mapping, { x: hit.x, y: hit.y })
        moved = true
      } catch (error) {
        return { target, found: true, hit, frame, startFrame, scrolls, moved: false, error: `移动鼠标失败: ${error?.message ?? error}` }
      }
      await sleep(hoverMs)
      const afterMove = grabFrame()
      if (afterMove) finalFrame = afterMove
    }
    return { target, found: true, hit, frame: finalFrame, startFrame, scrolls, moved, error: null }
  }

  return { locateTargetInFrame, prepareTarget }
}
