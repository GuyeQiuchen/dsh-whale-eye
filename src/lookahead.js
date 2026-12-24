// One-step asynchronous lookahead pipeline.
//
// The model predicts the next action while the current action executes. Only
// one prediction may be in flight. A prediction is executed only when the
// current action passes verification, its expectation is explicit, the
// prediction passes the safety policy and any staleness check. Anything else
// stops the chain and returns control to the normal model loop.

import { clampInt } from './config.js'

const PREDICTION_TIMEOUT = 'PREDICTION_TIMEOUT'

function verdict(value) {
  if (typeof value === 'boolean') return { ok: value }
  if (value && typeof value === 'object' && typeof value.ok === 'boolean') return value
  return { ok: Boolean(value) }
}

function emit(onEvent, event) {
  if (typeof onEvent !== 'function') return
  try { onEvent(event) } catch { /* observer failures must not break the loop */ }
}

function isAbort(signal) {
  return signal?.aborted === true
}

function launchPrediction({ predictNext, action, timeoutMs, signal, onEvent }) {
  const controller = new AbortController()
  const abortFromParent = () => controller.abort(signal.reason)
  if (signal) {
    if (signal.aborted) controller.abort(signal.reason)
    else signal.addEventListener('abort', abortFromParent, { once: true })
  }
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error(`lookahead prediction exceeded ${timeoutMs}ms`)
      error.code = PREDICTION_TIMEOUT
      controller.abort(error)
      reject(error)
    }, timeoutMs)
  })
  const predicted = Promise.resolve().then(() => predictNext(action, {
    signal: controller.signal,
    timeoutMs,
  }))
  // A prediction abandoned because the current action failed must not become
  // an unhandled rejection.
  predicted.catch(() => {})
  const promise = Promise.race([predicted, timeout]).finally(() => {
    clearTimeout(timer)
    signal?.removeEventListener?.('abort', abortFromParent)
  })
  // Same reason as above: callers might cancel without awaiting the race. The
  // race still carries the rejection to an awaiting caller.
  promise.catch(() => {})
  return {
    promise,
    cancel(reason) {
      if (!controller.signal.aborted) controller.abort(reason ?? new Error('lookahead cancelled'))
    },
  }
}

function normalizeNextAction(value) {
  if (value == null) return null
  const action = value.action ?? value.next ?? value
  if (!action || typeof action !== 'object') return null
  const expect = action.expect ?? value.expect
  return expect === undefined ? action : { ...action, expect }
}

/**
 * Run an action, while predicting the next one in the background.
 *
 * @param {object} options
 * @param {object} options.firstAction first action; it is trusted (it came from the model/user).
 * @param {(action: object, ctx: {signal: AbortSignal, timeoutMs: number}) => Promise<any>} options.predictNext
 * @param {(action: object, ctx: {signal?: AbortSignal, step: number}) => Promise<any>} options.execute
 * @param {(action: object, result: any) => boolean|{ok: boolean}} options.verify
 * @param {(action: object, ctx: object) => boolean|{ok: boolean}} options.assessSafety
 * @param {(action: object, ctx: object) => boolean|{ok: boolean}} [options.isStillValid]
 * @returns {Promise<{executed: object[], stoppedReason: string, lastResult: any}>}
 */
export async function runLookaheadPipeline(options) {
  const {
    firstAction,
    predictNext,
    execute,
    verify,
    assessSafety,
    isStillValid,
    maxSteps = 8,
    predictionTimeoutMs = 15000,
    requireExpectation = true,
    signal,
    onEvent,
  } = options ?? {}
  if (!firstAction || typeof execute !== 'function') {
    throw new Error('runLookaheadPipeline needs firstAction and execute')
  }
  // NaN 会让 executed.length >= maxSteps 永远为假、步数上限失效；这里统一回落默认值。
  const stepLimit = clampInt(maxSteps, 8, 1, 64)
  const timeoutMs = clampInt(predictionTimeoutMs, 15000, 1, 600000)
  const canChain = typeof predictNext === 'function'
    && typeof verify === 'function'
    && typeof assessSafety === 'function'
  const executed = []
  let current = firstAction
  let stoppedReason = 'complete'

  while (current) {
    if (isAbort(signal)) { stoppedReason = 'aborted'; break }
    if (executed.length >= stepLimit) { stoppedReason = 'max-steps'; break }
    const step = executed.length + 1
    const lastAllowed = executed.length + 1 >= stepLimit
    const wantsPrediction = canChain && !lastAllowed && (!requireExpectation || current.expect != null)
    let prediction = null
    if (wantsPrediction) {
      emit(onEvent, { type: 'prediction-start', step, current })
      prediction = launchPrediction({
        predictNext,
        action: current,
        timeoutMs,
        signal,
        onEvent,
      })
    }

    emit(onEvent, { type: 'action-start', step, action: current })
    let result
    try {
      result = await execute(current, { signal, step })
    } catch (error) {
      prediction?.cancel(error)
      executed.push({ action: current, result: { ok: false, error: String(error?.message ?? error) } })
      stoppedReason = 'execute-failed'
      break
    }
    executed.push({ action: current, result })
    emit(onEvent, { type: 'action-result', step, action: current, result })

    if (typeof verify === 'function') {
      let verified
      try { verified = verdict(await verify(current, result)) } catch (error) {
        verified = { ok: false, reason: String(error?.message ?? error) }
      }
      if (!verified.ok) {
        prediction?.cancel(new Error('current action failed verification'))
        stoppedReason = 'verification-failed'
        break
      }
    }

    if (!wantsPrediction) {
      stoppedReason = canChain
        ? (lastAllowed ? 'max-steps' : (requireExpectation ? 'missing-expectation' : 'no-prediction'))
        : 'no-prediction'
      break
    }

    let predicted
    try {
      predicted = await prediction.promise
    } catch (error) {
      stoppedReason = error?.code === PREDICTION_TIMEOUT ? 'prediction-timeout' : 'prediction-failed'
      break
    }
    emit(onEvent, { type: 'prediction-result', step, predicted })
    const next = normalizeNextAction(predicted)
    if (!next) { stoppedReason = 'no-next-action'; break }
    if (requireExpectation && next.expect == null) { stoppedReason = 'missing-next-expectation'; break }

    // Safety/staleness callbacks are part of the guardrail; if one throws,
    // stop the chain instead of rejecting the whole call and losing the
    // already-executed action result.
    let safety
    try {
      safety = verdict(await assessSafety(next, { previous: current, previousResult: result, step }))
    } catch (error) {
      safety = { ok: false, reason: String(error?.message ?? error) }
    }
    if (!safety.ok) { stoppedReason = 'unsafe'; break }

    if (typeof isStillValid === 'function') {
      let still
      try {
        still = verdict(await isStillValid(next, { previous: current, previousResult: result, step }))
      } catch (error) {
        still = { ok: false, reason: String(error?.message ?? error) }
      }
      if (!still.ok) { stoppedReason = 'stale'; break }
    }

    current = next
  }

  return { executed, stoppedReason, lastResult: executed.at(-1)?.result ?? null }
}

export { PREDICTION_TIMEOUT }
