// 工具集：截图 + 动作 + 序列 + 连续截图。
import { defineTool } from './runtime.js'
import { grabScreen, grabScreenNative, grabFrameRgb, saveFramePng, pickCaptureSize, getCaptureBackendInfo } from './capture.js'
import { describeMapping } from './mapping.js'
import { imageToScreen } from './mapping.js'
import { clickAt, moveTo, dragFromTo, scrollAt, typeString, pressKeyName, hotkeyCombo } from './input.js'
import { windowHandleByTitle, focusWindow, screenMetrics, foregroundWindow, listWindows, isForeground, processImageByPid, PostMessageW } from './win32.js'
import {
  APP_OPEN_WAIT_MS,
  APP_CLOSE_WAIT_MS,
  enrichAppWindows,
  selectAppWindows,
  describeAppWindow,
  formatAppWindows,
  formatAmbiguousSelection,
  launchRegisteredApp,
  terminateProcessByPid,
  processAlive,
} from './app-control.js'
import { performance } from 'node:perf_hooks'
import {
  DesktopWorker,
  DESKTOP_LAUNCH_WAIT_MS,
  isDesktopWindow,
  formatDesktopIcons,
  findDesktopIcon,
  findLaunchCandidate,
  controlsWithinDeadline,
} from './desktop.js'
import { runSequence } from './seq.js'
import { startStream, stopStream, streamStatus, latestFrames, latestFramesRaw } from './stream.js'
import { composeGrid } from './grid.js'
import { cropRgb, fitRgb } from './png.js'
import { buildTileGrid, selectTiles, formatTileIndex, makeCropMapping, changedTilesBetween } from './tiles.js'
import { startActiveObserver, createChangeMessage, createPendingChangeSender } from './active-observe.js'
import { createPlaybookStore, renderPlaybookHint } from './playbooks.js'
import { pickProcessFrames } from './process-frames.js'
import { getMode, setMode, listModes } from './mode.js'
import { readForegroundControls, runControlActions } from './uia.js'
import { readScreenText } from './ocr.js'
import {
  normalizeOcrOptions,
  validateOcrRegion,
  ocrRegionToScreenRect,
  screenRectToOcrRect,
  cropOcrMapping,
  pickOcrCropScale,
  buildOcrElements,
  formatOcrSection,
} from './look.js'
import { framesChanged, receiptOutput, saveImageFromPng } from './receipt.js'
import { runLookaheadPipeline } from './lookahead.js'
import { checkExpectation, expectationNeeds, validateExpectation, regionChangeInfo } from './expect.js'
import { assessPredictedAction } from './lookahead-safety.js'
import { predictNextAction } from './predictor.js'
import { createPreparation } from './prepare.js'
import { createWhaleEngine } from './engine.js'
import { normalizeConfig } from './config.js'
import {
  CONTROL_ACTIONS,
  MAX_CONTROL_STEPS,
  buildControlRefs,
  formatForegroundControls,
  formatControlActResult,
  normalizeActionOptions,
  validateControlSteps,
} from './controls.js'

const text = { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] }

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * 动作回执策略（纯函数，便于回归测试）：
 * - 默认附动作结束后的结果图；显式 observe:false 才跳过；
 * - activeObserveMs>0 时，动作后继续观察；变化后立刻唤醒模型并注入变化瓦片。
 */
export function actionReceiptPlan(args, config = {}) {
  const image = args?.observe !== false
  const activeObserveMs = Math.max(0, Math.min(60000, Number(config?.activeObserveMs ?? 0) || 0))
  const activeObserve = args?.observe !== false && activeObserveMs > 0
  return { image, activeObserve, captureBefore: image || activeObserve }
}

function compactActionArgs(args) {
  try {
    const text = JSON.stringify(args ?? {})
    return text.length > 240 ? `${text.slice(0, 239)}…` : text
  } catch { return '{}' }
}

/**
 * 把异步预测链的执行结果拼成回执尾注（纯函数，便于回归测试）。
 * 区分“当前动作 expect 未通过”“当前动作本身未成功”“预测步骤失败”三种情况，
 * 避免第二步验收失败时误报成当前动作失败。
 */
export function appendLookaheadNotes(initialText, records, stoppedReason, { hasExpect = false } = {}) {
  let text = initialText
  const chain = records.slice(1)
  if (chain.length > 0) {
    const list = chain.map((item) => `${item.action.tool}${compactActionArgs(item.action.args)}`).join('；')
    text += `\n[异步预测] 已继续执行 ${chain.length} 步：${list}`
  }
  const first = records[0]?.result
  const last = records.at(-1)?.result
  if (stoppedReason === 'verification-failed') {
    if (records.length > 1) {
      text += '\n[异步预测] 预测步骤的 expect 未通过，已停止。'
    } else if (first?.ok === false && first?.toolResult !== undefined) {
      text += '\n[异步预测] 当前动作未成功，未继续执行下一步。'
    } else {
      text += '\n[异步预测] 当前动作的 expect 未通过，未继续执行下一步。'
    }
  } else if (stoppedReason === 'execute-failed') {
    const reason = typeof last?.error === 'string' && last.error ? `（${last.error}）` : ''
    text += `\n[异步预测] 下一步执行失败${reason}，已停止。`
  }
  if (hasExpect && records.length > 0) {
    const firstOk = first?.ok === true
    const firstVerificationFailed = records.length === 1 && stoppedReason === 'verification-failed'
    if (firstOk && !firstVerificationFailed) text += '\n[验收] expect 通过'
  }
  return text
}

function tryGrabFrameRgb() {
  try {
    return grabFrameRgb({ native: false })
  } catch {
    return null
  }
}

function tryGrabNativeFrameRgb() {
  try {
    return grabFrameRgb({ native: true, nativeScale: 1 })
  } catch {
    return null
  }
}

function pointParams(description) {
  return {
    x: { type: 'number', description: '屏幕物理像素 x' },
    y: { type: 'number', description: '屏幕物理像素 y' },
    imgX: { type: 'number', description: '截图像素 x（按最近一张截图的坐标）' },
    imgY: { type: 'number', description: '截图像素 y（按最近一张截图的坐标）' },
  }
}

function targetParam(description) {
  return {
    type: 'object',
    additionalProperties: false,
    description,
    properties: {
      text: { type: 'string', required: true, description: '可见文字或 UI Automation 控件名的一部分；按包含匹配，优先精确匹配' },
    },
  }
}

