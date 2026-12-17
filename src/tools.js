// 工具集：截图 + 动作 + 序列 + 连续截图。
import { defineTool } from './runtime.js'
import { grabScreen, grabScreenNative, grabFrameRgb, saveFramePng, pickCaptureSize, getCaptureBackendInfo } from './capture.js'
import { describeMapping } from './mapping.js'
import { clickAt, moveTo, dragFromTo, scrollAt, typeString, pressKeyName, hotkeyCombo } from './input.js'
import { windowHandleByTitle, focusWindow, screenMetrics } from './win32.js'
import { runSequence } from './seq.js'
import { startStream, stopStream, streamStatus, latestFrames, latestFramesRaw } from './stream.js'
import { composeGrid } from './grid.js'
import { getMode, setMode, listModes } from './mode.js'
import { readForegroundControls } from './uia.js'
import { formatForegroundControls } from './controls.js'

const text = { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] }

function pointParams(description) {
  return {
    x: { type: 'number', description: '屏幕物理像素 x' },
    y: { type: 'number', description: '屏幕物理像素 y' },
    imgX: { type: 'number', description: '截图像素 x（按最近一张截图的坐标）' },
    imgY: { type: 'number', description: '截图像素 y（按最近一张截图的坐标）' },
  }
}

export function createTools(ctx, config) {
  /** 最近一次截图/动作用的映射；给截图坐标换算用。不落盘，只取映射。 */
  let last = null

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

  const shotTool = defineTool({
    name: 'screen_shot',
    description: '截主屏一帧。默认等比缩到最多 1280x720（省 token）；默认模式下走四等分拼接（native=true），也可显式 native'
      + '（按 nativeScale 压缩：默认 1.5 → 1280×720，也可 2 → 960×540、3 → 640×360），图上坐标乘 scale 就是屏幕坐标。'
      + '读坐标按原图的绝对像素读；read_image 显示的缩略预览可能被压过，先按 原图宽/预览宽 换算回原图再乘 scale。'
      + '用坐标操作前必须看一眼这张图；放大看细节时先把放大图位置除回放大倍数。'
      + '本会话建议 reasoningEffort 开 low/medium：动作类任务开 high 会让每步先想很久，反而拖慢操作。',
    parameters: {
      force: { type: 'boolean', description: '画面没变也强制重新截图（默认复用未变的上一张）' },
      native: { type: 'boolean', description: '四等分截图拼成完整屏幕再压缩（默认按当前模式：default 开、continuous 关）' },
      nativeScale: { type: 'number', description: 'native 模式的压缩比：1.5=1280×720（默认）、2=960×540、3=640×360、1=1920×1080' },
    },
    output: text,
    timeoutMs: 60000,
    isConcurrencySafe: () => true,
    execute(args) {
      const native = args.native ?? getMode().native
      const shot = native
        ? grabScreenNative({ name: 'native', scale: args.nativeScale })
        : grabScreen({ name: 'shot', forceImage: Boolean(args.force) })
      last = shot
      const d = describeMapping(shot.mapping)
      const info = getCaptureBackendInfo()
      const backendNote = info.backend === 'gdi' && info.dxgiError ? `后端已回退 gdi（dxgi：${info.dxgiError}）` : ''
      return [
        `截图: ${shot.path}`,
        `图像: ${shot.imageW}x${shot.imageH}  屏幕: ${shot.screenW}x${shot.screenH}`,
        `缩放: scaleX=${shot.mapping.scaleX} scaleY=${shot.mapping.scaleY}`,
        `映射: ${d.formula.imageToScreen}`,
        shot.unchanged ? '（画面与上一张相同，复用文件）' : '',
        backendNote,
      ].filter(Boolean).join('\n')
    },
  })

  const controlsTool = defineTool({
    name: 'screen_controls',
    description: '读取当前前台窗口的 UI Automation 控件快照（只读，不改焦点）。截图看不清按钮文字、分不清相邻控件、或不确定焦点在哪个输入框时，用它补充语义；截图仍是主路径，不替代 screen_shot。'
      + '返回窗口标题、控件名和类型、屏幕物理像素矩形，以及是否可用/聚焦。每次都是新快照，不保留控件 ID；前台窗口切走就会读到另一个窗口。'
      + '自绘界面、游戏或未暴露无障碍的窗口可能读不到，这时继续用截图。',
    parameters: {
      maxElements: { type: 'number', description: '最多返回多少条控件，默认 120，范围 1–300' },
      maxDepth: { type: 'number', description: 'UI Automation 树最大深度，默认 10，范围 0–20（0 只看直接子控件）' },
    },
    output: text,
    timeoutMs: 15000,
    isConcurrencySafe: () => true,
    async execute(args) {
      return formatForegroundControls(await readForegroundControls(args))
    },
  })

  /** 连续模式：点后取一段帧拼网格，看到「过程」而不只是一张结果快照。 */
  async function observeContinuous() {
    const wasRunning = streamStatus().running
    const clickedAt = Date.now()
    const started = wasRunning ? null : startStream({ fps: 5, bufferSize: 30, native: false })
    try {
      await new Promise((r) => setTimeout(r, wasRunning ? config.observeDelayMs ?? 1000 : 1200))
      const all = latestFramesRaw({ n: 30 })
      // 只要点击之后的帧（别人已经在跑的缓冲里可能有点击前的画面）
      const after = all.frames.filter((f) => f.at >= clickedAt)
      const r = { ...all, frames: after.length ? after.slice(-9) : all.frames.slice(-1) }
      if (!r.frames.length) return null
      const grid = composeGrid(r.frames, { cols: 3 })
      const saved = saveFramePng(grid, 'click-observe')
      return {
        path: saved.path,
        width: grid.width,
        height: grid.height,
        frames: r.frames.length,
        changed: r.frames.filter((f) => f.changed).length,
        threshold: r.threshold,
      }
    } finally {
      // 只停自己起的流；别人已经在跑的流不碰
      if (started && !started.already) stopStream()
    }
  }

  const clickTool = defineTool({
    name: 'screen_click',
    description: '点击屏幕上的一个位置。坐标二选一：x/y（屏幕物理像素）或 imgX/imgY（最近一张截图的像素，插件自动换算）。'
      + '打开文件/文件夹/程序用双击（count=2），双击要落在图标主体（中心）上，点边缘或文字间隙可能不响应；'
      + '选中、切换、点按钮用单击（count=1）。'
      + '播放/提交/打开这类触发动作只点一次，点完先看反馈再决定要不要补；重复点击会误触"播放后才出现"的按钮（上一集/暂停/悬停控件）。'
      + '给了 window（窗口标题片段）会先把该窗口切到前台再点，避免点到被别的窗口盖住的位置。'
      + '点后自动观察（observe=false 可关）：连续模式给一张点后 1 秒的帧网格（看得见过程），默认模式给一张单帧截图（等 1 秒，没变再重截一次）。',
    parameters: {
      ...pointParams(),
      button: { type: 'string', enum: ['left', 'right', 'middle'], description: '鼠标键，默认 left' },
      count: { type: 'number', description: '点击次数，默认 1；打开文件/文件夹用 2' },
      window: { type: 'string', description: '点击前先把该窗口切到前台（标题片段）' },
      observe: { type: 'boolean', description: '点后自动观察，默认 true（连续模式给帧网格，默认模式给单帧截图）' },
    },
    output: text,
    timeoutMs: 60000,
    isConcurrencySafe: () => false,
    async execute(args) {
      if (args.window) {
        const w = windowHandleByTitle(args.window)
        if (!w) return `未找到窗口「${args.window}」，未点击`
        if (!focusWindow(w.handle ?? w)) return `窗口「${args.window}」没能切到前台，未点击（避免点到别的窗口）`
      }
      const { mapping } = ensureMapping()
      const p = clickAt(mapping, args, { button: args.button, count: args.count })
      let after = ''
      if (args.observe !== false) {
        if (getMode().observe === 'grid') {
          const ob = await observeContinuous()
          after = ob
            ? `\n点后过程: ${ob.path}（${ob.frames} 帧网格，${ob.changed}/${ob.frames} 帧有变化，阈值 ${(ob.threshold * 100).toFixed(0)}%）`
            : '\n点后过程: 没取到帧'
        } else {
          await new Promise((r) => setTimeout(r, config.observeDelayMs ?? 1000))
          let s = grabScreen({ name: 'after-click' })
          if (s.unchanged) {
            // 画面还没变（窗口在渲染/程序在启动），再等一会儿强制重截一次
            await new Promise((r) => setTimeout(r, 800))
            s = grabScreen({ name: 'after-click', forceImage: true })
          }
          after = `\n点后截图: ${s.path}（${s.imageW}x${s.imageH}）`
        }
      }
      return `已点击 (${p.x}, ${p.y})，来源=${p.source}${after}`
    },
  })

  const moveTool = defineTool({
    name: 'screen_move',
    description: '移动鼠标到指定位置（不点击）。坐标二选一：x/y 或 imgX/imgY。',
    parameters: { ...pointParams() },
    output: text,
    timeoutMs: 30000,
    isConcurrencySafe: () => false,
    execute(args) {
      const { mapping } = ensureMapping()
      const p = moveTo(mapping, args)
      return `鼠标已移到 (${p.x}, ${p.y})`
    },
  })

  const dragTool = defineTool({
    name: 'screen_drag',
    description: '从 from 拖到 to（from/to 各给 x/y 或 imgX/imgY）。',
    parameters: {
      fromX: { type: 'number' }, fromY: { type: 'number' }, fromImgX: { type: 'number' }, fromImgY: { type: 'number' },
      toX: { type: 'number' }, toY: { type: 'number' }, toImgX: { type: 'number' }, toImgY: { type: 'number' },
      button: { type: 'string', enum: ['left', 'right', 'middle'], description: '默认 left' },
      durationMs: { type: 'number', description: '拖动时长毫秒，默认 400' },
    },
    output: text,
    timeoutMs: 60000,
    isConcurrencySafe: () => false,
    execute(args) {
      const { mapping } = ensureMapping()
      const from = { x: args.fromX, y: args.fromY, imgX: args.fromImgX, imgY: args.fromImgY }
      const to = { x: args.toX, y: args.toY, imgX: args.toImgX, imgY: args.toImgY }
      const r = dragFromTo(mapping, from, to, { button: args.button, durationMs: args.durationMs })
      return `已拖拽 (${r.from.x}, ${r.from.y}) -> (${r.to.x}, ${r.to.y})`
    },
  })

  const scrollTool = defineTool({
    name: 'screen_scroll',
    description: '在指定位置滚动滚轮（x/y 或 imgX/imgY；deltaY 正数向下）。',
    parameters: {
      ...pointParams(),
      deltaY: { type: 'number', description: '纵向滚动量，正数向下，120 为一格' },
      deltaX: { type: 'number', description: '横向滚动量' },
    },
    output: text,
    timeoutMs: 30000,
    isConcurrencySafe: () => false,
    execute(args) {
      const { mapping } = ensureMapping()
      const p = scrollAt(mapping, args, { deltaY: args.deltaY, deltaX: args.deltaX })
      return `已在 (${p.x}, ${p.y}) 滚动`
    },
  })

  const typeTool = defineTool({
    name: 'screen_type',
    description: '输入文本（Unicode 注入，中文直接进，不依赖输入法）。先点目标输入框让它聚焦，再调这个；打字发给的是当前前台窗口。',
    parameters: {
      text: { type: 'string', required: true, description: '要输入的文本' },
      perCharDelayMs: { type: 'number', description: '逐字间隔毫秒，默认 0' },
    },
    output: text,
    timeoutMs: 120000,
    isConcurrencySafe: () => false,
    execute(args) {
      const r = typeString(args.text, { perCharDelayMs: args.perCharDelayMs })
      return `已输入 ${r.length} 个字符`
    },
  })

  const keyTool = defineTool({
    name: 'screen_key',
    description: '按一个键（如 enter/tab/esc/f5/ctrl）。按键发给当前前台窗口，先确认目标窗口在前台。',
    parameters: {
      key: { type: 'string', required: true, description: '键名' },
      count: { type: 'number', description: '按几次，默认 1' },
    },
    output: text,
    timeoutMs: 30000,
    isConcurrencySafe: () => false,
    execute(args) {
      pressKeyName(args.key, { count: args.count })
      return `已按键 ${args.key}`
    },
  })

  const hotkeyTool = defineTool({
    name: 'screen_hotkey',
    description: '按组合键，如 ["ctrl","s"]。组合键发给当前前台窗口，先确认目标窗口在前台。',
    parameters: {
      keys: { type: 'array', items: { type: 'string' }, required: true, description: '键名数组，按顺序按下' },
    },
    output: text,
    timeoutMs: 30000,
    isConcurrencySafe: () => false,
    execute(args) {
      hotkeyCombo(args.keys)
      return `已按组合键 ${args.keys.join('+')}`
    },
  })

  const seqTool = defineTool({
    name: 'screen_sequence',
    description: '一次调用按顺序执行多步（最多 24 步），步间不截图。步骤动作：click/drag/scroll/move/type/press/hotkey/wait。'
      + '步内 click 要双击就写 count:2；steps 里的 type 需要先有聚焦的输入框（前面加一步 click 输入框）。'
      + '序列不自动截图，跑完自己 screen_shot 验证；中间要有停顿就在 step 里写 wait。'
      + '任一步失败即停，报出第几步失败。',
    parameters: {
      steps: { type: 'array', required: true, description: '步骤数组，详见 schema' },
      stepDelayMs: { type: 'number', description: '步间等待毫秒，默认 30' },
    },
    output: text,
    timeoutMs: 120000,
    isConcurrencySafe: () => false,
    async execute(args) {
      if (!Array.isArray(args.steps) || args.steps.length === 0) throw new Error('steps 不能为空')
      if (args.steps.length > 24) throw new Error('最多 24 步')
      const { mapping } = ensureMapping()
      const result = await runSequence(mapping, args.steps, { stepDelayMs: args.stepDelayMs })
      if (!result.ok) {
        return `失败于第 ${result.failedAt + 1} 步：${result.error}（已完成 ${result.done} 步）`
      }
      return `序列完成：${result.done} 步`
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
    description: '查询或切换工作模式：default（四合一拼接，单帧最完整）、continuous（DXGI 整屏连续采集，点后给过程网格）。'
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

  return [
    shotTool, controlsTool, clickTool, moveTool, dragTool, scrollTool,
    typeTool, keyTool, hotkeyTool, seqTool,
    streamStartTool, streamStopTool, streamFramesTool,
    modeTool,
  ]
}
