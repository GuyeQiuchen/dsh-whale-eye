// Background next-action prediction for the async lookahead pipeline.
//
// This asks the same model route for a single low-risk next action while the
// current action is being executed. The main agent loop is not involved.
// Predictions are validated against the expectation schema and the
// lookahead safety policy before they can be executed.

import { validateExpectation } from './expect.js'
import { assessPredictedAction } from './lookahead-safety.js'
import { clampInt } from './config.js'

const JSON_START = '{'

function textOfContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
    .trim()
}

function clip(value, max) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim()
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`
}

/** Pull a short text-only task history from the durable session surface. */
export async function collectRecentDialog(agent, { maxMessages = 6 } = {}) {
  const limit = clampInt(maxMessages, 6, 1, 20)
  const session = agent?.session
  const nodes = session?.surface?.nodes
  if (!Array.isArray(nodes) || nodes.length === 0 || typeof session?.readEvents !== 'function') return []
  const seqs = nodes.slice(-Math.max(30, limit * 4)).map(Number).filter(Number.isFinite)
  if (seqs.length === 0) return []
  const from = Math.min(...seqs)
  const end = Number.isFinite(Number(session.seq)) ? Number(session.seq) : undefined
  let events
  try {
    events = await session.readEvents(from, end)
  } catch {
    return []
  }
  const items = []
  for (const event of events) {
    if (event?.type === 'user/message') {
      const message = event.data?.message ?? event.data
      const source = message?.source?.kind
      // Task context comes from real user messages; reminders and scheduled
      // wakeups must not steer the action predictor.
      if (source !== undefined && source !== 'user') continue
      const content = textOfContent(message?.content)
      if (!content || content.startsWith('<system-reminder>')) continue
      items.push({ role: 'user', text: clip(content, 900) })
    } else if (event?.type === 'assistant/message') {
      const content = textOfContent(event.data?.message?.content)
      if (!content) continue
      items.push({ role: 'assistant', text: clip(content, 600) })
    }
  }
  return items.slice(-limit)
}

function predictionPrompt({ currentAction, currentExpect, mapping, dialog, imageInfo }) {
  const lines = []
  if (dialog?.length) {
    lines.push('Recent task dialog (oldest first):')
    for (const item of dialog) lines.push(`${item.role}: ${item.text}`)
    lines.push('')
  }
  lines.push('Current action (already being executed):')
  lines.push(JSON.stringify({ tool: currentAction.tool, args: currentAction.args, purpose: currentAction.purpose }, null, 2))
  if (currentExpect !== undefined) {
    lines.push('Expected state after the current action:')
    lines.push(JSON.stringify(currentExpect, null, 2))
  }
  lines.push('')
  lines.push('Screen metadata:')
  lines.push(JSON.stringify({
    screenW: mapping?.screenW ?? null,
    screenH: mapping?.screenH ?? null,
    imageW: imageInfo?.imageW ?? mapping?.imgW ?? null,
    imageH: imageInfo?.imageH ?? mapping?.imgH ?? null,
    scaleX: mapping?.scaleX ?? null,
    scaleY: mapping?.scaleY ?? null,
  }))
  lines.push('')
  lines.push('Predict the single next non-destructive action after this one. Only these tools are allowed:')
  lines.push('- screen_click: left button, count 1; purpose is required; use screen x/y coordinates; do not use target/prepare.')
  lines.push('- screen_scroll: x/y + deltaY/deltaX.')
  lines.push('- screen_move: x/y.')
  lines.push('- screen_key: only navigation keys (left/right/up/down/tab/home/end/pageup/pagedown).')
  lines.push('Do not predict typing, drag, hotkeys, control actions, sequences, save, delete, submit, send, payment, confirm, close, or any irreversible action.')
  lines.push('If the next action is not obvious, return next:null. Do not repeat the current action.')
  lines.push('Return strict JSON only, no markdown and no explanation:')
  lines.push('{"next": {"tool":"screen_click", "args":{"x":0,"y":0}, "purpose":"打开目标项", "expect":{"type":"resultOk"}}}')
  lines.push('or {"next": null}. The expect field is required and must be one of: resultOk, textVisible, textGone, windowTitle, regionChanged, regionUnchanged, fileExists, fileChanged, all, any, not.')
  return lines.join('\n')
}

/** Parse the small JSON contract; surrounding prose/markdown is tolerated. */
export function parseNextActionResponse(text) {
  const raw = String(text ?? '').trim()
  if (!raw) return { next: null, reason: 'empty prediction' }
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i)
  const candidate = fenced ? fenced[1].trim() : raw
  const start = candidate.indexOf(JSON_START)
  const end = candidate.lastIndexOf('}')
  if (start < 0 || end <= start) return { next: null, reason: 'no JSON object in prediction' }
  let parsed
  try { parsed = JSON.parse(candidate.slice(start, end + 1)) } catch { return { next: null, reason: 'prediction JSON did not parse' } }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { next: null, reason: 'prediction is not an object' }
  if (parsed.next === null || parsed.next === undefined) return { next: null }
  const rawAction = parsed.next
  if (typeof rawAction !== 'object' || Array.isArray(rawAction)) return { next: null, reason: 'next is not an object' }
  const tool = rawAction.tool ?? rawAction.name
  if (typeof tool !== 'string' || !tool.trim()) return { next: null, reason: 'next action has no tool' }
  let args = rawAction.args ?? rawAction.arguments ?? {}
  if (typeof args === 'string') {
    try { args = JSON.parse(args) } catch { args = null }
  }
  if (!args || typeof args !== 'object' || Array.isArray(args)) return { next: null, reason: 'next action args are not an object' }
  const purpose = rawAction.purpose ?? rawAction.label ?? rawAction.description ?? args.purpose
  const expect = rawAction.expect ?? rawAction.expectation ?? args.expect
  const cleanedArgs = { ...args }
  delete cleanedArgs.purpose
  delete cleanedArgs.expect
  return {
    next: {
      tool: tool.trim(),
      args: cleanedArgs,
      ...(typeof purpose === 'string' && purpose.trim() ? { purpose: purpose.trim() } : {}),
      expect,
      origin: 'predicted',
    },
  }
}

async function resolveRoute(ctx, exec) {
  const llm = typeof ctx?.get === 'function' ? ctx.get('llm') : ctx?.llm
  if (!llm || typeof llm.stream !== 'function') return null
  const current = exec?.agent?.model?.current?.()
  const header = exec?.agent?.session?.requestHeader?.()?.config
  const provider = current?.provider ?? header?.provider ?? exec?.agent?.options?.provider
  const model = current?.model ?? header?.model ?? exec?.agent?.options?.model
  if (!provider || !model) return null
  const reasoningEffort = current?.reasoningEffort ?? header?.reasoningEffort
  return { llm, provider, model, ...(reasoningEffort ? { reasoningEffort } : {}) }
}

/**
 * Ask the current model route for one next action. Returns null when the route
 * is unavailable, the image cannot be attached, the response is malformed,
 * or the prediction fails validation/safety.
 */
export async function predictNextAction({
  ctx,
  exec,
  currentAction,
  image,
  mapping,
  policy,
  signal,
  maxMessages = 6,
  maxTokens = 800,
  logger,
}) {
  if (!image || !currentAction) return null
  const route = await resolveRoute(ctx, exec)
  if (!route) return null
  let info
  try {
    info = await route.llm.resolveModelInfo(route.provider, route.model, signal)
  } catch {
    return null
  }
  if (!Array.isArray(info?.inputModalities) || !info.inputModalities.includes('image')) return null
  const efforts = Array.isArray(info?.reasoning?.efforts) ? info.reasoning.efforts : []
  const lowEffort = efforts.find((effort) => effort?.id === 'off')?.id
    ?? efforts[0]?.id
    ?? route.reasoningEffort
  const dialog = await collectRecentDialog(exec?.agent, { maxMessages })
  const prompt = predictionPrompt({
    currentAction,
    currentExpect: currentAction.expect,
    mapping,
    dialog,
    imageInfo: { imageW: image.width, imageH: image.height },
  })
  const system = [
    'You predict the next action for a desktop computer-use agent.',
    'You must return strict JSON. The only allowed output is {"next": action|null}.',
    'Predictions run without another model turn, so prefer safe, reversible navigation actions and give an explicit expect.',
  ].join(' ')
  let text = ''
  let finish = null
  let sawToolCall = false
  try {
    for await (const chunk of route.llm.stream({
      provider: route.provider,
      model: route.model,
      ...(lowEffort ? { reasoningEffort: lowEffort } : {}),
      system,
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: prompt },
          { type: 'image', attachment: image },
        ],
      }],
      maxTokens,
      purpose: 'dsh-whale-eye-lookahead',
      ...(signal ? { signal } : {}),
    })) {
      if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text
      else if (chunk?.type === 'tool-call-delta') sawToolCall = true
      else if (chunk?.type === 'finish') finish = chunk.reason
    }
  } catch (error) {
    logger?.warn?.(`[dsh-whale-eye] next-action prediction failed: ${error?.message ?? error}`)
    throw error
  }
  if (sawToolCall) return null
  // 宿主协议里 finish.reason 是 { kind: 'stop' }；也兼容旧适配器直接给字符串 'stop'。
  const finishKind = typeof finish === 'string' ? finish : finish?.kind
  if (finish && finishKind !== 'stop') {
    logger?.debug?.(`[dsh-whale-eye] prediction finished with ${String(finishKind)}; ignoring`)
    return null
  }
  const parsed = parseNextActionResponse(text)
  if (!parsed.next) return null
  const action = parsed.next
  const safety = assessPredictedAction(action, policy)
  if (!safety.ok) {
    logger?.debug?.(`[dsh-whale-eye] rejected predicted action: ${safety.reason}`)
    return null
  }
  const checked = validateExpectation(action.expect)
  if (!checked.ok) {
    logger?.debug?.(`[dsh-whale-eye] rejected predicted expectation: ${checked.reason}`)
    return null
  }
  return action
}
