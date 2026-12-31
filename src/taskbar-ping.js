/**
 * 鲸眼内置模块：任务栏闪动（taskbar-ping）。
 *
 * 一轮回答结束（先 running 后 idle）或模型执行 ask_user_question 向主人提问时，
 * 让 DeepSeek Harness 的任务栏按钮闪一下，像聊天软件的新消息提示；
 * 窗口已经在前台时不闪。
 *
 * 独立 entry（dsh-whale-eye/taskbar-ping），在插件详情页「包含的组件」里可单独开关；
 * 与鲸眼的屏幕操作逻辑完全解耦，不影响 whale 工具与配置。
 *
 * Host 插件跑在 Node 进程里而不是 Electron 主进程，拿不到 BrowserWindow.flashFrame，
 * 所以通过同目录的 taskbar-ping-flash.ps1 调 Windows FlashWindowEx。
 */
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

export const name = 'taskbar-ping'
export const inject = []

export const DEFAULTS = Object.freeze({
  enabled: true,
  count: 1,
  minIntervalMs: 1500,
  processName: 'DeepSeek Harness',
})

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'taskbar-ping-flash.ps1')

function flash(settings) {
  try {
    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-File', SCRIPT,
        '-Count', String(settings.count), '-ProcessName', String(settings.processName)],
      { stdio: 'ignore', windowsHide: true },
    )
    child.on('error', () => {})
  } catch {
    // Flashing is a courtesy; a failure here must never disturb the turn.
  }
}

/** 这次即将执行的工具调用是否在向主人提问（只认真正传给回答 UI 的问题）。 */
export function isUserQuestionCall(exec) {
  return exec?.name === 'ask_user_question'
    && exec.agent != null
    && exec.signal?.aborted !== true
    && Array.isArray(exec.arguments?.questions)
    && exec.arguments.questions.length > 0
}

/** 回答完成和提问共用的节流器；返回是否真的发出了这一次闪烁。 */
export function createPinger(settings, { now = Date.now, launch = flash } = {}) {
  let last = -Infinity
  return function ping() {
    const at = now()
    if (at - last < settings.minIntervalMs) return false
    last = at
    launch(settings)
    return true
  }
}

export function apply(ctx, config = {}, options = {}) {
  const source = config && typeof config === 'object' ? config : {}
  const settings = { ...DEFAULTS, ...source }
  settings.minIntervalMs = Number.isFinite(Number(settings.minIntervalMs)) && Number(settings.minIntervalMs) >= 0
    ? Number(settings.minIntervalMs)
    : DEFAULTS.minIntervalMs
  if (!settings.enabled) return

  const ping = createPinger(settings, options)
  const disposers = []

  // 一轮跑完才闪：先见到 running，随后的 idle 才算「回答完了」，
  // 免得插件刚加载、会话本来就 idle 时白闪一下。
  let sawRunning = false
  const offStatus = ctx.on('agent/status', (payload) => {
    const status = payload?.status
    if (status === 'running') {
      sawRunning = true
      return
    }
    if (status !== 'idle' || !sawRunning) return
    sawRunning = false
    ping()
  })
  if (typeof offStatus === 'function') disposers.push(offStatus)

  // ask_user_question 阻塞等待回答时 agent 仍是 running，不会等到 idle；
  // 在工具获准即将执行时闪一次，此时问题会交给回答 UI。只观察，不改变调用结果。
  const offTool = ctx.on('tools/execute', (exec, next) => {
    try {
      if (isUserQuestionCall(exec)) ping()
    } catch {
      // 提醒失败不能挡住提问本身。
    }
    return next()
  })
  if (typeof offTool === 'function') disposers.push(offTool)

  return () => {
    for (const dispose of disposers.reverse()) {
      try { dispose() } catch { /* 卸载时忽略单个清理错误 */ }
    }
  }
}
