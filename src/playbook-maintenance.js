/**
 * playbook 收尾维护：本轮执行过实际桌面操作、自然停下且尚未维护时，
 * 在 turn-stopping 用一次 steer 追加一个独立步骤。提醒不进入任何动作回执。
 * 只跟踪本进程里的活跃 agent，不落盘，也不依赖模型记得写 note。
 */
import { createReminderMessage } from './active-observe.js'

const MUTATING_INTENTS = new Set(['click', 'type', 'key', 'drag'])

// advanced 里的内部动作名。纯移鼠标、滚动、截图、读取或修改插件模式不算实际桌面操作。
const MUTATING_PRIMITIVES = new Set([
  'screen_click', 'screen_act', 'screen_drag', 'screen_type', 'screen_key', 'screen_hotkey', 'screen_sequence',
])

/** 这次 whale 调用是否执行了会改变应用状态的实际操作；只读观察、滚动和准备动作不算。 */
export function isMutatingWhaleCall(action, args) {
  if (MUTATING_INTENTS.has(action)) return true
  if (action === 'app') return ['open', 'focus', 'close'].includes(args?.op)
  if (action === 'scroll' || action === 'observe' || action === 'stream' || action === 'playbook' || action === 'help') return false
  if (action === 'advanced') {
    if (MUTATING_PRIMITIVES.has(args?.name)) return true
    return args?.name === 'whale_app' && ['open', 'focus', 'close'].includes(args?.args?.op ?? args?.op)
  }
  return false
}

/** 独立收尾提醒的正文。给模型明确的可跳过条件，避免为交差硬写一条 playbook。 */
export function maintenanceReminderText() {
  return [
    '[dsh-whale-eye 收尾提醒] 本轮已经用鲸眼执行过实际桌面操作。这是独立的一次性维护提醒，不是主人在催你，也不是新的操作任务。',
    '现在只做一次判断：如果本轮完成了可复用的流程，用 whale({action:"playbook", args:{op:"save", ...}}) 保存或更新；如果按已有 playbook 完成或失败，用 op:"note" 记录一次 success / failure。',
    '如果任务还没完成、在等主人、失败且没有可复用经验，或者没有值得记录的新内容，不要为了这条提醒强行写文件，也不要重复操作，直接结束即可。维护完或决定无需维护后正常收尾，不必向主人解释这条提醒。',
  ].join('\n')
}

/**
 * @param {{enabled?: boolean, logger?: {warn?: Function}}} options
 */
export function createPlaybookMaintenanceTracker({ enabled = true, logger } = {}) {
  /** @type {WeakMap<object, {dirty: boolean, remindedTurn: number|null}>} */
  const states = new WeakMap()

  function stateFor(agent) {
    if (!agent || (typeof agent !== 'object' && typeof agent !== 'function')) return null
    let state = states.get(agent)
    if (!state) {
      state = { dirty: false, remindedTurn: null }
      states.set(agent, state)
    }
    return state
  }

  /** whale 顶层命令执行后的回调；只记实际桌面操作，不区分模型是否称它成功。 */
  function observeWhaleCall({ action, args, exec } = {}) {
    if (!enabled || !isMutatingWhaleCall(action, args)) return false
    const state = stateFor(exec?.agent)
    if (!state) return false
    state.dirty = true
    return true
  }

  /** playbook 已成功保存、记录或删除时清除待维护标记。 */
  function markPlaybookMaintained(exec) {
    if (!enabled) return false
    const state = stateFor(exec?.agent)
    if (!state) return false
    state.dirty = false
    return true
  }

  /**
   * agent/turn-stopping 的串行监听器。只提醒一次；steer 让同一用户回合继续一步，
   * 模型决定维护或直接收尾。没有 steer 或已被取消时不追发，避免留下待注入提醒。
   */
  async function onTurnStopping({ agent, turn, signal } = {}) {
    if (!enabled) return false
    const state = states.get(agent)
    if (!state?.dirty) return false
    state.dirty = false
    if (state.remindedTurn === turn || signal?.aborted) return false
    // 先记账再调用：即使宿主抛错或模型忽略提醒，同一轮也不能反复唤醒。
    state.remindedTurn = turn
    if (typeof agent?.steer !== 'function') {
      try { logger?.warn?.('[dsh-whale-eye] agent 不支持 steer，无法发送 playbook 收尾提醒') } catch { /* 日志失败不影响收尾 */ }
      return false
    }
    try {
      await agent.steer(createReminderMessage(maintenanceReminderText()))
      return true
    } catch (error) {
      try { logger?.warn?.(`[dsh-whale-eye] playbook 收尾提醒发送失败: ${error?.message ?? error}`) } catch { /* 日志失败不影响收尾 */ }
      return false
    }
  }

  return { observeWhaleCall, markPlaybookMaintained, onTurnStopping }
}
