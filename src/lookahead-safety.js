// Safety policy for predicted (speculatively executed) desktop actions.
//
// The main model supplied the current action and is trusted to run it. A
// predicted next action is different: it runs without another model turn, so
// it must be low-risk, described, and verifiable. Default-deny for anything
// that can submit, delete, pay, close, overwrite, or run arbitrary input.

export const DEFAULT_PREDICTION_POLICY = Object.freeze({
  allowClicks: true,
  allowTyping: false,
  allowDrag: false,
  allowHotkeys: false,
  allowSequences: false,
  allowControlActions: false,
  maxKeyCount: 3,
})

const SAFE_KEYS = new Set([
  'left', 'right', 'up', 'down',
  'tab', 'home', 'end',
  'pageup', 'pagedown', 'pgup', 'pgdn',
])

// Purpose text is not a security boundary, but it makes the model declare the
// intent and catches the common destructive cases before an action runs.
const DANGER_PATTERN = /删除|删掉|清空|清理|移除|卸载|格式化|重置|恢复默认|退出|注销|关闭|结束|覆盖|另存为|保存|提交|发送|发布|上传|支付|付款|转账|购买|下单|确认|接受|拒绝|安装|运行|执行|启动|删除文件|清空目录|delete|remove|erase|clear|format|reset|uninstall|exit|quit|close|overwrite|save|submit|send|publish|upload|pay|purchase|buy|checkout|transfer|confirm|accept|reject|install|run|execute|launch/i

function normalizeAction(action) {
  if (!action || typeof action !== 'object' || Array.isArray(action)) return null
  const tool = action.tool ?? action.name ?? action.toolName ?? action.action
  if (typeof tool !== 'string' || !tool.trim()) return null
  let args = action.args ?? action.arguments ?? {}
  if (typeof args === 'string') {
    try { args = JSON.parse(args) } catch { args = {} }
  }
  if (!args || typeof args !== 'object' || Array.isArray(args)) args = {}
  const purposeSource = action.purpose ?? action.label ?? action.description ?? args.purpose
  const purpose = typeof purposeSource === 'string' ? purposeSource.trim() : ''
  return {
    tool: tool.trim(),
    args,
    purpose,
    expect: action.expect ?? action.expectation ?? args.expect,
  }
}

function rejected(tool, risk, reason) {
  return { ok: false, risk, tool, reason }
}

function accepted(tool, reason = '') {
  return { ok: true, risk: 'low', tool, reason }
}

function dangerousPurpose(purpose) {
  return DANGER_PATTERN.test(purpose)
}

function hasSafePurpose(value) {
  return typeof value === 'string' && value.trim().length >= 2
}

/**
 * Assess one predicted action. The first action is not passed through this
 * policy; only a prediction that would run without another model turn is.
 */
const MAX_PREDICTED_SCROLL_DELTA = 2400

function finitePointArgs(args) {
  const hasScreen = typeof args.x === 'number' && Number.isFinite(args.x)
    && typeof args.y === 'number' && Number.isFinite(args.y)
  const hasImage = typeof args.imgX === 'number' && Number.isFinite(args.imgX)
    && typeof args.imgY === 'number' && Number.isFinite(args.imgY)
  return hasScreen || hasImage
}

