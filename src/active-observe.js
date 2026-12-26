/**
 * 动作后的主动观察窗口：动作回执返回后，持续看屏；窗口内画面变化就回调注入。
 * 到 durationMs 停止，不把观察器和定时器留在后台。
 */
import { randomUUID } from 'node:crypto'
import { framesChanged } from './receipt.js'

const active = new Set()

/** 停掉本插件启动的全部主动观察器（插件卸载时调用）。 */
export function stopAllActiveObservers() {
  for (const stop of [...active]) {
    try { stop() } catch { /* 卸载时忽略 */ }
  }
  active.clear()
}

/**
 * 创建一个用户消息形式的注入上下文。图片是宿主附件引用，不是文件路径。
 * 来源使用自定义 kind：DSH 的 MessageSource 是开放集合，action-cards 等插件也这样做。
 */
export function createChangeMessage(text, image) {
  const content = [{ type: 'text', text }]
  if (image) content.push({ type: 'image', attachment: image })
  return {
    id: randomUUID(),
    role: 'user',
    content,
    source: { kind: 'dsh-whale-eye', form: 'notice', summary: '屏幕在动作后发生变化' },
  }
}

/**
 * 变化通知不等下一次工具动作：steer 把通知放进下一步输入并立刻唤醒驱动器。
 * 当前正在生成/执行的步骤不打断，但下一步不用等模型再发动作；旧宿主才退回 inject。
 */
export function deliverChangeMessage(agent, message) {
  if (typeof agent?.steer === 'function') {
    agent.steer(message)
    return 'steer'
  }
  if (typeof agent?.inject === 'function') {
    agent.inject(message)
    return 'inject'
  }
  return null
}

/**
 * 跟踪最近一条已送入收件箱的变化通知。同一观察窗口的新变化会替换旧通知；
 * 新观察启动时调用 withdraw()，撤回还没被模型取走的旧通知（已被取走的不可能再撤回）。
 */
export function createPendingChangeSender(agent) {
  let pendingId = null
  return {
    get pendingId() { return pendingId },
    send(message) {
      if (pendingId !== null) agent?.inbox?.remove?.(pendingId)
      pendingId = null
      const delivery = deliverChangeMessage(agent, message)
      if (delivery !== null) pendingId = message.id
      return delivery
    },
    withdraw() {
      if (pendingId === null) return false
      const removed = agent?.inbox?.remove?.(pendingId) === true
      pendingId = null
      return removed
    },
  }
}

/** 新一轮用户消息开始时的提醒消息；使用 snapshot source，不冒充用户本人输入。 */
export function createReminderMessage(text) {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text: `<system-reminder>\n${text}\n</system-reminder>` }],
    source: { kind: 'dsh-whale-eye', form: 'snapshot', sections: [{ name: 'whale-eye-playbook-reminder', text }] },
  }
}

/**
 * @param {object} options
 * @param {object} options.baseline 动作回执对应的画面
 * @param {number} options.durationMs 观察窗口，默认 10000
 * @param {number} [options.pollMs] 轮询间隔，默认 250
 * @param {() => object|null} options.capture 取当前画面
 * @param {(event: {previous: object, frame: object, elapsedMs: number, index: number, remainingMs: number}) => Promise<void>|void} options.onChange
 * @returns {{stop: () => void}}
 */
export function startActiveObserver({
  baseline,
  durationMs = 10000,
  pollMs = 250,
  capture,
  onChange,
  now = Date.now,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
}) {
  const windowMs = Math.max(0, Math.min(60000, Number(durationMs) || 0))
  if (!baseline || windowMs <= 0) return { stop() {} }
  const startedAt = now()
  const deadline = startedAt + windowMs
  let last = baseline
  let stopped = false
  let timer = null
  let stopTimer = null
  let changes = 0

  const stop = () => {
    if (stopped) return
    stopped = true
    if (timer) clearTimer(timer)
    if (stopTimer) clearTimer(stopTimer)
    timer = null
    stopTimer = null
    active.delete(stopWrapped)
  }
  const stopWrapped = () => stop()

  const tick = async () => {
    timer = null
    if (stopped) return
    const at = now()
    if (at >= deadline) {
      stop()
      return
    }
    let frame = null
    try { frame = capture?.() ?? null } catch { frame = null }
    if (frame && framesChanged(last, frame)) {
      const previous = last
      last = frame
      changes += 1
      try {
        await onChange?.({
          previous, frame, index: changes,
          elapsedMs: at - startedAt,
          remainingMs: Math.max(0, deadline - at),
        })
      } catch { /* 注入失败不终止观察 */ }
    }
    if (!stopped) timer = setTimer(tick, Math.max(50, Number(pollMs) || 250))
  }

  active.add(stopWrapped)
  timer = setTimer(tick, Math.max(50, Number(pollMs) || 250))
  stopTimer = setTimer(stop, windowMs)
  return { stop: stopWrapped }
}
