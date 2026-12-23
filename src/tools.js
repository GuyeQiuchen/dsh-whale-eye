// 工具集：截图 + 动作 + 序列 + 连续截图。
import { defineTool } from './runtime.js'
import { grabScreen, grabScreenNative, grabFrameRgb, saveFramePng, pickCaptureSize, getCaptureBackendInfo } from './capture.js'
import { describeMapping } from './mapping.js'
import { clickAt, moveTo, dragFromTo, scrollAt, typeString, pressKeyName, hotkeyCombo } from './input.js'
import { windowHandleByTitle, focusWindow, screenMetrics, foregroundWindow } from './win32.js'
import { runSequence } from './seq.js'
import { startStream, stopStream, streamStatus, latestFrames, latestFramesRaw } from './stream.js'
import { composeGrid } from './grid.js'
import { cropRgb, fitRgb } from './png.js'
import { buildTileGrid, selectTiles, formatTileIndex, makeCropMapping, changedTilesBetween } from './tiles.js'
import { startActiveObserver, createChangeMessage } from './active-observe.js'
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

function tryGrabFrameRgb() {
  try {
    return grabFrameRgb({ native: false })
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

export function createTools(ctx, config, hooks = {}) {
  /** 最近一次截图/动作用的映射；给截图坐标换算用。不落盘，只取映射。 */
  let last = null
  const playbookStore = hooks.playbookStore ?? createPlaybookStore(config.playbookDir || undefined)
  const notifyPlaybooksChanged = () => {
    try { hooks.onPlaybookChange?.() } catch (error) {
      ctx.logger?.warn?.(`[dsh-whale-eye] playbook skill 刷新失败: ${error?.message ?? error}`)
    }
  }
  const playbookHint = () => {
    if (config.playbookReminder === false) return ''
    try { return renderPlaybookHint(playbookStore.list()) } catch { return '' }
  }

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
    if (!entry) return { error: '还没有可用的控件表，请先调用 screen_controls' }
    const key = String(id ?? '').trim().toUpperCase()
    const ref = entry.refs.get(key)
    if (!ref) return { error: `找不到控件编号 ${key || '（空）'}；请用最近一次 screen_controls 的 U 编号` }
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
    const observer = activeObservers.get(agent)
    if (observer) {
      observer.stop()
      activeObservers.delete(agent)
    }
  }

  /**
   * 动作回执返回后，继续看屏 10 秒。窗口内的变化由插件主动排进下一次 pre-step，
   * 不更新 last（那张瓦片不是模型已经确认过的截图基准），避免旧 imgX 被误解释。
   */
  function startActiveObservation(exec, baseline, actionName, windowStartedAt = Date.now()) {
    const agent = exec?.agent
    const totalMs = Math.max(0, Math.min(60000, Number(config.activeObserveMs ?? 10000) || 0))
    const elapsedMs = Math.max(0, Date.now() - (Number(windowStartedAt) || Date.now()))
    const durationMs = Math.min(totalMs, totalMs - elapsedMs)
    if (!agent || typeof agent.inject !== 'function' || !baseline || durationMs <= 0) return
    stopActiveObservation(agent)
    let pendingId = null

    const observer = startActiveObserver({
      baseline,
      durationMs,
      pollMs: Math.max(100, Number(config.activeObservePollMs ?? 500) || 500),
      capture: () => tryGrabFrameRgb(),
      onChange: async ({ previous, frame, elapsedMs }) => {
        if (exec.signal?.aborted) return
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
        const text = [
          `[dsh-whale-eye 主动变化注入] 动作 ${actionName} 后约 ${(elapsedMs / 1000).toFixed(1)}s 检测到屏幕变化。`,
          `${label}${shot.fitted?.scale > 1 ? `，图 ${shot.fitted.image.width}x${shot.fitted.image.height}（原生裁剪放大 ${shot.fitted.scale.toFixed(2)}x）` : ''}。`,
          shot.saved?.path ? `文件: ${shot.saved.path}` : '',
          '这是变化局部，不是新的全屏截图基准；继续操作请用 x/y 屏幕坐标，或先 screen_shot/screen_tile 再用 imgX/imgY。',
          playbookHint(),
        ].filter(Boolean).join('\n')
        const message = createChangeMessage(text, image)

        // 同一观察窗口里，如果上一条注入还没被模型领走，就替换成最新画面，避免堆一串旧图。
        try {
          if (pendingId) agent.inbox?.remove?.(pendingId)
          agent.inject(message)
          pendingId = message.id
        } catch (error) {
          ctx.logger?.warn?.(`[dsh-whale-eye] 主动变化注入失败: ${error?.message ?? error}`)
        }
      },
    })
    activeObservers.set(agent, observer)
  }

  /** 动作后的回执：备选模式（fallback/default）给一张单帧，连续模式给一张帧网格；画面没变时不附图。 */
  async function observeAction(exec, beforeFrame, actionName, windowStartedAt = Date.now()) {
    if (getMode().observe === 'grid') {
      const ob = await observeContinuous(actionName)
      if (!ob) return { text: '\n动作后过程: 没取到帧', image: null }
      if (ob.lastFrame) startActiveObservation(exec, ob.lastFrame, actionName, windowStartedAt)
      const changed = beforeFrame && ob.lastFrame ? framesChanged(beforeFrame, ob.lastFrame) : true
      if (!changed) return { text: '\n动作后过程: 画面没有变化', image: null }
      const image = await attachPng(exec, ob.path, actionName)
      return {
        text: `\n动作后过程: ${ob.path}（${ob.frames} 帧网格，${ob.changed}/${ob.frames} 帧有变化，阈值 ${(ob.threshold * 100).toFixed(0)}%）`,
        image,
      }
    }

    await sleep(Math.max(0, Number(config.observeDelayMs ?? 1000)))
    let after = tryGrabFrameRgb()
    let changed = !beforeFrame || !after || framesChanged(beforeFrame, after)
    if (after && beforeFrame && !changed) {
      // 有些窗口重绘/加载比初始等待慢；没看到变化再确认一次，仍然没变就不附图。
      await sleep(800)
      const retry = tryGrabFrameRgb()
      if (retry && framesChanged(beforeFrame, retry)) {
        after = retry
        changed = true
      } else if (retry) {
        after = retry
      }
    }
    if (!after) return { text: '\n动作后画面: 没取到帧', image: null }
    startActiveObservation(exec, after, actionName, windowStartedAt)
    if (!changed) return { text: '\n动作后画面: 没有变化', image: null }
    const savedPng = saveFramePng(after, `after-${actionName}`)
    // 这张图已经成为模型刚看到的最新整屏图，后续的 imgX/imgY 以它为准。
    last = { mapping: after.mapping, screenW: after.screenW, screenH: after.screenH }
    const image = await attachPng(exec, savedPng.path, `after-${actionName}`)
    return {
      text: `\n动作后截图: ${savedPng.path}（${after.width}x${after.height}）`,
      image,
    }
  }

  function receiptResult(actionText, receipt) {
    const out = { text: actionText + (receipt?.text ?? '') }
    if (receipt?.image) out.image = receipt.image
    return out
  }

  const shotTool = defineTool({
    name: 'screen_shot',
    description: '截主屏一帧，并把截图直接作为图片附在结果里（当前模型路由不支持图片输入时，只回文件路径）。默认等比缩到最多 1280x720（省 token）；'
      + '是否四等分拼接由当前模式决定：fallback/default（当前默认）走四等分拼接（native=true），continuous 直接缩放当前帧；也可显式 native:true/false。native 模式按 nativeScale 压缩（默认 1.5 → 1280×720，也可 2 → 960×540、3 → 640×360），'
      + '图上坐标乘 scale 就是屏幕坐标。读坐标按原图的绝对像素读；如果图片预览被压过，先按 原图宽/预览宽 换算回原图再乘 scale。'
      + '用坐标操作前必须看一眼这张图；放大看细节时先把放大图位置除回放大倍数。'
      + '传 ocr:true 时必须同时给 ocrRegion（当前截图的 imgX/imgY/width/height，只识别这一块）；插件自动换算到原生分辨率、裁剪并按需放大，返回这块区域的 OCR 文字（编号、中心点、矩形，屏幕坐标）。文字是图片的加强，不读取控件；控件读取用 screen_controls。'
      + '结果默认带瓦片索引；720p 全图看不清局部时，用 screen_tile({ids:[...]}) 取原生分辨率放大块。'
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
          '后续 screen_click 的 imgX/imgY 以这张瓦片图为准；需要更大范围/更清楚时再取相邻块。',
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
      + '自绘界面、游戏或未暴露无障碍的窗口可能读不到，这时继续用截图。',
    parameters: {
      maxElements: { type: 'number', description: '最多返回多少条控件，默认 300，范围 1–300' },
      maxDepth: { type: 'number', description: 'UI Automation 树最大深度，默认 20，范围 0–20（0 只看直接子控件）' },
    },
    output: text,
    timeoutMs: 15000,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const payload = await readForegroundControls(args)
      rememberControlRefs(exec, payload.ok ? buildControlRefs(payload.controls) : new Map(), payload.ok ? payload.window?.title : null)
      return formatForegroundControls(payload)
    },
  })

  const actTool = defineTool({
    name: 'screen_act',
    description: '按控件执行一批 UI Automation 动作（不改动前先读控件用 screen_controls；截图仍是主路径）。'
      + '一次传一组步骤，按顺序执行，中间不打断；结束后返回一张「过程图」，把起始、各步变化和结束/停住的画面拼成网格，格序写在结果里，并直接把这张图作为图片附在结果里（当前模型路由不支持图片输入时只回路径）。'
      + '失败时停在第几步，返回失败控件路径、当前聚焦控件和一张前台截图，你看到画面后用 screen_controls 重新定位，再继续剩余步骤。'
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

      // 自己起一段连续采集；失败或成功后都用它挑过程帧。已经有人在跑的流不碰。
      const wasRunning = streamStatus().running
      let ownStream = null
      if (!wasRunning) {
        try {
          ownStream = startStream({ fps: 8, bufferSize: 36, native: false, idleMs: 120000 })
        } catch {
          ownStream = null
        }
      }
      let startFrame = null
      try {
        const frame = grabFrameRgb({ native: false })
        if (frame && Number.isFinite(frame.width)) startFrame = { ...frame, at: Date.now() }
      } catch {
        // 起始帧只是兜底；取不到就只用流里的帧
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
            result.screenshot = `（截图失败：${error?.message || error}；用 screen_shot 看当前画面）`
          }
        }
        // 给流留一点时间收下最后一个状态
        await new Promise((resolve) => setTimeout(resolve, 250))
        const all = latestFramesRaw({ n: 36 })
        frames = Array.isArray(all.frames) ? all.frames : []
        if (startFrame) frames = [startFrame, ...frames]
      } finally {
        if (ownStream && !ownStream.already) stopStream()
      }

      if (!result) return { text: '控件操作没有返回结果' }

      let process = ''
      let processPath = null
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
      } else {
        process = '\n过程图: 没取到连续帧'
      }

      let image = null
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
      const textOut = `${formatControlActResult(result)}${process}`
      const baseline = frames.length ? frames[frames.length - 1] : null
      if (baseline) startActiveObservation(exec, baseline, 'control-act', startedAt)
      return image ? { text: textOut, image } : { text: textOut }
    },
  })

  /** 连续模式：动作后取一段帧拼网格，看到「过程」而不只是一张结果快照。 */
  async function observeContinuous(actionName = 'click-observe') {
    const wasRunning = streamStatus().running
    const clickedAt = Date.now()
    const started = wasRunning ? null : startStream({ fps: 5, bufferSize: 30, native: false })
    try {
      await new Promise((r) => setTimeout(r, wasRunning ? config.observeDelayMs ?? 1000 : 1200))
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

  const clickTool = defineTool({
    name: 'screen_click',
    description: '点击屏幕上的一个位置。可先 screen_controls 拿到控件编号，再用 ref（如 U1）点击它的中心；也可以直接给坐标，x/y（屏幕物理像素）或 imgX/imgY（最近一张截图的像素，插件自动换算），ref 与坐标只能选一种。'
      + '打开文件/文件夹/程序用双击（count=2），双击要落在图标主体（中心）上，点边缘或文字间隙可能不响应；'
      + '选中、切换、点按钮用单击（count=1）。'
      + '播放/提交/打开这类触发动作只点一次，点完先看反馈再决定要不要补；重复点击会误触"播放后才出现"的按钮（上一集/暂停/悬停控件）。'
      + '给了 window（窗口标题片段）会先把该窗口切到前台再点，避免点到被别的窗口盖住的位置。'
      + '点后自动回执（observe=false 可关）：备选模式（fallback/default，当前默认）附一张单帧图片，连续模式附一张点后帧网格图片；图片直接随结果返回，不用再调 read_image。画面没变只回文字。',
    parameters: {
      ...pointParams(),
      ref: { type: 'string', description: '最近一次 screen_controls 的控件编号，如 U1；按控件中心点击，和 x/y/imgX/imgY 只能选一种' },
      button: { type: 'string', enum: ['left', 'right', 'middle'], description: '鼠标键，默认 left' },
      count: { type: 'number', description: '点击次数，默认 1；打开文件/文件夹用 2' },
      window: { type: 'string', description: '点击前先把该窗口切到前台（标题片段）' },
      observe: { type: 'boolean', description: '点后自动回执，默认 true（连续模式给帧网格，备选模式给单帧图片）' },
    },
    output: receiptOutput,
    timeoutMs: 60000,
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const startedAt = Date.now()
      if (args.window) {
        const w = windowHandleByTitle(args.window)
        if (!w) return { text: `未找到窗口「${args.window}」，未点击` }
        if (!focusWindow(w.handle ?? w)) return { text: `窗口「${args.window}」没能切到前台，未点击（避免点到别的窗口）` }
      }
      let clickArgs = args
      let refNote = ''
      if (args.ref !== undefined) {
        if (['x', 'y', 'imgX', 'imgY'].some((key) => args[key] !== undefined)) {
          return { text: 'ref 和 x/y/imgX/imgY 只能选一种，未点击' }
        }
        const resolved = resolveControlRef(exec, args.ref)
        if (resolved.error) return { text: resolved.error }
        const current = foregroundWindow()
        const currentTitle = current?.title ?? null
        if (resolved.entry.windowTitle && currentTitle !== null && resolved.entry.windowTitle !== currentTitle) {
          return { text: `控件编号 ${resolved.ref.id} 来自窗口「${resolved.entry.windowTitle}」，当前前台是「${currentTitle}」，画面可能已变；请重新 screen_controls，未点击` }
        }
        const { x, y } = resolved.ref
        clickArgs = { ...args, x, y, imgX: undefined, imgY: undefined }
        const name = resolved.ref.name ? ` "${resolved.ref.name}"` : ''
        refNote = `（${resolved.ref.id}：${resolved.ref.type}${name}，中心 (${x}, ${y})）`
      }
      const { mapping } = ensureMapping()
      const before = args.observe === false ? null : tryGrabFrameRgb()
      const p = clickAt(mapping, clickArgs, { button: args.button, count: args.count })
      if (args.observe === false) return { text: `已点击 (${p.x}, ${p.y})，来源=${p.source}${refNote}` }
      const receipt = await observeAction(exec, before, 'click', startedAt)
      return receiptResult(`已点击 (${p.x}, ${p.y})，来源=${p.source}${refNote}`, receipt)
    },
  })

  const moveTool = defineTool({
    name: 'screen_move',
    description: '移动鼠标到指定位置（不点击），动作后默认附一张画面回执（observe=false 可关）。坐标二选一：x/y 或 imgX/imgY。',
    parameters: {
      ...pointParams(),
      observe: { type: 'boolean', description: '动作后附画面回执，默认 true' },
    },
    output: receiptOutput,
    timeoutMs: 30000,
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const startedAt = Date.now()
      const { mapping } = ensureMapping()
      const before = args.observe === false ? null : tryGrabFrameRgb()
      const p = moveTo(mapping, args)
      if (args.observe === false) return { text: `鼠标已移到 (${p.x}, ${p.y})` }
      const receipt = await observeAction(exec, before, 'move', startedAt)
      return receiptResult(`鼠标已移到 (${p.x}, ${p.y})`, receipt)
    },
  })

  const dragTool = defineTool({
    name: 'screen_drag',
    description: '从 from 拖到 to（from/to 各给 x/y 或 imgX/imgY），动作后默认附一张画面回执（observe=false 可关）。',
    parameters: {
      fromX: { type: 'number' }, fromY: { type: 'number' }, fromImgX: { type: 'number' }, fromImgY: { type: 'number' },
      toX: { type: 'number' }, toY: { type: 'number' }, toImgX: { type: 'number' }, toImgY: { type: 'number' },
      button: { type: 'string', enum: ['left', 'right', 'middle'], description: '默认 left' },
      durationMs: { type: 'number', description: '拖动时长毫秒，默认 400' },
      observe: { type: 'boolean', description: '动作后附画面回执，默认 true' },
    },
    output: receiptOutput,
    timeoutMs: 60000,
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const startedAt = Date.now()
      const { mapping } = ensureMapping()
      const from = { x: args.fromX, y: args.fromY, imgX: args.fromImgX, imgY: args.fromImgY }
      const to = { x: args.toX, y: args.toY, imgX: args.toImgX, imgY: args.toImgY }
      const before = args.observe === false ? null : tryGrabFrameRgb()
      const r = dragFromTo(mapping, from, to, { button: args.button, durationMs: args.durationMs })
      const textOut = `已拖拽 (${r.from.x}, ${r.from.y}) -> (${r.to.x}, ${r.to.y})`
      if (args.observe === false) return { text: textOut }
      const receipt = await observeAction(exec, before, 'drag', startedAt)
      return receiptResult(textOut, receipt)
    },
  })

  const scrollTool = defineTool({
    name: 'screen_scroll',
    description: '在指定位置滚动滚轮（x/y 或 imgX/imgY；deltaY 正数向下），动作后默认附一张画面回执（observe=false 可关）。',
    parameters: {
      ...pointParams(),
      deltaY: { type: 'number', description: '纵向滚动量，正数向下，120 为一格' },
      deltaX: { type: 'number', description: '横向滚动量' },
      observe: { type: 'boolean', description: '动作后附画面回执，默认 true' },
    },
    output: receiptOutput,
    timeoutMs: 30000,
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const startedAt = Date.now()
      const { mapping } = ensureMapping()
      const before = args.observe === false ? null : tryGrabFrameRgb()
      const p = scrollAt(mapping, args, { deltaY: args.deltaY, deltaX: args.deltaX })
      const textOut = `已在 (${p.x}, ${p.y}) 滚动`
      if (args.observe === false) return { text: textOut }
      const receipt = await observeAction(exec, before, 'scroll', startedAt)
      return receiptResult(textOut, receipt)
    },
  })

  const typeTool = defineTool({
    name: 'screen_type',
    description: '输入文本（Unicode 注入，中文直接进，不依赖输入法）。先点目标输入框让它聚焦，再调这个；打字发给的是当前前台窗口。动作后默认附一张画面回执（observe=false 可关）。',
    parameters: {
      text: { type: 'string', required: true, description: '要输入的文本' },
      perCharDelayMs: { type: 'number', description: '逐字间隔毫秒，默认 0' },
      observe: { type: 'boolean', description: '动作后附画面回执，默认 true' },
    },
    output: receiptOutput,
    timeoutMs: 120000,
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const startedAt = Date.now()
      const before = args.observe === false ? null : tryGrabFrameRgb()
      const r = typeString(args.text, { perCharDelayMs: args.perCharDelayMs })
      const textOut = `已输入 ${r.length} 个字符`
      if (args.observe === false) return { text: textOut }
      const receipt = await observeAction(exec, before, 'type', startedAt)
      return receiptResult(textOut, receipt)
    },
  })

  const keyTool = defineTool({
    name: 'screen_key',
    description: '按一个键（如 enter/tab/esc/f5/ctrl）。按键发给当前前台窗口，先确认目标窗口在前台。动作后默认附一张画面回执（observe=false 可关）。',
    parameters: {
      key: { type: 'string', required: true, description: '键名' },
      count: { type: 'number', description: '按几次，默认 1' },
      observe: { type: 'boolean', description: '动作后附画面回执，默认 true' },
    },
    output: receiptOutput,
    timeoutMs: 30000,
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const startedAt = Date.now()
      const before = args.observe === false ? null : tryGrabFrameRgb()
      pressKeyName(args.key, { count: args.count })
      const textOut = `已按键 ${args.key}`
      if (args.observe === false) return { text: textOut }
      const receipt = await observeAction(exec, before, 'key', startedAt)
      return receiptResult(textOut, receipt)
    },
  })

  const hotkeyTool = defineTool({
    name: 'screen_hotkey',
    description: '按组合键，如 ["ctrl","s"]。组合键发给当前前台窗口，先确认目标窗口在前台。动作后默认附一张画面回执（observe=false 可关）。',
    parameters: {
      keys: { type: 'array', items: { type: 'string' }, required: true, description: '键名数组，按顺序按下' },
      observe: { type: 'boolean', description: '动作后附画面回执，默认 true' },
    },
    output: receiptOutput,
    timeoutMs: 30000,
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const startedAt = Date.now()
      const before = args.observe === false ? null : tryGrabFrameRgb()
      hotkeyCombo(args.keys)
      const textOut = `已按组合键 ${args.keys.join('+')}`
      if (args.observe === false) return { text: textOut }
      const receipt = await observeAction(exec, before, 'hotkey', startedAt)
      return receiptResult(textOut, receipt)
    },
  })

  const seqTool = defineTool({
    name: 'screen_sequence',
    description: '一次调用按顺序执行多步（最多 24 步），步间不截图。步骤动作：click/drag/scroll/move/type/press/hotkey/wait。'
      + '步内 click 要双击就写 count:2；steps 里的 type 需要先有聚焦的输入框（前面加一步 click 输入框）。'
      + '跑完默认自动附一张画面回执（observe=false 可关），不用再自己 screen_shot 验证；中间要有停顿就在 step 里写 wait。'
      + '任一步失败即停，报出第几步失败；失败时也会附回执，方便看到停在哪里。',
    parameters: {
      steps: { type: 'array', required: true, description: '步骤数组，详见 schema' },
      stepDelayMs: { type: 'number', description: '步间等待毫秒，默认 30' },
      observe: { type: 'boolean', description: '跑完附画面回执，默认 true' },
    },
    output: receiptOutput,
    timeoutMs: 120000,
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const startedAt = Date.now()
      if (!Array.isArray(args.steps) || args.steps.length === 0) throw new Error('steps 不能为空')
      if (args.steps.length > 24) throw new Error('最多 24 步')
      const { mapping } = ensureMapping()
      const before = args.observe === false ? null : tryGrabFrameRgb()
      const result = await runSequence(mapping, args.steps, { stepDelayMs: args.stepDelayMs })
      const textOut = result.ok
        ? `序列完成：${result.done} 步`
        : `失败于第 ${result.failedAt + 1} 步：${result.error}（已完成 ${result.done} 步）`
      if (args.observe === false) return { text: textOut }
      const receipt = await observeAction(exec, before, 'sequence', startedAt)
      return receiptResult(textOut, receipt)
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

  const playbookSummary = (item) => `${item.name}（成功 ${item.successCount ?? 0} / 失败 ${item.failureCount ?? 0}）：${item.description} 适用：${item.when}`

  const playbookListTool = defineTool({
    name: 'whale_playbook_list',
    description: '查看 dsh-whale-eye 已记住的程序性 playbook 摘要。重复桌面任务开始前先看一眼；有匹配的再用 whale_playbook_get 读完整步骤。',
    parameters: {},
    output: text,
    timeoutMs: 10000,
    isConcurrencySafe: () => true,
    execute() {
      try {
        const items = playbookStore.list()
        if (items.length === 0) return '还没有 playbook。先做任务，成功后用 whale_playbook_save 保存可复用的最短流程。'
        return items.map(playbookSummary).join('\n') + '\n用 whale_playbook_get({name}) 读取完整步骤。'
      } catch (error) {
        return `读取 playbook 失败: ${error?.message ?? error}`
      }
    },
  })

  const playbookGetTool = defineTool({
    name: 'whale_playbook_get',
    description: '读取一条 playbook 的完整内容（when、steps、expect、notes 和使用统计）。复用前先读；不要只看摘要就执行。',
    parameters: {
      name: { type: 'string', required: true, description: 'playbook 名称，如 save-image' },
    },
    output: text,
    timeoutMs: 10000,
    isConcurrencySafe: () => true,
    execute(args) {
      try {
        const item = playbookStore.get(args.name)
        if (!item) return `没有 playbook ${args.name}。用 whale_playbook_list 看已保存的名称。`
        return JSON.stringify(item, null, 2)
      } catch (error) {
        return `读取 playbook 失败: ${error?.message ?? error}`
      }
    },
  })

  const playbookSaveTool = defineTool({
    name: 'whale_playbook_save',
    description: '新增或更新一条 playbook：把一次成功的桌面流程压成最短步骤。必须写清 when（什么时候适用）、steps（动作，不写绝对坐标）、expect（怎么确认成功）；成功后插件会刷新 whale-eye-fast skill。',
    parameters: {
      name: { type: 'string', required: true, description: '小写字母/数字/短横线，如 save-image' },
      description: { type: 'string', required: true, description: '一句话说明这条流程做什么（最多 160 字）' },
      when: { type: 'string', required: true, description: '适用条件：窗口、标题、文本、文件状态等可核对的前置条件' },
      steps: { type: 'array', required: true, description: '最短动作步骤，字符串数组；用语义目标，不要记绝对坐标' },
      expect: { type: 'array', description: '成功验收条件，字符串数组' },
      notes: { type: 'string', description: '失败过的地方、边界或回退方式' },
      tags: { type: 'array', description: '标签，字符串数组' },
    },
    output: text,
    timeoutMs: 10000,
    isConcurrencySafe: () => false,
    execute(args) {
      try {
        const item = playbookStore.save(args)
        notifyPlaybooksChanged()
        return `已保存 playbook ${item.name}（rev ${item.revision}）。whale-eye-fast skill 已刷新；需要最新内容时重新加载它或用 whale_playbook_get 读取。`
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
    execute(args) {
      try {
        const item = playbookStore.note(args.name, args.outcome)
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
    execute(args) {
      try {
        const removed = playbookStore.remove(args.name)
        if (!removed) return `没有 playbook ${args.name}，未删除。`
        notifyPlaybooksChanged()
        return `已删除 playbook ${args.name}，whale-eye-fast skill 已刷新。`
      } catch (error) {
        return `删除 playbook 失败: ${error?.message ?? error}`
      }
    },
  })

  return [
    shotTool, tileTool, controlsTool, actTool, clickTool, moveTool, dragTool, scrollTool,
    typeTool, keyTool, hotkeyTool, seqTool,
    streamStartTool, streamStopTool, streamFramesTool,
    modeTool,
    playbookListTool, playbookGetTool, playbookSaveTool, playbookNoteTool, playbookDeleteTool,
  ]
}