export function assessPredictedAction(action, policy = {}) {
  const normalized = normalizeAction(action)
  if (!normalized) return rejected(null, 'high', '动作缺少 tool')
  const settings = { ...DEFAULT_PREDICTION_POLICY, ...policy }
  const { tool, args, purpose } = normalized

  if (tool === 'screen_scroll') {
    if (!finitePointArgs(args)) return rejected(tool, 'high', '预测滚动缺少有效坐标')
    const deltaY = args.deltaY === undefined ? 0 : args.deltaY
    const deltaX = args.deltaX === undefined ? 0 : args.deltaX
    if (typeof deltaY !== 'number' || typeof deltaX !== 'number'
      || !Number.isFinite(deltaY) || !Number.isFinite(deltaX)
      || Math.abs(deltaY) > MAX_PREDICTED_SCROLL_DELTA || Math.abs(deltaX) > MAX_PREDICTED_SCROLL_DELTA) {
      return rejected(tool, 'high', '预测滚动幅度超出安全上限')
    }
    return accepted(tool, '只滚动或移动指针，不提交内容')
  }

  if (tool === 'screen_move') {
    if (!finitePointArgs(args)) return rejected(tool, 'high', '预测移动缺少有效坐标')
    return accepted(tool, '只滚动或移动指针，不提交内容')
  }

  if (tool === 'screen_key') {
    const key = String(args.key ?? '').trim().toLowerCase()
    if (!SAFE_KEYS.has(key)) return rejected(tool, 'high', `预测的按键不是安全导航键: ${key || '（空）'}`)
    const count = Number(args.count ?? 1)
    if (!Number.isFinite(count) || !Number.isInteger(count) || count < 1 || count > settings.maxKeyCount) {
      return rejected(tool, 'high', `按键次数不在安全范围: ${String(args.count)}`)
    }
    return accepted(tool, `只按安全导航键 ${key}`)
  }

  if (tool === 'screen_click') {
    if (!settings.allowClicks) return rejected(tool, 'high', '策略不允许预测点击')
    if (args.target !== undefined || args.prepare !== undefined) {
      return rejected(tool, 'high', '预测点击只接受坐标，不接受 target/prepare；请用当前已知坐标')
    }
    if (String(args.button ?? 'left').toLowerCase() !== 'left') return rejected(tool, 'high', '只允许预测左键单击')
    const count = Number(args.count ?? 1)
    if (!Number.isFinite(count) || count !== 1) return rejected(tool, 'high', '只允许预测单击，不允许双击/连点')
    if (String(args.window ?? '').trim()) return rejected(tool, 'high', '预测点击不允许切换窗口')
    if (!hasSafePurpose(purpose)) return rejected(tool, 'high', '预测点击必须写清 purpose，不能盲点坐标')
    if (dangerousPurpose(purpose)) return rejected(tool, 'high', `predict purpose 含高风险动作: ${purpose}`)
    return accepted(tool, `单击意图已说明: ${purpose}`)
  }

  if (tool === 'screen_type') {
    if (!settings.allowTyping) return rejected(tool, 'high', '策略默认不允许预测输入文本')
    const text = String(args.text ?? '')
    if (!text) return rejected(tool, 'high', '预测输入没有 text')
    if (/[\r\n]/.test(text)) return rejected(tool, 'high', '预测输入包含换行，可能触发提交')
    if (!hasSafePurpose(purpose)) return rejected(tool, 'high', '预测输入必须写清 purpose')
    if (dangerousPurpose(purpose)) return rejected(tool, 'high', `predict purpose 含高风险动作: ${purpose}`)
    return accepted(tool, '输入内容不包含换行且意图已说明')
  }

  if (tool === 'screen_drag') {
    if (!settings.allowDrag) return rejected(tool, 'high', '策略默认不允许预测拖拽')
    if (!hasSafePurpose(purpose)) return rejected(tool, 'high', '预测拖拽必须写清 purpose')
    if (dangerousPurpose(purpose)) return rejected(tool, 'high', `predict purpose 含高风险动作: ${purpose}`)
    return accepted(tool, '拖拽意图已说明')
  }

  if (tool === 'screen_hotkey') {
    if (!settings.allowHotkeys) return rejected(tool, 'high', '策略默认不允许预测组合键')
    if (!hasSafePurpose(purpose)) return rejected(tool, 'high', '预测组合键必须写清 purpose')
    if (dangerousPurpose(purpose)) return rejected(tool, 'high', `predict purpose 含高风险动作: ${purpose}`)
    return accepted(tool, '组合键意图已说明')
  }

  if (tool === 'screen_sequence') {
    if (!settings.allowSequences) return rejected(tool, 'high', '策略默认不允许预测批量动作')
    return rejected(tool, 'high', '即使策略允许批量动作，也不在无模型确认时自动展开多步序列')
  }

  if (tool === 'screen_act') {
    if (!settings.allowControlActions) return rejected(tool, 'high', '策略默认不允许预测控件动作')
    return rejected(tool, 'high', '控件动作可能直接触发/改值，不自动预测执行')
  }

  return rejected(tool, 'high', `不在预测动作白名单内: ${tool}`)
}

export function isPredictedActionAllowed(action, policy) {
  return assessPredictedAction(action, policy).ok
}