export function createTools(ctx, config, hooks = {}) {
  config = normalizeConfig(config)
  /** 最近一次截图/动作用的映射；给截图坐标换算用。不落盘，只取映射。 */
  let last = null
  const playbookStore = hooks.playbookStore ?? createPlaybookStore(config.playbookDir || undefined)
  const notifyPlaybooksChanged = () => {
    try { hooks.onPlaybookChange?.() } catch (error) {
      ctx.logger?.warn?.(`[dsh-whale-eye] playbook skill 刷新失败: ${error?.message ?? error}`)
    }
  }
  const notifyPlaybookMaintained = (exec) => {
    try { hooks.onPlaybookMaintained?.(exec) } catch (error) {
      ctx.logger?.warn?.(`[dsh-whale-eye] playbook 收尾状态更新失败: ${error?.message ?? error}`)
    }
  }
  const playbookHint = () => {
    if (config.playbookReminder === false) return ''
    try { return renderPlaybookHint(playbookStore.list()) } catch { return '' }
  }

  const { prepareTarget } = createPreparation({
    grabFrame: tryGrabFrameRgb,
    grabNativeFrame: tryGrabNativeFrameRgb,
    saveFramePng,
    readForegroundControls,
    readScreenText,
    foregroundWindow,
    scrollAt,
    moveTo,
    framesChanged,
    sleep,
  })

  /** 每个会话最近一次 screen_controls 的控件编号，给 screen_click(ref) 用。不落盘，也不跨会话。 */
  const controlRefsBySession = new WeakMap()
  let fallbackControlRefs = null

  function sessionObject(exec) {
    const session = exec?.agent?.session
    return session && (typeof session === 'object' || typeof session === 'function') ? session : null
  }

  function rememberControlRefs(exec, refs, windowTitle) {
    const entry = { refs, windowTitle: windowTitle ?? null, at: Date.now() }
    const session = sessionObject(exec)
    if (session) controlRefsBySession.set(session, entry)
    else fallbackControlRefs = entry
  }

  function resolveControlRef(exec, id) {
    const session = sessionObject(exec)
    const entry = session ? controlRefsBySession.get(session) : fallbackControlRefs
    if (!entry) return { error: '还没有可用的控件表，请先调用 observe({controls:true})' }
    const key = String(id ?? '').trim().toUpperCase()
    const ref = entry.refs.get(key)
    if (!ref) return { error: `找不到控件编号 ${key || '（空）'}；请用最近一次 observe({controls:true}) 的 U 编号` }
    return { ref, entry }
  }

  const ensureMapping = () => {
    if (!last) {
      const f = grabFrameRgb()
      last = { mapping: f.mapping, screenW: f.screenW, screenH: f.screenH }
      return last
    }
    // 分辨率/缩放变了，旧映射作废，重抓一次
    const m = screenMetrics()
    if (m.primary.width !== last.screenW || m.primary.height !== last.screenH) {
      last = null
      return ensureMapping()
    }
    return last
  }

  function targetLabel(hit) {
    if (!hit) return ''
    const source = hit.source === 'ocr' ? 'OCR' : `控件 ${hit.type || 'Control'}`
    return `「${hit.text}」（${source}）`
  }

  /** 准备动作结束后更新 last；请求附图时总是附这一帧，即使画面没变。 */
  async function attachPreparationReceipt(exec, prep, name, { attach = true } = {}) {
    const finalFrame = prep?.frame
    const changed = Boolean(finalFrame && prep?.startFrame && framesChanged(prep.startFrame, finalFrame))
    if (finalFrame) last = { mapping: finalFrame.mapping, screenW: finalFrame.screenW, screenH: finalFrame.screenH }
    if (!finalFrame || !attach) return null
    const saved = saveFramePng(finalFrame, name)
    const image = await attachPng(exec, saved.path, name)
    return { saved, image, changed }
  }

  async function attachPng(exec, filePath, name) {
    if (!filePath) return null
    try {
      return await saveImageFromPng(ctx, exec, filePath, name)
    } catch (error) {
      ctx.logger?.warn?.(`[dsh-whale-eye] 回执图片保存失败: ${error?.message ?? error}`)
      return null
    }
  }

  /** 从原生帧裁一块或几块瓦片，存成图；返回映射和尺寸，不改 last。 */
  function makeTileShot(frame, selection, maxDim = 1400, name = 'tile') {
    const crop = screenRectToOcrRect({
      x: selection.x, y: selection.y, width: selection.width, height: selection.height,
    }, frame.mapping)
    const cropped = cropRgb(frame, crop)
    const fitted = fitRgb(cropped, maxDim)
    const saved = saveFramePng(fitted.image, name)
    const mapping = makeCropMapping(frame.mapping, crop, fitted.image.width, fitted.image.height)
    return { crop, cropped, fitted, saved, mapping }
  }

  const activeObservers = new Map()

  function stopActiveObservation(agent) {
    if (!agent) return
    const observation = activeObservers.get(agent)
    if (!observation) return
    activeObservers.delete(agent)
    observation.observer.stop()
    // 新观察开始后，上一轮还在收件箱里、尚未送入模型的变化通知直接撤回。
    observation.changes.withdraw()
  }

  /**
   * 动作回执返回后，继续看屏 10 秒。窗口内发现变化就用 steer 唤醒模型并送入下一步，
   * 不等模型再发下一次动作；不更新 last（那张瓦片不是模型已经确认过的截图基准），避免旧 imgX 被误解释。
   */
  function startActiveObservation(exec, baseline, actionName, windowStartedAt = Date.now()) {
    const agent = exec?.agent
    const totalMs = Math.max(0, Math.min(60000, Number(config.activeObserveMs ?? 0) || 0))
    const elapsedMs = Math.max(0, Date.now() - (Number(windowStartedAt) || Date.now()))
    const durationMs = Math.min(totalMs, totalMs - elapsedMs)
    if (!agent || (typeof agent.steer !== 'function' && typeof agent.inject !== 'function') || !baseline || durationMs <= 0) return
    stopActiveObservation(agent)
    const changes = createPendingChangeSender(agent)
    const observation = { observer: null, changes }
    const isCurrentObservation = () => activeObservers.get(agent) === observation

    const observer = startActiveObserver({
      baseline,
      durationMs,
      pollMs: Math.max(100, Number(config.activeObservePollMs ?? 250) || 250),
      capture: () => tryGrabFrameRgb(),
      onChange: async ({ previous, frame, elapsedMs }) => {
        if (exec.signal?.aborted || !isCurrentObservation()) return
        const grid = buildTileGrid(frame.screenW, frame.screenH)
        const change = changedTilesBetween(previous, frame, grid)
        if (!change) return

        let shot
        let label
        if (change.full) {
          const saved = saveFramePng(frame, 'screen-change')
          shot = { saved, fitted: { image: frame, scale: 1 }, mapping: frame.mapping }
          label = `大范围变化（全屏 ${frame.width}x${frame.height}）`
        } else {
          const native = grabFrameRgb({ native: true, nativeScale: 1 })
          const nativeGrid = buildTileGrid(native.screenW, native.screenH)
          const selection = selectTiles(nativeGrid, change.ids)
          shot = makeTileShot(native, selection, 1400, 'screen-change-tile')
          label = `变化瓦片 ${selection.ids.join(', ')}（屏幕 x=${selection.x}, y=${selection.y}, width=${selection.width}, height=${selection.height}）`
        }

        const image = await attachPng(exec, shot.saved.path, 'screen-change')
        // 截图期间如果已经开始了新一轮观察，这张旧图不再进入模型输入。
        // 这里只看是否被新观察替换；自然到时的观察窗仍允许已抓到的变化完成投递。
        if (exec.signal?.aborted || !isCurrentObservation()) return
        const text = [
          `[dsh-whale-eye 主动变化注入] 动作 ${actionName} 后约 ${(elapsedMs / 1000).toFixed(1)}s 检测到屏幕变化。`,
          `${label}${shot.fitted?.scale > 1 ? `，图 ${shot.fitted.image.width}x${shot.fitted.image.height}（原生裁剪放大 ${shot.fitted.scale.toFixed(2)}x）` : ''}。`,
          shot.saved?.path ? `文件: ${shot.saved.path}` : '',
          '这是变化局部，不是新的全屏截图基准；继续操作请用 x/y 屏幕坐标，或先 observe（可带 tileIds）再用 imgX/imgY。',
          playbookHint(),
        ].filter(Boolean).join('\n')
        const message = createChangeMessage(text, image)

        // 同一观察窗口里，如果上一条注入还没被模型领走，就替换成最新画面，避免堆一串旧图。
        try {
          const delivery = changes.send(message)
          if (delivery === null) throw new Error('当前 agent 不支持 steer/inject')
          if (delivery === 'inject') ctx.logger?.warn?.('[dsh-whale-eye] 当前宿主没有 agent.steer，变化通知只能等下一步，未能主动唤醒')
        } catch (error) {
          ctx.logger?.warn?.(`[dsh-whale-eye] 主动变化注入失败: ${error?.message ?? error}`)
        }
      },
    })
    observation.observer = observer
    activeObservers.set(agent, observation)
  }

  /** 文本回执模式：用动作前画面作为变化观察基线，让动作后的第一次画面变化就能被瓦片注入捕获。 */
  function startActionObservation(exec, baseline, actionName, windowStartedAt = Date.now()) {
    if (!exec?.agent || (typeof exec.agent.steer !== 'function' && typeof exec.agent.inject !== 'function')) return
    const base = baseline ?? tryGrabFrameRgb()
    if (base) startActiveObservation(exec, base, actionName, windowStartedAt)
  }

  /** 动作后的回执：默认取动作结束后的结果图；显式 observe:false 才跳过。 */
  async function finishAction(exec, args, beforeFrame, actionName, startedAt, actionText = '已执行') {
    const plan = actionReceiptPlan(args, config)
    if (plan.image) {
      const receipt = await observeAction(exec, beforeFrame, actionName, startedAt)
      return receiptResult(actionText, receipt)
    }
    if (plan.activeObserve) startActionObservation(exec, beforeFrame, actionName, startedAt)
    return { text: actionText }
  }

  /**
   * 动作后的图片回执：备选模式给单帧，连续模式给帧网格；取不到帧时只回文本。
   * active observe 基线在图片模式下用当前画面。
   */
  async function observeAction(exec, beforeFrame, actionName, windowStartedAt = Date.now()) {
    if (getMode().observe === 'grid') {
      const ob = await observeContinuous(actionName)
      if (!ob) return {}
      if (ob.lastFrame) startActiveObservation(exec, ob.lastFrame, actionName, windowStartedAt)
      const image = await attachPng(exec, ob.path, actionName)
      return image
        ? { image }
        : { path: `${ob.path}（${ob.frames} 帧网格，${ob.changed}/${ob.frames} 帧有变化，阈值 ${(ob.threshold * 100).toFixed(0)}%）` }
    }

    await sleep(Math.max(0, Number(config.observeDelayMs ?? 250)))
    let after = tryGrabFrameRgb()
    if (after && beforeFrame && !framesChanged(beforeFrame, after)) {
      // 有些窗口重绘/加载比初始等待慢；没看到变化再确认一次，仍然用这一帧作为结果图。
      await sleep(250)
      const retry = tryGrabFrameRgb()
      if (retry) after = retry
    }
    if (!after) return {}
    startActiveObservation(exec, after, actionName, windowStartedAt)
    const savedPng = saveFramePng(after, `after-${actionName}`)
    // 这张图已经成为模型刚看到的最新整屏图，后续的 imgX/imgY 以它为准。
    last = { mapping: after.mapping, screenW: after.screenW, screenH: after.screenH }
    const image = await attachPng(exec, savedPng.path, `after-${actionName}`)
    return image ? { image } : { path: `${savedPng.path}（${after.width}x${after.height}）` }
  }

  function receiptResult(actionText, receipt) {
    let text = actionText
    if (receipt?.image) return { text, image: receipt.image }
    if (receipt?.path) text += `\n动作后最终画面: ${receipt.path}`
    return { text }
  }

  const shotTool = defineTool({
    name: 'screen_shot',
    description: '截主屏一帧，并把截图直接作为图片附在结果里（当前模型路由不支持图片输入时，只回文件路径）。默认等比缩到最多 1280x720（省 token）；'
      + '是否四等分拼接由当前模式决定：fallback/default（当前默认）走四等分拼接（native=true），continuous 直接缩放当前帧；也可显式 native:true/false。native 模式按 nativeScale 压缩（默认 1.5 → 1280×720，也可 2 → 960×540、3 → 640×360），'
      + '图上坐标乘 scale 就是屏幕坐标。读坐标按原图的绝对像素读；如果图片预览被压过，先按 原图宽/预览宽 换算回原图再乘 scale。'
      + '用坐标操作前必须看一眼这张图；放大看细节时先把放大图位置除回放大倍数。'
      + '传 ocr:true 时必须同时给 ocrRegion（当前截图的 imgX/imgY/width/height，只识别这一块）；插件自动换算到原生分辨率、裁剪并按需放大，返回这块区域的 OCR 文字（编号、中心点、矩形，屏幕坐标）。文字是图片的加强，不读取控件；控件读取用 screen_controls。'
      + '结果默认带瓦片索引；720p 全图看不清局部时，用 screen_tile({ids:[...]}) 取原生分辨率放大块。'
      + '目标不在当前视野里时，可以用 screen_prepare 或 screen_click({target, prepare:{reveal:true}}) 让插件滚动露出目标并平滑移动鼠标；点击仍由模型决定。'
      + '图片已经随结果返回，不用再调用 read_image；只有结果里只有路径时才需要读。'
      + '本会话建议 reasoningEffort 开 low/medium：动作类任务开 high 会让每步先想很久，反而拖慢操作。',
    parameters: {
      force: { type: 'boolean', description: '画面没变也强制重新截图（默认复用未变的上一张）' },
      native: { type: 'boolean', description: '是否四等分拼成完整屏幕再压缩（不传按当前模式：continuous 关，fallback/default 开）' },
      nativeScale: { type: 'number', description: 'native 模式的压缩比：1.5=1280×720（默认）、2=960×540、3=640×360、1=1920×1080' },
      tiles: { type: 'boolean', description: '是否附带瓦片索引，默认 true；索引只说明怎么取，不额外附图' },
      ocr: { type: 'boolean', description: '只对 ocrRegion 那块截图做 OCR 文字加强，默认 false；不读取控件' },
      ocrRegion: {
        type: 'object',
        additionalProperties: false,
        description: 'ocr:true 时必填：要识别的截图区域。只收截图坐标（imgX/imgY/width/height），原生像素换算、裁剪和放大由插件处理',
        properties: {
          imgX: { type: 'number', required: true, description: '截图像素 x' },
          imgY: { type: 'number', required: true, description: '截图像素 y' },
          width: { type: 'number', required: true, description: '截图区域宽度' },
          height: { type: 'number', required: true, description: '截图区域高度' },
        },
      },
      maxOcrLines: { type: 'number', description: '区域 OCR 最多返回多少行文字，默认 40，范围 1–100' },
    },
    output: receiptOutput,
    timeoutMs: 90000,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const native = args.native ?? getMode().native
      const shot = native
        ? grabScreenNative({ name: 'native', scale: args.nativeScale })
        : grabScreen({ name: 'shot', forceImage: Boolean(args.force) })
      last = shot
      const d = describeMapping(shot.mapping)
      const info = getCaptureBackendInfo()
      const backendNote = info.backend === 'gdi' && info.dxgiError ? `后端已回退 gdi（dxgi：${info.dxgiError}）` : ''
      let ocrText = ''
      if (args.ocr === true) {
        try {
          const options = normalizeOcrOptions(args)
          if (!options.ocrRegion) {
            throw new Error('ocr:true 需要同时提供 ocrRegion（用截图像素 imgX/imgY/width/height）')
          }
          validateOcrRegion(options.ocrRegion, shot.mapping)

          // OCR 用原生分辨率；裁剪和放大都在插件里做，返回给模型的仍是 shot 这张图。
          let ocrShot = null
          try {
            ocrShot = grabScreenNative({ name: 'shot-ocr', scale: 1, forceImage: true })
          } catch {
            ocrShot = null
          }
          const ocrImage = ocrShot ?? shot
          const screenRegion = ocrRegionToScreenRect(options.ocrRegion, shot.mapping)
          const crop = screenRectToOcrRect(screenRegion, ocrImage.mapping)
          const scale = pickOcrCropScale(crop)
          const ocr = await readScreenText(ocrImage.path, { crop, scale })
          const elements = buildOcrElements({
            ocrLines: ocr.ok ? ocr.lines : [],
            mapping: cropOcrMapping(ocrImage.mapping, crop, scale),
            maxOcrLines: options.maxOcrLines,
            ocrTotal: ocr.total,
          })
          ocrText = `\n${formatOcrSection({ ocr, elements, region: options.ocrRegion, scale })}`
        } catch (error) {
          ocrText = `\nOCR: 未执行：${error?.message || error}`
        }
      }
      const tileIndex = args.tiles === false ? '' : `\n${formatTileIndex(buildTileGrid(shot.screenW, shot.screenH))}`
      const textOut = [
        `截图: ${shot.path}`,
        `图像: ${shot.imageW}x${shot.imageH}  屏幕: ${shot.screenW}x${shot.screenH}`,
        `缩放: scaleX=${shot.mapping.scaleX} scaleY=${shot.mapping.scaleY}`,
        `映射: ${d.formula.imageToScreen}`,
        shot.unchanged ? '（画面与上一张相同，复用文件）' : '',
        backendNote,
      ].filter(Boolean).join('\n') + ocrText + tileIndex + (playbookHint() ? `\n${playbookHint()}` : '')
      const image = await attachPng(exec, shot.path, 'screen-shot')
      return image ? { text: textOut, image } : { text: textOut }
    },
  })

  const tileTool = defineTool({
    name: 'screen_tile',
    description: '按 screen_shot 结果里的瓦片索引，取原生分辨率的放大局部。'
      + 'ids 给一块或相邻几块，例如 ["r2c2"] 或 ["r2c2","r2c3"]；插件从完整原生截图裁剪并放大，'
      + '返回一张图、它在屏幕上的矩形和新的坐标映射。一次最多 6 块，建议只取当前需要看清的 1–4 块，不要整屏全取。'
      + '返回后，后续 screen_click 的 imgX/imgY 以这张瓦片图为准；也可以用 x/y 屏幕坐标。'
      + '当前模型路由不支持图片输入时只回文件路径。',
    parameters: {
      ids: {
        type: 'array',
        required: true,
        description: '瓦片 ID 数组，如 ["r2c2"]；可合并相邻块',
        items: { type: 'string' },
      },
      maxDim: { type: 'number', description: '放大后长边上限，默认 1400，范围 512–2048' },
    },
    output: receiptOutput,
    timeoutMs: 90000,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      let grid
      let selection
      try {
        const metrics = screenMetrics()
        grid = buildTileGrid(metrics.primary.width, metrics.primary.height)
        selection = selectTiles(grid, args.ids)
      } catch (error) {
        return { text: `瓦片参数不对: ${error?.message || error}` }
      }

      let frame
      try {
        // 瓦片必须从原生分辨率取，不能从 720p 缩略图放大。
        frame = grabFrameRgb({ native: true, nativeScale: 1 })
      } catch (error) {
        return { text: `取原生截图失败: ${error?.message || error}` }
      }
      if (frame.screenW !== grid.screenW || frame.screenH !== grid.screenH) {
        return { text: `屏幕尺寸在截图时发生变化（${grid.screenW}x${grid.screenH} -> ${frame.screenW}x${frame.screenH}），请重新 screen_shot` }
      }

      try {
        const crop = screenRectToOcrRect({
          x: selection.x, y: selection.y, width: selection.width, height: selection.height,
        }, frame.mapping)
        const cropped = cropRgb(frame, crop)
        const maxDim = Math.max(512, Math.min(2048, Math.round(Number(args.maxDim) || 1400)))
        const fitted = fitRgb(cropped, maxDim)
        const saved = saveFramePng(fitted.image, 'tile')
        const mapping = makeCropMapping(frame.mapping, crop, fitted.image.width, fitted.image.height)
        last = { mapping, screenW: frame.screenW, screenH: frame.screenH }
        const d = describeMapping(mapping)
        const textOut = [
          `瓦片: ${selection.ids.join(', ')}（网格 ${grid.cols}x${grid.rows}，重叠 ${Math.round(grid.overlap * 100)}%）`,
          `屏幕区域: x=${selection.x}, y=${selection.y}, width=${selection.width}, height=${selection.height}`,
          `图像: ${fitted.image.width}x${fitted.image.height}（从原生 ${cropped.width}x${cropped.height} 放大 ${fitted.scale.toFixed(2)}x）`,
          `映射: ${d.formula.imageToScreen}`,
          '后续 click 的 imgX/imgY 以这张瓦片图为准；需要更大范围/更清楚时再取相邻块。',
          playbookHint(),
        ].join('\n')
        const image = await attachPng(exec, saved.path, 'screen-tile')
        return image ? { text: textOut, image } : { text: textOut }
      } catch (error) {
        return { text: `取瓦片失败: ${error?.message || error}` }
      }
    },
  })

  const controlsTool = defineTool({
    name: 'screen_controls',
    description: '读取当前前台窗口的 UI Automation 控件快照（只读，不改焦点），是操作的补充。截图看不清按钮文字、分不清相邻控件、或不确定焦点在哪个输入框时，用它补充语义；截图仍是主路径，不替代 screen_shot。'
      + '返回窗口标题、控件名和类型、屏幕物理像素矩形，以及是否可用/聚焦；每行带 U 编号，可以拿给 screen_click 的 ref 直接点击控件中心。每次都是新快照，不保留旧控件 ID；前台窗口切走就会读到另一个窗口。'
      + '自绘界面、游戏或未暴露无障碍的窗口可能读不到，这时继续用截图。'
      + '只读枚举桌面图标时传 desktopIcons:true：返回系统里的准确显示名称、屏幕物理像素矩形和图标本体中心（D1、D2…只在该次结果内有效），不依赖 OCR 或截图猜名称，不改焦点；此时忽略前台控件参数。',
    parameters: {
      maxElements: { type: 'number', description: '最多返回多少条控件，默认 300，范围 1–300' },
      maxDepth: { type: 'number', description: 'UI Automation 树最大深度，默认 20，范围 0–20（0 只看直接子控件）' },
      desktopIcons: { type: 'boolean', description: '只读枚举桌面图标：名称、图标本体矩形和中心点；不截屏、不切焦点，也不读前台控件' },
    },
    output: text,
    timeoutMs: 15000,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      if (args.desktopIcons === true) return (await listDesktopIconsResult()).text
      const payload = await readForegroundControls(args)
      rememberControlRefs(exec, payload.ok ? buildControlRefs(payload.controls) : new Map(), payload.ok ? payload.window?.title : null)
      return formatForegroundControls(payload)
    },
  })

  const actTool = defineTool({
    name: 'screen_act',
    description: '按控件执行一批 UI Automation 动作（不改动前先读控件用 screen_controls；截图仍是主路径）。'
      + '一次传一组步骤，按顺序执行，中间不打断；成功后默认附一张「过程图」，把起始、各步变化和结束/停住的画面拼成网格并作为图片附在结果里（当前模型路由不支持图片输入时只回路径）；不需要图时传 observe:false。'
      + '失败时停在失败那一步，默认附现场图或过程图，并返回失败控件路径、当前聚焦控件和当前画面路径；传 observe:false 可关闭图片。需要继续时用 screen_controls 重新定位后再执行剩余步骤。'
      + `支持 ${CONTROL_ACTIONS.join(' / ')}；最多 ${MAX_CONTROL_STEPS} 步。setValue 写 value（只能写支持 ValuePattern 的输入框）；wait 用 ms。`
      + 'target 可组合 name（精确匹配，匹配前先看 screen_controls 的输出）、type（如 Button）、automationId、path（只保证在最近一次快照内有效），多个匹配时用 nth（从 0 开始）。'
      + '批次只使用一次初始快照，前台窗口变化、目标找不到或失败时才重读；初始快照默认最多 300 条、深度 20，可用 maxElements / maxDepth 调整（网页内容通常要深一些）。不保存控件 ID，也不保存进度。自绘界面、游戏或没暴露无障碍的窗口可能无法定位，这时退回 screen_shot/screen_click。',
    parameters: {
      steps: {
        type: 'array',
        required: true,
        description: '步骤数组；每步 { action, target?, value?, ms? }。target: { name?, type?, automationId?, path?, nth? }',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            action: { type: 'string', enum: CONTROL_ACTIONS, required: true, description: 'invoke / setValue / toggle / select / expand / collapse / focus / wait' },
            target: {
              type: 'object',
              additionalProperties: false,
              properties: {
                name: { type: 'string', description: '控件名（精确匹配，不区分大小写）' },
                type: { type: 'string', description: '控件类型，如 Button、Edit、CheckBox' },
                automationId: { type: 'string', description: 'AutomationId（screen_controls 里显示为 id=…）' },
                path: { type: 'string', description: '快照路径，如 /1/3；快照重读后可能变化' },
                nth: { type: 'number', description: '多个匹配时选第几个，从 0 开始' },
              },
            },
            value: { type: 'string', description: 'setValue 要写入的文本' },
            ms: { type: 'number', description: 'wait 等待毫秒，默认 300' },
          },
        },
      },
      stepDelayMs: { type: 'number', description: '动作之间等待毫秒，默认 120，范围 0–2000' },
      maxElements: { type: 'number', description: '读取控件树时最多保留多少条，默认 300，范围 1–300' },
      maxDepth: { type: 'number', description: '读取控件树的最大深度，默认 20，范围 0–20；网页内容通常要深一些' },
      observe: { type: 'boolean', description: '是否附过程图/现场图，默认 true；传 false 才不附图' },
    },
    output: receiptOutput,
    timeoutMs: 120000,
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      let steps
      try {
        steps = validateControlSteps(args.steps)
      } catch (error) {
        return { text: `控件操作参数不对：${error.message}` }
      }
      const options = normalizeActionOptions(args)
      const startedAt = Date.now()
      const plan = actionReceiptPlan(args, config)
      const beforeFrame = plan.captureBefore ? tryGrabFrameRgb() : null
      const wantProcess = plan.image

      // 默认回执要过程图；observe:false 时才不额外起流、不拼图。
      const wasRunning = streamStatus().running
      let ownStream = null
      let startFrame = null
      if (wantProcess) {
        if (!wasRunning) {
          try {
            ownStream = startStream({ fps: 8, bufferSize: 36, native: false, idleMs: 120000 })
          } catch {
            ownStream = null
          }
        }
        try {
          const frame = grabFrameRgb({ native: false })
          if (frame && Number.isFinite(frame.width)) startFrame = { ...frame, at: Date.now() }
        } catch {
          // 起始帧只是兜底；取不到就只用流里的帧
        }
      }

      let result = null
      let frames = []
      let failureShotPath = null
      try {
        result = await runControlActions(steps, {
          ...options,
          maxElements: args.maxElements,
          maxDepth: args.maxDepth,
        })
        if (!result.ok) {
          try {
            const shot = grabScreen({ name: 'control-act-fail', forceImage: true })
            failureShotPath = shot.path
            result.screenshot = shot.path
          } catch (error) {
            result.screenshot = `（截图失败：${error?.message || error}；用 observe 看当前画面）`
          }
        }
        if (wantProcess) {
          // 给流留一点时间收下最后一个状态
          await new Promise((resolve) => setTimeout(resolve, 250))
          const all = latestFramesRaw({ n: 36 })
          frames = Array.isArray(all.frames) ? all.frames : []
          if (startFrame) frames = [startFrame, ...frames]
        }
      } finally {
        if (ownStream && !ownStream.already) stopStream()
      }

      if (!result) return { text: '控件操作没有返回结果' }

      let process = ''
      let processPath = null
      if (wantProcess) {
        const picked = pickProcessFrames(frames, {
          actionStartedAt: startedAt,
          stepTimings: result.stepTimings,
          failedStep: result.failedStep,
          failedAt: result.failedAt,
          endedAt: Date.now(),
        })
        if (picked.length) {
          const grid = composeGrid(picked, { cols: 3 })
          const saved = saveFramePng(grid, 'screen-act')
          processPath = saved.path
          process = `\n过程图: ${saved.path}（格序：${picked.map((frame) => frame.label).join(' → ')}）`
        }
      }

      let image = null
      if (wantProcess) {
        try {
          // 一批只附一张：优先过程图（它连失败停住的那一格也有），没过程图才附失败截图。
          image = processPath
            ? await attachPng(exec, processPath, 'screen-act')
            : !result.ok && failureShotPath
              ? await attachPng(exec, failureShotPath, 'control-act-fail')
              : null
        } catch (error) {
          ctx.logger?.warn?.(`[dsh-whale-eye] 过程图保存失败: ${error?.message ?? error}`)
        }
      }
      const textOut = `${formatControlActResult(result)}${process}`
      const baseline = plan.image && frames.length ? frames[frames.length - 1] : beforeFrame
      if (plan.activeObserve) startActionObservation(exec, baseline, 'control-act', startedAt)
      return image ? { text: textOut, image } : { text: textOut }
    },
  })

  /** 连续模式：动作后取一段帧拼网格，看到「过程」而不只是一张结果快照。 */
  async function observeContinuous(actionName = 'click-observe') {
    const wasRunning = streamStatus().running
    const clickedAt = Date.now()
    const started = wasRunning ? null : startStream({ fps: 5, bufferSize: 30, native: false })
    try {
      await new Promise((r) => setTimeout(r, wasRunning ? config.observeDelayMs ?? 250 : 1200))
      const all = latestFramesRaw({ n: 30 })
      // 只要动作之后的帧（别人已经在跑的缓冲里可能有动作前的画面）
      const after = all.frames.filter((f) => f.at >= clickedAt)
      const r = { ...all, frames: after.length ? after.slice(-9) : all.frames.slice(-1) }
      if (!r.frames.length) return null
      const grid = composeGrid(r.frames, { cols: 3 })
      const saved = saveFramePng(grid, actionName)
      return {
        path: saved.path,
        width: grid.width,
        height: grid.height,
        frames: r.frames.length,
        changed: r.frames.filter((f) => f.changed).length,
        threshold: r.threshold,
        lastFrame: r.frames[r.frames.length - 1],
      }
    } finally {
      // 只停自己起的流；别人已经在跑的流不碰
      if (started && !started.already) stopStream()
    }
  }

  async function listDesktopIconsResult() {
    let worker = null
    try {
      worker = await DesktopWorker.start()
      const icons = await worker.listIcons()
      return { ok: true, icons, text: formatDesktopIcons(icons) }
    } catch (error) {
      return { ok: false, error: error?.message || String(error), text: `桌面图标枚举失败：${error?.message || error}。未提供猜测坐标，也未点击` }
    } finally {
      worker?.dispose()
    }
  }

  /** 桌面焦点即将变化：作废旧控件编号、旧截图映射，并撤回上一轮尚未投递的瓦片。 */
  function invalidateUiState(exec) {
    stopActiveObservation(exec?.agent)
    rememberControlRefs(exec, new Map(), null)
    last = null
  }

  function appWindows() {
    return enrichAppWindows(listWindows(), processImageByPid)
  }

  async function finishAppAction(exec, args, beforeFrame, actionName, startedAt, actionText) {
    return await finishAction(exec, args, beforeFrame, actionName, startedAt, actionText)
  }

  async function openAppResult(args, exec) {
    const name = String(args.name ?? '').trim()
    if (!name) return { appReceipt: true, text: '未启动：open 需要非空的 name（Windows 登记的应用名、可执行文件名或路径）' }
    if (args.pid !== undefined) return { appReceipt: true, text: '未启动：pid 只用于 focus/close，open 请给 name' }
    if (args.force === true) return { appReceipt: true, text: '未启动：force 只用于 close，open 不使用 force' }
    const startedAt = Date.now()
    const plan = actionReceiptPlan(args, config)
    const beforeFrame = plan.captureBefore ? tryGrabFrameRgb() : null
    const before = { foregroundHandle: foregroundWindow()?.handle, windows: listWindows() }
    invalidateUiState(exec)

    const launched = await launchRegisteredApp(name)
    if (!launched?.ok) {
      const detail = launched?.uncertain
        ? `启动结果未知：${launched.error}`
        : `未启动：${launched?.error || '启动助手没有返回原因'}`
      const text = `${detail}\n旧截图基准、控件编号和待投递瓦片已作废`
      if (launched?.uncertain) return await finishAppAction(exec, args, beforeFrame, 'app-open', startedAt, text)
      return { appReceipt: true, text }
    }
    const description = launched.kind === 'registered'
      ? `Windows 开始菜单登记「${launched.target}」`
      : `系统入口 ${launched.target}`
    const deadline = performance.now() + APP_OPEN_WAIT_MS
    let candidate = null
    while (performance.now() < deadline) {
      candidate = findLaunchCandidate(before, foregroundWindow(), listWindows())
      if (candidate) break
      await sleep(10)
    }
    if (!candidate) {
      const text = `已请求启动「${name}」（${description}），但 ${APP_OPEN_WAIT_MS}ms 内未确认到新窗口或前台切换。启动请求已发出，不等于窗口已就绪；不会后台等待或稍后补发，需要时重新 observe({controls:true})。回执图是取图时的当前屏幕。`
      return await finishAppAction(exec, args, beforeFrame, 'app-open', startedAt, text)
    }
    if (!isForeground(candidate.hwndRaw)) focusWindow(candidate.hwndRaw)
    const enriched = enrichAppWindows([listWindows().find((win) => String(win.handle) === String(candidate.handle)) || candidate], processImageByPid)[0]
    const focused = isForeground(candidate.hwndRaw)
    const kindLabel = candidate.kind === 'new-window' ? '新窗口' : candidate.kind === 'activated' ? '原本已有、被激活的窗口' : '前台窗口'
    const foreground = foregroundWindow()
    const text = `已请求启动「${name}」（${description}），${APP_OPEN_WAIT_MS}ms 内确认到${kindLabel}：${describeAppWindow(enriched)}${focused ? '，现在在前台' : `，但未能切到前台（当前是「${foreground?.title || foreground?.class || '未知'}」）`}。窗口已经出现不代表内部控件或界面已就绪；不会后台补发。`
    return await finishAppAction(exec, args, beforeFrame, 'app-open', startedAt, text)
  }

  async function focusAppResult(args, exec) {
    if (args.force === true) return { appReceipt: true, text: '未切换：force 只用于 close' }
    const selection = selectAppWindows(appWindows(), { name: args.name, pid: args.pid })
    if (!selection.ok) {
      return { appReceipt: true, text: selection.windows ? formatAmbiguousSelection(selection, '切换') : `未切换：${selection.error}` }
    }
    const target = selection.windows[0]
    const startedAt = Date.now()
    const plan = actionReceiptPlan(args, config)
    const beforeFrame = plan.captureBefore ? tryGrabFrameRgb() : null
    invalidateUiState(exec)
    focusWindow(target.hwndRaw)
    const current = foregroundWindow()
    const verified = isForeground(target.hwndRaw)
    const text = verified
      ? `已切到前台：${describeAppWindow(target)}`
      : `未能确认切到前台：目标是 ${describeAppWindow(target)}，当前前台是「${current?.title || current?.class || '未知'}」（PID ${current?.pid ?? '?'}）。可能被 Windows 前台锁定或权限边界拦截；未重复尝试。`
    return await finishAppAction(exec, args, beforeFrame, 'app-focus', startedAt, text)
  }

  async function closeAppResult(args, exec) {
    if (args.pid !== undefined && Number(args.pid) === process.pid) return { appReceipt: true, text: '未关闭：目标是当前 DSH 宿主进程，拒绝结束自己' }
    const windows = appWindows()
    const selection = selectAppWindows(windows, { name: args.name, pid: args.pid })
    const force = args.force === true
    let targets = selection.windows || []
    let pid = Number(args.pid) || 0
    if (!selection.ok) {
      if (force && !selection.windows && selection.candidates?.length) {
        const matched = selection.candidates
        const pids = new Set(matched.map((win) => Number(win.pid)))
        if (pids.size === 1) {
          targets = matched
          pid = [...pids][0]
        } else return { appReceipt: true, text: formatAmbiguousSelection(selection, '结束进程') }
      } else {
        return { appReceipt: true, text: selection.windows ? formatAmbiguousSelection(selection, force ? '结束进程' : '关闭') : `未关闭：${selection.error}` }
      }
    }
    if (force && !pid) pid = Number(targets[0]?.pid) || 0
    if (force && (!Number.isInteger(pid) || pid <= 0)) return { appReceipt: true, text: '未结束：无法确定目标 PID' }
    if (!targets.length) return { appReceipt: true, text: '未关闭：没有可用的目标窗口' }
    if (targets.some((win) => Number(win.pid) === process.pid)) return { appReceipt: true, text: '未关闭：目标是当前 DSH 宿主进程，拒绝结束自己' }
    const startedAt = Date.now()
    const plan = actionReceiptPlan(args, config)
    const beforeFrame = plan.captureBefore ? tryGrabFrameRgb() : null
    invalidateUiState(exec)

    if (force) {
      if (pid === process.pid) return { appReceipt: true, text: '未关闭：目标是当前 DSH 宿主进程，拒绝结束自己' }
      const result = await terminateProcessByPid(pid, { alive: processAlive, sleep })
      const target = targets[0]
      const text = result.ok
        ? `已强制结束进程 PID ${pid}（${target.process || '进程名未知'}），关闭了它的 ${targets.length} 个匹配窗口。force 不会等待保存确认；其他进程不受影响。`
        : `未能确认强制结束 PID ${pid}：${result.error || '进程仍存在'}。未重试。`
      return await finishAppAction(exec, args, beforeFrame, 'app-kill', startedAt, text)
    }

    const target = targets[0]
    const handle = String(target.handle)
    const sent = PostMessageW(target.hwndRaw, 0x0010, 0, 0)
    if (!sent) {
      const text = `未能向窗口发送正常关闭请求：${describeAppWindow(target)}。窗口未确认关闭。`
      return await finishAppAction(exec, args, beforeFrame, 'app-close', startedAt, text)
    }
    const deadline = performance.now() + APP_CLOSE_WAIT_MS
    let exists = true
    while (performance.now() < deadline) {
      exists = listWindows().some((win) => String(win.handle) === handle)
      if (!exists) break
      await sleep(25)
    }
    const text = exists
      ? `已向窗口发送正常关闭请求，但 ${APP_CLOSE_WAIT_MS}ms 内窗口仍在：${describeAppWindow(target)}。它可能正在等待保存确认或未响应，未强制结束；请根据回执图处理。`
      : `已关闭窗口：${describeAppWindow(target)}（发送正常关闭请求后 ${APP_CLOSE_WAIT_MS}ms 内确认窗口消失）。这不保证进程已退出，它可能还有别的窗口或留在托盘。`
    return await finishAppAction(exec, args, beforeFrame, 'app-close', startedAt, text)
  }

  async function screenAppResult(args, exec) {
    try {
      if (args.op === 'list') {
        if (args.force === true) return { text: '未列出：force 只用于 close' }
        return { text: formatAppWindows(appWindows()) }
      }
      if (args.force === true && args.op !== 'close') return { appReceipt: true, text: '未执行：force 只用于 close' }
      if (args.op === 'open') return await openAppResult(args, exec)
      if (args.op === 'focus') return await focusAppResult(args, exec)
      if (args.op === 'close') return await closeAppResult(args, exec)
      return { text: `[app] 结果: 失败：未知 op ${args.op}` }
    } catch (error) {
      return { appReceipt: true, text: `[app] 操作失败：${error?.message || error}` }
    }
  }

  /**
   * 在现有 click 里的按名打开，不新增工具。
   * 固定只等 250ms：要么随本次结果带回窗口与控件前缀，要么只报未就绪；不创建后台等待器，不 steer 补发。
   */
  async function clickDesktopIcon(args, exec) {
    const name = String(args.desktopIcon ?? '').trim()
    if (!name) return { desktopReceipt: true, text: '未点击：desktopIcon 需要非空的桌面图标显示名称' }
    if (args.button !== undefined && args.button !== 'left') return { desktopReceipt: true, text: '未点击：desktopIcon 只用左键打开；右键菜单请改用坐标点击' }
    const count = args.count === undefined ? 2 : args.count
    if (count !== 1 && count !== 2) return { desktopReceipt: true, text: '未点击：desktopIcon 的 count 只能是 1（选中）或 2（打开，默认 2）' }
    let worker = null
    let clicked = false
    try {
      worker = await DesktopWorker.start()
      let icons = await worker.listIcons()
      let found = findDesktopIcon(icons, name)
      if (!found.ok) return { desktopReceipt: true, text: `未点击：${found.error}` }

      // 桌面即将切到前台，旧控件编号和旧截图基准都不再可信；旧变化观察也不应与这次快速回执混在一起。
      invalidateUiState(exec)
      if (!isDesktopWindow(foregroundWindow())) {
        hotkeyCombo(['win', 'd'])
        const settleStarted = performance.now()
        while (performance.now() - settleStarted < 900) {
          await sleep(20)
          if (isDesktopWindow(foregroundWindow())) break
        }
      }
      const desktop = foregroundWindow()
      if (!isDesktopWindow(desktop)) {
        return { desktopReceipt: true, text: `未点击：已枚举到桌面图标「${found.icon.name}」，但没能确认桌面在前台（当前是「${desktop?.title || desktop?.class || '未知'}」），不会把图标坐标当作可见目标硬点` }
      }
      // 桌面显示后再取一次，使用点击前这一刻的名称和图标本体矩形。
      icons = await worker.listIcons()
      found = findDesktopIcon(icons, name)
      if (!found.ok) return { desktopReceipt: true, text: `未点击：${found.error}` }
      const icon = found.icon
      const before = { foregroundHandle: foregroundWindow()?.handle, windows: listWindows() }
      // 这里是纯屏幕物理坐标，不走最近截图的 imgX/imgY 映射。
      clickAt(null, { x: icon.centerX, y: icon.centerY }, { button: 'left', count })
      clicked = true
      // 双击本身可能包含按下、抬起和间隔；250ms 从这一组点击发完后才开始计。
      const deadline = performance.now() + DESKTOP_LAUNCH_WAIT_MS
      if (count === 1) {
        return { desktopReceipt: true, text: `已选中桌面图标「${icon.name}」（单击，中心 ${icon.centerX}, ${icon.centerY}）。这是选中，不是打开；没有等待控件或启动后台观察` }
      }

      let candidate = null
      while (performance.now() < deadline) {
        candidate = findLaunchCandidate(before, foregroundWindow(), listWindows())
        if (candidate) break
        await sleep(10)
      }
      if (!candidate) {
        return { desktopReceipt: true, text: `已点击桌面图标「${icon.name}」（双击），但 ${DESKTOP_LAUNCH_WAIT_MS}ms 内没有确认到新的目标窗口或控件。控件未就绪；不会后台补发或稍后注入，需要时请重新 observe({controls:true})` }
      }

      const snapshot = await controlsWithinDeadline({ worker, handle: candidate.handle, deadline, now: () => performance.now() })
      if (!snapshot?.ok) {
        return { desktopReceipt: true, text: `已点击桌面图标「${icon.name}」，${DESKTOP_LAUNCH_WAIT_MS}ms 内确认到窗口「${candidate.title || candidate.class || '未命名'}」，但控件树未在时限内就绪。不会后台补发或稍后注入，需要时请重新 observe({controls:true})` }
      }
      const payload = { ok: true, window: snapshot.window, controls: snapshot.controls, truncated: snapshot.truncated }
      rememberControlRefs(exec, buildControlRefs(payload.controls), payload.window?.title)
      const controlsText = formatForegroundControls(payload)
      const status = payload.controls.length
        ? `[快速回执] ${DESKTOP_LAUNCH_WAIT_MS}ms 内读取到窗口与 ${payload.controls.length} 条控件${payload.truncated ? '前缀（未列全）' : ''}`
        : `[快速回执] ${DESKTOP_LAUNCH_WAIT_MS}ms 内确认到窗口，但此时没有读到可用控件`
      return { desktopReceipt: true, text: `已点击桌面图标「${icon.name}」（双击）\n${status}。这是该时限内的同步快照，不会后台补充或稍后注入；若之后界面已变，请重新 observe({controls:true})\n${controlsText}` }
    } catch (error) {
      const message = error?.message || String(error)
      return { desktopReceipt: true, text: clicked ? `已点击桌面图标「${name}」，但随后读取失败：${message}。不会后台补发；请重新 observe 确认当前窗口` : `未点击：桌面图标操作失败：${message}` }
    } finally {
      worker?.dispose()
    }
  }

  const clickTool = defineTool({
    name: 'screen_click',
    description: '点击屏幕上的一个位置。可先 screen_controls 拿到控件编号，再用 ref（如 U1）点击它的中心；也可以直接给坐标，x/y（屏幕物理像素）或 imgX/imgY（最近一张截图的像素，插件自动换算），ref 与坐标只能选一种。'
      + '也可以给 target（可见文字或控件名）让插件按文字定位；prepare.reveal 为 true 时目标不在视野内会先平滑滚动把它露出来，再平滑移动鼠标并点击。定位和平滑移动是准备动作，真正点击仍由这次调用决定。'
      + '桌面图标可按显示名称操作：给 desktopIcon（如 "微信"）由插件枚举准确名称与图标本体中心，需要时切到桌面后默认双击；只在点击后同步等 250ms，读到目标窗口控件就随本次回执返回，超时只报未就绪，绝不排后台等待或稍后补发控件。desktopIcon 不能和 target/ref/坐标/window/prepare 同用，只支持左键，count 可用 1（只选中）或 2（默认打开）。'
      + '打开文件/文件夹/程序用双击（count=2），双击要落在图标主体（中心）上，点边缘或文字间隙可能不响应；'
      + '选中、切换、点按钮用单击（count=1）。'
      + '播放/提交/打开这类触发动作只点一次，点完先看反馈再决定要不要补；重复点击会误触"播放后才出现"的按钮（上一集/暂停/悬停控件）。'
      + '给了 window（窗口标题片段）会先把该窗口切到前台再点，避免点到被别的窗口盖住的位置。'
      + '成功后默认回“已执行”，并附一张动作结束后的结果图（备选模式单帧，连续模式过程网格）；不需要图时传 observe:false。做了动作但画面有变化时，插件还会在后台继续观察并注入变化瓦片；图片直接随结果返回，不用再调 read_image。',
    parameters: {
      ...pointParams(),
      ref: { type: 'string', description: '最近一次 screen_controls 的控件编号，如 U1；按控件中心点击，和 x/y/imgX/imgY 只能选一种' },
      target: targetParam('按可见文字点击目标；和 ref、x/y、imgX/imgY 只能选一种'),
      desktopIcon: { type: 'string', description: '按 Windows 桌面图标的准确显示名称打开，例如 "微信"；插件负责枚举名称和图标本体中心，必要时先去桌面。默认双击，点击后只做一次 250ms 同步窗口：控件就绪则随本次结果返回，否则不后台补发。与 target/ref/坐标/window/prepare 互斥' },
      prepare: {
        type: 'object',
        additionalProperties: false,
        description: '只配合 target 使用：点击前让插件先做准备。reveal=true 时目标不在画面里会边滚边找；不传则只在当前画面找',
        properties: {
          reveal: { type: 'boolean', description: '目标不在当前画面时是否自动滚动查找，默认 false' },
          direction: { type: 'string', enum: ['down', 'up'], description: '滚动查找方向，默认 down' },
          maxScrolls: { type: 'number', description: '最多滚动查找几次，默认 4，范围 0–10' },
        },
      },
      button: { type: 'string', enum: ['left', 'right', 'middle'], description: '鼠标键，默认 left' },
      count: { type: 'number', description: '点击次数，默认 1；打开文件/文件夹用 2' },
      window: { type: 'string', description: '点击前先把该窗口切到前台（标题片段）' },
      observe: { type: 'boolean', description: '是否附结果图片，默认 true；传 false 才不附图（备选模式给单帧，连续模式给帧网格）' },
    },
    output: receiptOutput,
    timeoutMs: 60000,
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      let startedAt = Date.now()
      if (args.desktopIcon !== undefined) {
        const conflicts = ['target', 'ref', 'x', 'y', 'imgX', 'imgY', 'window', 'prepare'].filter((key) => args[key] !== undefined)
        if (conflicts.length) return { text: `desktopIcon 和 ${conflicts.join('/')} 只能选一种，未点击` }
        if (args.expect !== undefined) return { text: 'desktopIcon 的快速回执不使用 expect，未点击；需要验收时请按返回的控件另做动作' }
        return await clickDesktopIcon(args, exec)
      }
      if (args.window) {
        const w = windowHandleByTitle(args.window)
        if (!w) return { text: `未找到窗口「${args.window}」，未点击` }
        if (!focusWindow(w.handle ?? w)) return { text: `窗口「${args.window}」没能切到前台，未点击（避免点到别的窗口）` }
      }
      const plan = actionReceiptPlan(args, config)
      const before = plan.captureBefore ? tryGrabFrameRgb() : null
      let clickArgs = args
      const hasTarget = args.target !== undefined
      const hasClickPoint = ['x', 'y', 'imgX', 'imgY'].some((key) => args[key] !== undefined)
      if (hasTarget && (args.ref !== undefined || hasClickPoint)) {
        return { text: 'target 和 ref/x/y/imgX/imgY 只能选一种，未点击' }
      }
      if (!hasTarget && args.prepare !== undefined) {
        return { text: 'prepare 只有给了 target 才能用，未点击' }
      }
      if (hasTarget) {
        const prep = args.prepare && typeof args.prepare === 'object' ? args.prepare : {}
        const prepared = await prepareTarget(args.target, {
          reveal: prep.reveal === true,
          direction: prep.direction === 'up' ? 'up' : 'down',
          maxScrolls: prep.maxScrolls,
          move: true,
          hoverMs: 120,
        })
        // 先同步坐标基准：即使这次不附图，滚动后的画面也已经变了。
        await attachPreparationReceipt(exec, prepared, 'prepare', { attach: false })
        if (!prepared.found || prepared.error) {
          const failureImage = args.observe !== false && prepared.frame
            ? await attachPreparationReceipt(exec, prepared, 'prepare', { attach: true })
            : null
          const text = `${prepared.error ?? '没有找到目标'}，未点击`
          return failureImage?.image ? { text, image: failureImage.image } : { text }
        }
        const hit = prepared.hit
        clickArgs = { x: hit.x, y: hit.y }
      }
      // 准备可能滚了屏、花了时间；点击后的回执窗口从现在开始算。
      startedAt = Date.now()
      if (args.ref !== undefined) {
        if (['x', 'y', 'imgX', 'imgY'].some((key) => args[key] !== undefined)) {
          return { text: 'ref 和 x/y/imgX/imgY 只能选一种，未点击' }
        }
        const resolved = resolveControlRef(exec, args.ref)
        if (resolved.error) return { text: resolved.error }
        const current = foregroundWindow()
        const currentTitle = current?.title ?? null
        if (resolved.entry.windowTitle && currentTitle !== null && resolved.entry.windowTitle !== currentTitle) {
          return { text: `控件编号 ${resolved.ref.id} 来自窗口「${resolved.entry.windowTitle}」，当前前台是「${currentTitle}」，画面可能已变；请重新 observe({controls:true})，未点击` }
        }
        const { x, y } = resolved.ref
        clickArgs = { ...args, x, y, imgX: undefined, imgY: undefined }
      }
      const { mapping } = ensureMapping()
      clickAt(mapping, clickArgs, { button: args.button, count: args.count })
      return finishAction(exec, args, before, 'click', startedAt, '已执行')
    },
  })

  const prepareTool = defineTool({
    name: 'screen_prepare',
    description: '低风险准备：按可见文字找到目标；目标不在当前画面时，可以平滑滚动把它露出来，再把鼠标沿平滑轨迹移过去。'
      + '只滚动和移鼠标，不点击、不输入。适合模型已经决定要操作某个目标、但目标还没露出来时；找到后返回结果，点击仍由模型另一次调用决定。'
      + '先查 UI Automation 控件，找不到再用 OCR；返回内容会说明目标来自控件还是 OCR。成功后默认附动作结束后的结果图；传 observe:false 可关闭。',
    parameters: {
      target: targetParam('要找到并摆好的目标，按可见文字或控件名匹配'),
      direction: { type: 'string', enum: ['down', 'up'], description: '目标不在当前画面时往哪个方向滚，默认 down' },
      maxScrolls: { type: 'number', description: '最多滚动查找几次，默认 4，范围 0–10' },
      move: { type: 'boolean', description: '找到后是否把鼠标移过去，默认 true' },
      hoverMs: { type: 'number', description: '鼠标移到目标后停留多久，默认 120 毫秒' },
      observe: { type: 'boolean', description: '是否附结果图片，默认 true；传 false 才不附图' },
    },
    output: receiptOutput,
    timeoutMs: 90000,
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const startedAt = Date.now()
      const plan = actionReceiptPlan(args, config)
      const prepared = await prepareTarget(args.target, {
        reveal: true,
        direction: args.direction === 'up' ? 'up' : 'down',
        maxScrolls: args.maxScrolls,
        move: args.move,
        hoverMs: args.hoverMs,
      })
      const receipt = await attachPreparationReceipt(exec, prepared, 'prepare', { attach: plan.image })

      if (!prepared.found || prepared.error) {
        let text = `${prepared.error ?? '没有找到目标'}；未点击。`
        if (prepared.scrolls > 0) text += ` 已滚动查找 ${prepared.scrolls} 次。`
        if (plan.activeObserve) {
          startActionObservation(exec, plan.image && receipt?.image ? prepared.frame : prepared.startFrame, 'prepare', startedAt)
        }
        return receipt?.image ? { text, image: receipt.image } : { text }
      }

      let text = `已找到目标${targetLabel(prepared.hit)}`
      if (prepared.scrolls > 0) text += `（滚动 ${prepared.scrolls} 次后露出）`
      if (prepared.moved) text += `，鼠标已移到 (${prepared.hit.x}, ${prepared.hit.y})`
      else text += '，鼠标未移动'
      text += '；未点击。'
      if (plan.activeObserve) {
        startActionObservation(exec, plan.image && receipt?.image ? prepared.frame : prepared.startFrame, 'prepare', startedAt)
      }
      return receipt?.image ? { text, image: receipt.image } : { text }
    },
  })

  const moveTool = defineTool({
    name: 'screen_move',
    description: '沿平滑、略带弧度的轨迹移动鼠标到指定位置（不点击），到位后稍停再继续；成功后回“已执行”，默认附一张动作结束后的结果图；不需要时传 observe:false。坐标二选一：x/y 或 imgX/imgY。',
    parameters: {
      ...pointParams(),
      observe: { type: 'boolean', description: '是否附结果图片，默认 true；传 false 才不附图' },
    },
    output: receiptOutput,
    timeoutMs: 30000,
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const startedAt = Date.now()
      const plan = actionReceiptPlan(args, config)
      const { mapping } = ensureMapping()
      const before = plan.captureBefore ? tryGrabFrameRgb() : null
      moveTo(mapping, args)
      return finishAction(exec, args, before, 'move', startedAt)
    },
  })

  const dragTool = defineTool({
    name: 'screen_drag',
    description: '从 from 拖到 to（from/to 各给 x/y 或 imgX/imgY），成功后回“已执行”；默认附一张动作结束后的结果图，不需要时传 observe:false。',
    parameters: {
      fromX: { type: 'number' }, fromY: { type: 'number' }, fromImgX: { type: 'number' }, fromImgY: { type: 'number' },
      toX: { type: 'number' }, toY: { type: 'number' }, toImgX: { type: 'number' }, toImgY: { type: 'number' },
      button: { type: 'string', enum: ['left', 'right', 'middle'], description: '默认 left' },
      durationMs: { type: 'number', description: '拖动时长毫秒，默认 400' },
      observe: { type: 'boolean', description: '是否附结果图片，默认 true；传 false 才不附图' },
    },
    output: receiptOutput,
    timeoutMs: 60000,
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const startedAt = Date.now()
      const plan = actionReceiptPlan(args, config)
      const { mapping } = ensureMapping()
      const from = { x: args.fromX, y: args.fromY, imgX: args.fromImgX, imgY: args.fromImgY }
      const to = { x: args.toX, y: args.toY, imgX: args.toImgX, imgY: args.toImgY }
      const before = plan.captureBefore ? tryGrabFrameRgb() : null
      dragFromTo(mapping, from, to, { button: args.button, durationMs: args.durationMs })
      return finishAction(exec, args, before, 'drag', startedAt)
    },
  })

  const scrollTool = defineTool({
    name: 'screen_scroll',
    description: '在指定位置平滑滚动滚轮（x/y 或 imgX/imgY；deltaY 正数向下，120 一格）；先把鼠标平滑移到位置，再分次加减速滚动。成功后回“已执行”；默认附一张动作结束后的结果图，不需要时传 observe:false。',
    parameters: {
      ...pointParams(),
      deltaY: { type: 'number', description: '纵向滚动量，正数向下，120 为一格' },
      deltaX: { type: 'number', description: '横向滚动量' },
      observe: { type: 'boolean', description: '是否附结果图片，默认 true；传 false 才不附图' },
    },
    output: receiptOutput,
    timeoutMs: 30000,
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const startedAt = Date.now()
      const plan = actionReceiptPlan(args, config)
      const { mapping } = ensureMapping()
      const before = plan.captureBefore ? tryGrabFrameRgb() : null
      scrollAt(mapping, args, { deltaY: args.deltaY, deltaX: args.deltaX })
      return finishAction(exec, args, before, 'scroll', startedAt)
    },
  })

  const typeTool = defineTool({
    name: 'screen_type',
    description: '输入文本（Unicode 注入，中文直接进，不依赖输入法）。先点目标输入框让它聚焦，再调这个；打字发给的是当前前台窗口。成功后回“已执行”；默认附一张动作结束后的结果图，不需要时传 observe:false。',
    parameters: {
      text: { type: 'string', required: true, description: '要输入的文本' },
      perCharDelayMs: { type: 'number', description: '逐字间隔毫秒，默认 0' },
      observe: { type: 'boolean', description: '是否附结果图片，默认 true；传 false 才不附图' },
    },
    output: receiptOutput,
    timeoutMs: 120000,
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const startedAt = Date.now()
      const plan = actionReceiptPlan(args, config)
      const before = plan.captureBefore ? tryGrabFrameRgb() : null
      typeString(args.text, { perCharDelayMs: args.perCharDelayMs })
      return finishAction(exec, args, before, 'type', startedAt)
    },
  })

  const keyTool = defineTool({
    name: 'screen_key',
    description: '按一个键（如 enter/tab/esc/f5/ctrl）。按键发给当前前台窗口，先确认目标窗口在前台。成功后回“已执行”；默认附一张动作结束后的结果图，不需要时传 observe:false。',
    parameters: {
      key: { type: 'string', required: true, description: '键名' },
      count: { type: 'number', description: '按几次，默认 1' },
      observe: { type: 'boolean', description: '是否附结果图片，默认 true；传 false 才不附图' },
    },
    output: receiptOutput,
    timeoutMs: 30000,
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const startedAt = Date.now()
      const plan = actionReceiptPlan(args, config)
      const before = plan.captureBefore ? tryGrabFrameRgb() : null
      pressKeyName(args.key, { count: args.count })
      return finishAction(exec, args, before, 'key', startedAt)
    },
  })

  const hotkeyTool = defineTool({
    name: 'screen_hotkey',
    description: '按组合键，如 ["ctrl","s"]。组合键发给当前前台窗口，先确认目标窗口在前台。成功后回“已执行”；默认附一张动作结束后的结果图，不需要时传 observe:false。',
    parameters: {
      keys: { type: 'array', items: { type: 'string' }, required: true, description: '键名数组，按顺序按下' },
      observe: { type: 'boolean', description: '是否附结果图片，默认 true；传 false 才不附图' },
    },
    output: receiptOutput,
    timeoutMs: 30000,
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const startedAt = Date.now()
      const plan = actionReceiptPlan(args, config)
      const before = plan.captureBefore ? tryGrabFrameRgb() : null
      hotkeyCombo(args.keys)
      return finishAction(exec, args, before, 'hotkey', startedAt)
    },
  })

  const seqTool = defineTool({
    name: 'screen_sequence',
    description: '一次调用按顺序执行多步（最多 24 步），步间不截图。步骤动作：click/drag/scroll/move/type/press/hotkey/wait。'
      + '步内 click 要双击就写 count:2；steps 里的 type 需要先有聚焦的输入框（前面加一步 click 输入框）。'
      + '跑完默认附动作结束后的结果图；画面有变化时也由后台观察注入变化瓦片；不需要图时传 observe:false。'
      + '任一步失败即停，报出第几步失败和原因。',
    parameters: {
      steps: { type: 'array', required: true, description: '步骤数组，详见 schema' },
      stepDelayMs: { type: 'number', description: '步间等待毫秒，默认 30' },
      observe: { type: 'boolean', description: '是否附结果图片，默认 true；传 false 才不附图' },
    },
    output: receiptOutput,
    timeoutMs: 120000,
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const startedAt = Date.now()
      if (!Array.isArray(args.steps) || args.steps.length === 0) throw new Error('steps 不能为空')
      if (args.steps.length > 24) throw new Error('最多 24 步')
      const plan = actionReceiptPlan(args, config)
      const { mapping } = ensureMapping()
      const before = plan.captureBefore ? tryGrabFrameRgb() : null
      const result = await runSequence(mapping, args.steps, { stepDelayMs: args.stepDelayMs })
      const textOut = result.ok
        ? '已执行'
        : `失败于第 ${result.failedAt + 1} 步：${result.error}（已完成 ${result.done} 步）`
      if (!result.ok) {
        if (plan.activeObserve) startActionObservation(exec, before, 'sequence', startedAt)
        return { text: textOut }
      }
      return finishAction(exec, args, before, 'sequence', startedAt, textOut)
    },
  })

  const streamStartTool = defineTool({
    name: 'screen_stream_start',
    description: '开始连续采集（默认按当前模式：default 四合一 5fps / continuous DXGI 5fps；帧只留内存，取帧时才编码落盘）。之后用 screen_stream_frames 取最近帧。',
    parameters: {
      fps: { type: 'number', description: '帧率 1–60，不填按当前模式（默认 5）' },
      bufferSize: { type: 'number', description: '缓冲帧数 2–120，默认 12（30fps 下 12 帧约 0.4 秒历史）' },
      threshold: { type: 'number', description: '变化判定阈值 0–1，默认 0.02（两帧「变化像素占比」超过它算变化）' },
    },
    output: text,
    timeoutMs: 30000,
    isConcurrencySafe: () => true,
    execute(args) {
      const mode = getMode()
      const r = startStream({ fps: args.fps ?? mode.fps, bufferSize: args.bufferSize, native: mode.native, threshold: args.threshold })
      return r.already
        ? `已经在采集（${r.fps}fps），本次参数未生效；要改帧率/缓冲请先 screen_stream_stop`
        : `开始连续截图：${r.fps}fps，缓冲 ${r.bufferSize} 帧，变化阈值 ${(r.threshold * 100).toFixed(0)}%，闲置 ${(r.idleMs / 1000).toFixed(0)} 秒自动停`
    },
  })

  const streamStopTool = defineTool({
    name: 'screen_stream_stop',
    description: '停止连续截图。',
    parameters: {},
    output: text,
    timeoutMs: 30000,
    isConcurrencySafe: () => true,
    execute() {
      const r = stopStream()
      return r.already ? '当前没有在采集' : `已停止（本次抓到 ${r.captured} 帧，缓冲里留了 ${r.bufferFrames} 帧）`
    },
  })

  const streamFramesTool = defineTool({
    name: 'screen_stream_frames',
    description: '取连续采集的最近帧。没在采集时会自动短采 1.5 秒、取完即停（用完即收，不常驻）。'
      + 'default 模式逐帧返回；continuous 模式拼成一张 3×3 网格（一次看一段过程，附每格时间与变化率），'
      + 'onlyChanged=true 只挑有实质变化的帧，full=true 额外给一张最新全图。',
    parameters: {
      n: { type: 'number', description: '取几帧，默认 9（网格 3×3）' },
      onlyChanged: { type: 'boolean', description: '只挑有变化的帧（变化率超过阈值），默认 false' },
      full: { type: 'boolean', description: '额外返回最新一帧全图，默认 false' },
    },
    output: text,
    timeoutMs: 60000,
    isConcurrencySafe: () => true,
    async execute(args) {
      const mode = getMode()
      const wasRunning = streamStatus().running
      if (!wasRunning) {
        startStream({ fps: mode.fps, bufferSize: 30, native: mode.native })
        await new Promise((r) => setTimeout(r, 1500))
      }
      try {
        if (mode.frames === 'list') {
          const r = latestFrames(args.n ?? 9)
          if (!r.frames.length) return '没取到帧（采集可能刚失败，看 stream 状态里的 error）'
          const lines = r.frames.map((f, i) => `${i + 1}. ${f.path}  ${new Date(f.at).toLocaleTimeString('zh-CN', { hour12: false })}  ${f.imageW}x${f.imageH}`)
          return `最近 ${r.frames.length} 帧：\n${lines.join('\n')}`
        }

        const r = latestFramesRaw({ n: args.n ?? 9, onlyChanged: Boolean(args.onlyChanged) })
        if (!r.frames.length) return '缓冲里还没有帧'
        const grid = composeGrid(r.frames, { cols: 3 })
        const saved = saveFramePng(grid, 'grid')
        const t0 = r.frames[0].at
        const t1 = r.frames[r.frames.length - 1].at
        const span = ((t1 - t0) / 1000).toFixed(1)
        const changedCount = r.frames.filter((f) => f.changed).length
        const cells = r.frames
          .map((f, i) => `${i + 1}. ${new Date(f.at).toLocaleTimeString('zh-CN', { hour12: false })}  ${f.changed ? '变化' : '静止'}  ${(f.diff * 100).toFixed(1)}%`)
          .join('\n')
        let out = `网格 ${grid.width}x${grid.height}（${r.frames.length} 帧，跨 ${span}s）：${saved.path}\n`
          + `变化阈值 ${(r.threshold * 100).toFixed(0)}%，有变化 ${changedCount}/${r.frames.length} 帧\n`
          + cells
        if (args.full) {
          const last = r.frames[r.frames.length - 1]
          const fullSaved = saveFramePng(last, 'full')
          out += `\n关键帧全图：${fullSaved.path}（整屏 ${last.screenW}x${last.screenH}，图 ${last.width}x${last.height}）`
        }
        return out
      } finally {
        if (!wasRunning) stopStream()
      }
    },
  })

  const modeTool = defineTool({
    name: 'screen_mode',
    description: '查询或切换工作模式：continuous（DXGI 整屏连续采集，点后给过程网格）或 default（备选四合一拼接，内部同 fallback；当前默认，单帧最完整）。'
      + '切换立即生效，影响 screen_shot 的默认方式、screen_click 的点后观察方式与 screen_stream_start 的默认帧率。',
    parameters: {
      mode: { type: 'string', enum: ['default', 'continuous'], description: '要切到的模式；不填只查询' },
    },
    output: text,
    timeoutMs: 30000,
    isConcurrencySafe: () => true,
    execute(args) {
      const backendNote = () => {
        const info = getCaptureBackendInfo()
        const want = getMode().backend
        return info.backend === want ? `后端 ${info.backend}` : `后端已回退 ${info.backend}（${info.dxgiError ?? '未知原因'}）`
      }
      if (!args.mode) {
        const m = getMode()
        const all = listModes().map((x) => `${x.name}（${x.label}）${x.note}`).join('；')
        return `当前模式：${m.name}（${m.label}）— ${m.note}，${backendNote()}\n可选：${all}`
      }
      const m = setMode(args.mode)
      return `已切到 ${m.name}（${m.label}）：${m.note}，${backendNote()}`
    },
  })

  const playbookSummary = (item) => `${item.name}（成功 ${item.successCount ?? 0} / 失败 ${item.failureCount ?? 0}${item.prep?.length ? ` / prep ${item.prep.length}` : ''}）：${item.description} 适用：${item.when}`

  const playbookListTool = defineTool({
    name: 'whale_playbook_list',
    description: '查看 dsh-whale-eye 已记住的程序性 playbook 摘要。重复桌面任务开始前先看一眼；有匹配的再用 action whale_playbook_get 读完整步骤。',
    parameters: {},
    output: text,
    timeoutMs: 10000,
    isConcurrencySafe: () => true,
    execute() {
      try {
        const items = playbookStore.list()
        if (items.length === 0) return '还没有 playbook。先做任务，成功后用 whale({action:"whale_playbook_save", args:{...}}) 保存可复用的最短流程。'
        return items.map(playbookSummary).join('\n') + '\n用 whale({action:"whale_playbook_get", args:{name:"名称"}}) 读取完整步骤。'
      } catch (error) {
        return `读取 playbook 失败: ${error?.message ?? error}`
      }
    },
  })

  const playbookGetTool = defineTool({
    name: 'whale_playbook_get',
    description: '读取一条 playbook 的完整内容（when、steps、prep、expect、notes 和使用统计）。复用前先读；不要只看摘要就执行。有 prep 时，确认 when 匹配后用 action whale_playbook_apply 执行低风险准备。',
    parameters: {
      name: { type: 'string', required: true, description: 'playbook 名称，如 save-image' },
    },
    output: text,
    timeoutMs: 10000,
    isConcurrencySafe: () => true,
    execute(args) {
      try {
        const item = playbookStore.get(args.name)
        if (!item) return `没有 playbook ${args.name}。用 whale({action:"whale_playbook_list"}) 看已保存的名称。`
        return JSON.stringify(item, null, 2)
      } catch (error) {
        return `读取 playbook 失败: ${error?.message ?? error}`
      }
    },
  })

  const playbookSaveTool = defineTool({
    name: 'whale_playbook_save',
    description: '新增或更新一条 playbook：把一次成功的桌面流程压成最短步骤。必须写清 when（什么时候适用）、steps（动作，不写绝对坐标）、expect（怎么确认成功）；可额外写 prep（只允许 reveal/scroll/move 的低风险准备动作，只滚动和移鼠标）。成功后插件会刷新 whale-eye-fast skill。',
    parameters: {
      name: { type: 'string', required: true, description: '小写字母/数字/短横线，如 save-image' },
      description: { type: 'string', required: true, description: '一句话说明这条流程做什么（最多 160 字）' },
      when: { type: 'string', required: true, description: '适用条件：窗口、标题、文本、文件状态等可核对的前置条件' },
      steps: { type: 'array', required: true, description: '最短动作步骤，字符串数组；用语义目标，不要记绝对坐标' },
      expect: { type: 'array', description: '成功验收条件，字符串数组' },
      prep: {
        type: 'array',
        description: '可选的低风险准备动作对象数组，只允许 reveal/scroll/move，供 whale_playbook_apply 在模型点击前自动执行；不写点击、输入或按键。例：{action:"scroll",direction:"down",notches:3}、{action:"reveal",target:{text:"继续"},direction:"down",maxScrolls:4}、{action:"move",target:{text:"保存"}}',
        items: { type: 'object', additionalProperties: true },
      },
      notes: { type: 'string', description: '失败过的地方、边界或回退方式' },
      tags: { type: 'array', description: '标签，字符串数组' },
    },
    output: text,
    timeoutMs: 10000,
    isConcurrencySafe: () => false,
    execute(args, exec) {
      try {
        const item = playbookStore.save(args)
        notifyPlaybookMaintained(exec)
        notifyPlaybooksChanged()
        return `已保存 playbook ${item.name}（rev ${item.revision}）。whale-eye-fast skill 已刷新；需要最新内容时重新加载它或用 whale({action:"whale_playbook_get", args:{name:"${item.name}"}}) 读取。`
      } catch (error) {
        return `保存 playbook 失败: ${error?.message ?? error}`
      }
    },
  })

  const playbookNoteTool = defineTool({
    name: 'whale_playbook_note',
    description: '记录一次 playbook 实际使用的成功或失败，用来判断还能不能继续依赖它；失败后应退回探索。',
    parameters: {
      name: { type: 'string', required: true, description: 'playbook 名称' },
      outcome: { type: 'string', required: true, enum: ['success', 'failure'], description: '这次结果' },
    },
    output: text,
    timeoutMs: 10000,
    isConcurrencySafe: () => false,
    execute(args, exec) {
      try {
        const item = playbookStore.note(args.name, args.outcome)
        notifyPlaybookMaintained(exec)
        notifyPlaybooksChanged()
        return `已记录 ${item.name}：成功 ${item.successCount} / 失败 ${item.failureCount}`
      } catch (error) {
        return `记录 playbook 使用结果失败: ${error?.message ?? error}`
      }
    },
  })

  const playbookDeleteTool = defineTool({
    name: 'whale_playbook_delete',
    description: '删除一条已过时或持续失败的 playbook。只删除确认无效的，不要因为一次失败就删。',
    parameters: {
      name: { type: 'string', required: true, description: 'playbook 名称' },
    },
    output: text,
    timeoutMs: 10000,
    isConcurrencySafe: () => false,
    execute(args, exec) {
      try {
        const removed = playbookStore.remove(args.name)
        if (!removed) return `没有 playbook ${args.name}，未删除。`
        notifyPlaybookMaintained(exec)
        notifyPlaybooksChanged()
        return `已删除 playbook ${args.name}，whale-eye-fast skill 已刷新。`
      } catch (error) {
        return `删除 playbook 失败: ${error?.message ?? error}`
      }
    },
  })

  const playbookApplyTool = defineTool({
    name: 'whale_playbook_apply',
    description: '只执行一条 playbook 的 prep 低风险准备动作：按文字找目标、滚动露出目标、平滑移动鼠标，或按方向滚动；不点击、不输入、不按键。'
      + '必须先用 action whale_playbook_get 读过，并确认当前窗口/页面符合 when；prep 只负责准备，真正点哪里仍由模型决定。成功后回简短结果，默认附动作后的结果图；不需要时传 observe:false。',
    parameters: {
      name: { type: 'string', required: true, description: 'playbook 名称，如 save-image' },
      observe: { type: 'boolean', description: '是否附结果图片，默认 true；传 false 才不附图' },
    },
    output: receiptOutput,
    timeoutMs: 120000,
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      let item
      try {
        item = playbookStore.get(args.name)
      } catch (error) {
        return `读取 playbook 失败: ${error?.message ?? error}`
      }
      if (!item) return `没有 playbook ${args.name}。用 whale({action:"whale_playbook_list"}) 查看已保存名称。`
      const prep = Array.isArray(item.prep) ? item.prep : []
      if (prep.length === 0) {
        return `playbook ${item.name} 没有 prep；它只有文字步骤，请按 action whale_playbook_get 的步骤由模型执行。`
      }
      const startedAt = Date.now()
      const plan = actionReceiptPlan(args, config)
      const startFrame = plan.captureBefore ? tryGrabFrameRgb() : null
      const done = []
      const fail = async (index, errorText, prepared) => {
        const before = prepared?.startFrame ?? startFrame
        const frame = prepared?.frame ?? tryGrabFrameRgb()
        const receipt = await attachPreparationReceipt(exec, { startFrame: before, frame }, 'playbook-prep', { attach: plan.image })
        const prefix = done.length ? `已准备: ${done.join('；')}。` : ''
        const text = `${prefix}第 ${index + 1} 个 prep 失败: ${errorText}；未点击任何东西。`
        if (plan.activeObserve) startActionObservation(exec, plan.image && receipt?.image ? frame : before, 'playbook-prep', startedAt)
        return receipt?.image ? { text, image: receipt.image } : { text }
      }

      for (let i = 0; i < prep.length; i++) {
        const step = prep[i]
        try {
          if (step.action === 'scroll') {
            const { mapping } = ensureMapping()
            const point = { x: mapping.screenX + mapping.screenW / 2, y: mapping.screenY + mapping.screenH / 2 }
            scrollAt(mapping, point, { deltaY: (step.direction === 'up' ? -1 : 1) * step.notches * 120 })
            await sleep(500)
            done.push(`滚动${step.direction === 'up' ? '向上' : '向下'} ${step.notches} 格`)
            continue
          }
          const prepared = await prepareTarget(step.target, {
            reveal: step.action === 'reveal',
            direction: step.direction,
            maxScrolls: step.maxScrolls,
            move: true,
            hoverMs: step.hoverMs,
          })
          if (!prepared.found || prepared.error) {
            return await fail(i, prepared.error ?? '没有找到目标', prepared)
          }
          await attachPreparationReceipt(exec, prepared, 'playbook-prep', { attach: false })
          done.push(`${step.action} ${targetLabel(prepared.hit)}`)
          await sleep(150)
        } catch (error) {
          return await fail(i, error?.message ?? String(error))
        }
      }

      const finalFrame = tryGrabFrameRgb()
      const receipt = await attachPreparationReceipt(exec, { startFrame, frame: finalFrame }, 'playbook-prep', { attach: plan.image })
      const text = `已执行 playbook ${item.name}（${done.length} 个 prep，未点击）`
      if (plan.activeObserve) startActionObservation(exec, plan.image ? finalFrame : startFrame, 'playbook-prep', startedAt)
      return receipt?.image ? { text, image: receipt.image } : { text }
    },
  })

  const LOOKAHEAD_ACTION_NAMES = new Set([
    'screen_click', 'screen_move', 'screen_drag', 'screen_scroll',
    'screen_type', 'screen_key', 'screen_hotkey',
  ])
  const LOOKAHEAD_DESCRIPTION_SUFFIX = ' 可选 purpose（这一步要做什么）和 expect（动作成功后的验收条件）。提供 expect 后，插件会验证当前动作，并在这期间后台预测、自动执行低风险下一步；不要自己再写下一步。回执带图时，那张图就是动作后的结果画面，可直接判断，不要仅为确认再截屏。'
  const LOOKAHEAD_EXPECT_PARAM = {
    type: 'object',
    additionalProperties: true,
    description: '可选：动作成功后的验收条件。支持 resultOk、regionChanged / regionUnchanged、textVisible / textGone、windowTitle、fileExists / fileChanged，以及 all / any / not；提供后启用异步下一步预测。',
  }

  function stripLookaheadArgs(args) {
    const next = { ...(args ?? {}) }
    delete next.expect
    delete next.purpose
    return next
  }

  function toolTextOf(value) {
    if (typeof value === 'string') return value
    if (value && typeof value === 'object' && typeof value.text === 'string') return value.text
    return ''
  }

  function toolLooksFailed(value) {
    const text = toolTextOf(value)
    const firstLine = text.split('\n').map((line) => line.trim()).find(Boolean) ?? ''
    // 成功回执首行是“已点击/已输入/...”这类结果；目标名或控件名里出现“失败/无法”不能算操作失败。
    if (firstLine.startsWith('已')) return false
    return /(失败|未找到|未点击|未执行|未能|不支持|只能选一种|不完整|无法|没有可用|拒绝|路径不存在)/.test(text)
  }

  async function attachLookaheadFrame(exec, frame, name) {
    if (!frame) return null
    const saved = saveFramePng(frame, name)
    return await attachPng(exec, saved.path, name)
  }

  async function snapshotForExpectation(frame, title, needs) {
    const snapshot = {
      frame: frame ?? null,
      mapping: frame?.mapping ?? null,
      foregroundWindow: { title: title ?? null },
    }
    if (!needs?.ocr) return snapshot
    if (!frame) {
      snapshot.ocrLines = []
      snapshot.ocr = { ok: false, error: '没有可做 OCR 的画面' }
      return snapshot
    }
    try {
      const saved = saveFramePng(frame, 'verify-ocr')
      const ocr = await readScreenText(saved.path)
      if (!ocr?.ok) {
        snapshot.ocrLines = []
        snapshot.ocr = { ok: false, error: ocr?.error ?? 'OCR 失败' }
        return snapshot
      }
      const elements = buildOcrElements({
        ocrLines: ocr.lines,
        mapping: frame.mapping,
        maxOcrLines: 100,
        ocrTotal: ocr.total,
      })
      snapshot.ocrLines = elements.ocr
      snapshot.ocr = { ok: true }
    } catch (error) {
      snapshot.ocrLines = []
      snapshot.ocr = { ok: false, error: String(error?.message ?? error) }
    }
    return snapshot
  }

  /** Run only the low-risk tools the prediction policy may allow. */
  function runPredictedAction(action, exec, mapping) {
    if (!mapping) throw new Error('预测动作没有可用画面映射')
    const args = { ...(action.args ?? {}) }
    const tool = action.tool
    if (tool === 'screen_scroll') {
      const point = scrollAt(mapping, args, { deltaY: args.deltaY, deltaX: args.deltaX })
      return `预测滚动 (${point.x}, ${point.y})，deltaY=${args.deltaY ?? 0}`
    }
    if (tool === 'screen_move') {
      const point = moveTo(mapping, args)
      return `预测移动鼠标到 (${point.x}, ${point.y})`
    }
    if (tool === 'screen_key') {
      pressKeyName(args.key, { count: args.count })
      return `预测按键 ${args.key}${args.count && Number(args.count) > 1 ? ` ×${args.count}` : ''}`
    }
    if (tool === 'screen_click') {
      let clickArgs = args
      let detail = ''
      if (args.ref !== undefined) {
        if (['x', 'y', 'imgX', 'imgY'].some((key) => args[key] !== undefined)) {
          throw new Error('预测点击的 ref 和坐标不能同时给')
        }
        const resolved = resolveControlRef(exec, args.ref)
        if (resolved.error) throw new Error(resolved.error)
        const current = foregroundWindow()
        if (resolved.entry.windowTitle && current?.title && resolved.entry.windowTitle !== current.title) {
          throw new Error('预测点击的控件来自另一个窗口')
        }
        clickArgs = { ...args, x: resolved.ref.x, y: resolved.ref.y }
        delete clickArgs.imgX
        delete clickArgs.imgY
        detail = ` ${resolved.ref.id} ${resolved.ref.name || ''}`.trimEnd()
      }
      if (args.window) {
        const w = windowHandleByTitle(args.window)
        if (!w) throw new Error(`预测点击找不到窗口「${args.window}」`)
        if (!focusWindow(w.handle ?? w)) throw new Error(`预测点击无法聚焦窗口「${args.window}」`)
      }
      const point = clickAt(mapping, clickArgs, { button: args.button, count: args.count })
      return `预测单击 (${point.x}, ${point.y})${detail}`
    }
    throw new Error(`预测动作执行器不支持 ${tool}`)
  }

  /**
   * A predicted coordinate is based on the screen before the current action.
   * After that action settles, reject it if the target area changed enough
   * that the old coordinate may no longer point at the same control.
   */
  async function predictedActionStillFresh(action, previousResult) {
    if (action?.origin !== 'predicted') return true
    if (action.tool !== 'screen_click' && action.tool !== 'screen_scroll') return true
    if (!previousResult?.beforeFrame || !previousResult?.afterFrame) return false
    const args = action.args ?? {}
    let point = null
    if (Number.isFinite(Number(args.x)) && Number.isFinite(Number(args.y))) {
      point = { x: Number(args.x), y: Number(args.y) }
    } else if (Number.isFinite(Number(args.imgX)) && Number.isFinite(Number(args.imgY)) && previousResult.afterFrame.mapping) {
      const converted = imageToScreen(previousResult.afterFrame.mapping, Number(args.imgX), Number(args.imgY))
      point = { x: converted.x, y: converted.y }
    } else if (args.ref !== undefined) {
      const resolved = resolveControlRef(exec, args.ref)
      if (resolved.error) return false
      point = { x: resolved.ref.x, y: resolved.ref.y }
    }
    if (!point) return false
    const region = {
      x: point.x - 40, y: point.y - 40, width: 80, height: 80,
    }
    const before = await snapshotForExpectation(previousResult.beforeFrame, previousResult.beforeTitle, { ocr: false })
    const after = await snapshotForExpectation(previousResult.afterFrame, previousResult.afterTitle, { ocr: false })
    const info = regionChangeInfo(before, after, { region, pixelThreshold: 30 })
    if (!info.ok) return false
    return info.changedFraction < 0.08
  }

  function withLookahead(tool) {
    if (!LOOKAHEAD_ACTION_NAMES.has(tool.name) || config.asyncLookahead === false) return tool
    const originalExecute = tool.execute
    return {
      ...tool,
      description: `${tool.description}${LOOKAHEAD_DESCRIPTION_SUFFIX}`,
      parameters: addLookaheadParameters(tool.parameters, {
        purpose: { type: 'string', description: '可选：这一步要做什么；预测执行点击时必须能说明意图' },
        expect: LOOKAHEAD_EXPECT_PARAM,
      }),
      async execute(args, exec) {
        const originalArgs = stripLookaheadArgs(args)
        const expect = args?.expect
        if (expect === undefined || expect === null) {
          return originalExecute.call(tool, originalArgs, exec)
        }
        const expectCheck = validateExpectation(expect)
        if (expectCheck.ok !== true) {
          // 非法 expect 不能静默降级成“已执行但未验收”；先拒绝执行，避免误操作。
          return { text: `未执行：expect 参数不合法（${expectCheck.reason ?? '格式不正确'}）；请修正 expect 或省略它。` }
        }
        const initialFrame = tryGrabFrameRgb()
        if (!initialFrame) return originalExecute.call(tool, originalArgs, exec)
        const initialImage = await attachLookaheadFrame(exec, initialFrame, 'lookahead-before')
        if (!initialImage) return originalExecute.call(tool, originalArgs, exec)

        const actionArgs = originalArgs
        const currentAction = {
          tool: tool.name,
          args: actionArgs,
          expect,
          origin: 'current',
          ...(typeof args.purpose === 'string' && args.purpose.trim() ? { purpose: args.purpose.trim() } : {}),
        }
        const startedAt = Date.now()
        let latestFrame = initialFrame
        let actionStarted = false
        let executedToolResult = null
        let actionFailed = false
        let actionError = null
        let pipeline
        try {
          pipeline = await runLookaheadPipeline({
            firstAction: currentAction,
            predictionTimeoutMs: config.asyncLookaheadTimeoutMs,
            maxSteps: config.asyncLookaheadMaxSteps,
            signal: exec?.signal,
            predictNext: async (action, { signal }) => {
              if (!latestFrame) return null
              const image = latestFrame === initialFrame
                ? initialImage
                : await attachLookaheadFrame(exec, latestFrame, 'lookahead-predict')
              if (!image) return null
              return await predictNextAction({
                ctx, exec, currentAction: action, image,
                mapping: latestFrame.mapping,
                policy: {},
                signal,
                logger: ctx.logger,
              })
            },
            execute: async (action) => {
              const stepStartedAt = Date.now()
              const beforeFrame = latestFrame
              const beforeTitle = foregroundWindow()?.title ?? null
              let toolResult
              let ok
              let settleMs
              if (action.origin === 'predicted') {
                // 预测动作执行失败时直接抛出，由 pipeline 记为 execute-failed；
                // 避免把执行失败误当成 expect 验收失败继续走验收流程。
                const detail = runPredictedAction(action, exec, beforeFrame?.mapping)
                toolResult = { text: `[异步预测] ${detail}` }
                ok = true
                settleMs = config.asyncLookaheadNextSettleMs
              } else {
                actionStarted = true
                try {
                  toolResult = await originalExecute.call(tool, { ...actionArgs, observe: false }, exec)
                } catch (error) {
                  actionFailed = true
                  actionError = error
                  throw error
                }
                executedToolResult = toolResult
                settleMs = config.observeDelayMs
                ok = !toolLooksFailed(toolResult)
              }
              await sleep(settleMs)
              let afterFrame = tryGrabFrameRgb()
              // Preserve the original receipt behavior for slow repaints: a
              // short second look before deciding that nothing changed.
              if (action.origin !== 'predicted' && afterFrame && beforeFrame && !framesChanged(beforeFrame, afterFrame)) {
                await sleep(250)
                const retry = tryGrabFrameRgb()
                if (retry) afterFrame = retry
              }
              if (afterFrame) latestFrame = afterFrame
              const afterTitle = foregroundWindow()?.title ?? null
              return { toolResult, ok, beforeFrame, afterFrame, beforeTitle, afterTitle, startedAt: stepStartedAt }
            },
            verify: async (action, result) => {
              // 当前动作本身没成功时，不再继续预测链，也不把失败说成“expect 未通过”。
              if (result?.ok !== true) return { ok: false, reason: '当前动作执行失败' }
              const needs = expectationNeeds(action.expect)
              const before = await snapshotForExpectation(result.beforeFrame, result.beforeTitle, needs)
              const after = await snapshotForExpectation(result.afterFrame, result.afterTitle, needs)
              return await checkExpectation(action.expect, {
                before,
                after,
                result: { ok: result.ok === true },
                actionStartedAt: result.startedAt,
              })
            },
            assessSafety: (action) => assessPredictedAction(action, {}),
            isStillValid: (action, { previousResult }) => predictedActionStillFresh(action, previousResult),
          })
        } catch (error) {
          ctx.logger?.warn?.(`[dsh-whale-eye] lookahead aborted: ${error?.message ?? error}`)
          if (actionFailed) throw actionError
          if (executedToolResult !== null) return executedToolResult
          if (actionStarted) return { text: `动作已开始，但异步预测内部失败，未重试以避免重复操作：${error?.message ?? error}` }
          if (exec?.signal?.aborted) return { text: '未执行：动作已取消（信号已中止）' }
          return originalExecute.call(tool, originalArgs, exec)
        }
        if (actionFailed) throw actionError
        if (!pipeline || pipeline.executed.length === 0) {
          // 取消/中止导致一步都没执行时，绝不能再回退执行原动作。
          if (exec?.signal?.aborted || pipeline?.stoppedReason === 'aborted') {
            return { text: '未执行：动作已取消（信号已中止）' }
          }
          return originalExecute.call(tool, originalArgs, exec)
        }
        const records = pipeline.executed
        const first = records[0].result
        const base = first?.toolResult
        const out = typeof base === 'object' && base !== null
          ? { ...base, text: toolTextOf(base) }
          : { text: toolTextOf(base) }
        let text = appendLookaheadNotes(out.text, records, pipeline.stoppedReason, { hasExpect: Boolean(args?.expect) })
        const plan = actionReceiptPlan(args, config)
        if (latestFrame) {
          if (plan.image) {
            const changed = framesChanged(initialFrame, latestFrame)
            if (changed) {
              const saved = saveFramePng(latestFrame, `after-${tool.name}`)
              const image = await attachPng(exec, saved.path, `after-${tool.name}`)
              last = { mapping: latestFrame.mapping, screenW: latestFrame.screenW, screenH: latestFrame.screenH }
              if (image) out.image = image
              else text += `\n截图: ${saved.path}（${latestFrame.width}x${latestFrame.height}）`
            } else {
              delete out.image
            }
            startActiveObservation(exec, latestFrame, tool.name, startedAt)
          } else if (plan.activeObserve) {
            // 文本回执没有给模型看结果图：用动作前画面作为基线继续观察，让后续变化通过瓦片注入。
            startActionObservation(exec, initialFrame, tool.name, startedAt)
          }
        }
        out.text = text
        return out
      },
    }
  }

  function addLookaheadParameters(parameters, extras) {
    if (parameters && parameters.type === 'object' && parameters.properties) {
      return {
        ...parameters,
        properties: { ...parameters.properties, ...extras },
      }
    }
    return { ...(parameters ?? {}), ...extras }
  }

  const appTool = defineTool({
    name: 'whale_app',
    description: '高层 app 意图的内部执行器。list 只列可见窗口；open 按 Windows 登记入口启动；focus 切前台；close 默认只向唯一窗口发正常关闭请求，force:true 才强制结束明确目标的进程。',
    parameters: {
      op: { type: 'string', required: true, enum: ['list', 'open', 'focus', 'close'], description: '应用操作' },
      name: { type: 'string', description: 'open：Windows 登记的应用名、PATH 中可执行文件名或现有文件路径；focus/close：窗口标题或进程名的一部分' },
      pid: { type: 'number', description: 'focus/close：精确 PID；与 name 同时给出时两者都需匹配' },
      force: { type: 'boolean', description: 'close：true 时强制结束匹配到的唯一进程，不等待保存；默认 false 只发正常窗口关闭请求' },
      observe: { type: 'boolean', description: '是否附动作结果图，默认 true' },
    },
    output: receiptOutput,
    timeoutMs: 45000,
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      return await screenAppResult(args, exec)
    },
  })

  const baseTools = [
    shotTool, tileTool, controlsTool, actTool, clickTool, prepareTool, moveTool, dragTool, scrollTool,
    typeTool, keyTool, hotkeyTool, seqTool, appTool,
    streamStartTool, streamStopTool, streamFramesTool,
    modeTool,
    playbookListTool, playbookGetTool, playbookSaveTool, playbookNoteTool, playbookDeleteTool, playbookApplyTool,
  ]
  const wrappedTools = baseTools.map(withLookahead)
  return [createWhaleEngine({
    primitives: wrappedTools,
    onExecuted: (info) => {
      try { hooks.onWhaleExecuted?.(info) } catch (error) {
        ctx.logger?.warn?.(`[dsh-whale-eye] 记录桌面动作失败: ${error?.message ?? error}`)
      }
    },
  })]
}
