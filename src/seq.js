/**
 * 动作序列：一次调用按顺序执行多步，步间可等，任一步失败即停并报出第几步。
 * 不在每步之间截图（这正是「动作连续」要解决的）。
 */
import { clickAt, dragFromTo, scrollAt, moveTo, typeString, pressKeyName, hotkeyCombo } from './input.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * @param {object} mapping 截图/屏幕映射
 * @param {Array<object>} steps 每步 { action, ... }
 *    click   { x,y } 或 { imgX,imgY }，可选 button/count
 *    drag    { from:{...}, to:{...}, durationMs?, steps? }
 *    scroll  { x,y 或 imgX,imgY, deltaY, deltaX }
 *    move    { x,y 或 imgX,imgY }
 *    type    { text, perCharDelayMs? }
 *    press   { key, count? }
 *    hotkey  { keys: [...] }
 *    wait    { ms }
 * @returns {{ ok:true, done:number } | { ok:false, failedAt:number, error:string, done:number }}
 */
export async function runSequence(mapping, steps, { stepDelayMs = 30 } = {}) {
  if (!Array.isArray(steps) || steps.length === 0) throw new Error('steps 不能为空')
  const done = []
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i]
    try {
      if (!step || typeof step !== 'object') throw new Error('步骤必须是对象')
      const action = step.action
      let detail
      switch (action) {
        case 'click':
          detail = clickAt(mapping, step, { button: step.button, count: step.count })
          break
        case 'drag':
          detail = dragFromTo(mapping, step.from, step.to, {
            button: step.button,
            durationMs: step.durationMs,
            steps: step.steps,
          })
          break
        case 'scroll':
          detail = scrollAt(mapping, step, { deltaY: step.deltaY, deltaX: step.deltaX })
          break
        case 'move':
          detail = moveTo(mapping, step)
          break
        case 'type':
          if (typeof step.text !== 'string' || step.text.length === 0) throw new Error('type 需要 text')
          detail = typeString(step.text, { perCharDelayMs: step.perCharDelayMs })
          break
        case 'press':
          if (typeof step.key !== 'string') throw new Error('press 需要 key')
          detail = pressKeyName(step.key, { count: step.count })
          break
        case 'hotkey':
          if (!Array.isArray(step.keys) || step.keys.length === 0) throw new Error('hotkey 需要 keys 数组')
          detail = hotkeyCombo(step.keys)
          break
        case 'wait':
          await sleep(Math.max(0, Number(step.ms) || 0))
          detail = { ms: step.ms }
          break
        default:
          throw new Error(`未知动作: ${action}`)
      }
      done.push({ index: i, action, detail })
      if (stepDelayMs > 0 && i < steps.length - 1) await sleep(stepDelayMs)
    } catch (error) {
      return { ok: false, failedAt: i, error: error?.message || String(error), done }
    }
  }
  return { ok: true, done: done.length, steps: done }
}
