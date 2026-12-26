// 眼睛引擎：对外只暴露高层意图，内部把定位、滚动、移动、点击、输入、回执
// 组合成一条执行链。底层动作仍在 tools.js，只通过 advanced 应急入口可见。
import { ACTION_META } from './action-meta.js'
import { createWhaleTool, validateCommandArgs } from './dispatch.js'

export const INTENT_GROUPS = ['看', '操作', '流程', '高级']

export const INTENT_META = {
  observe: {
    group: '看',
    risk: '只读',
    summary: '看当前屏幕：截图为主，可带控件；tileIds 可放大局部',
  },
  click: {
    group: '操作',
    risk: '操作',
    summary: '点击；自动找目标、滚动露出、移鼠标、点击并回执',
  },
  type: {
    group: '操作',
    risk: '操作',
    summary: '输入文本；可以先把目标点聚焦',
  },
  key: {
    group: '操作',
    risk: '操作',
    summary: '按键；keys 一项是单键，多项是组合键',
  },
  scroll: {
    group: '操作',
    risk: '准备',
    summary: '在指定位置平滑滚动',
  },
  drag: {
    group: '操作',
    risk: '操作',
    summary: '从起点拖到终点',
  },
  app: {
    group: '操作',
    risk: '操作',
    summary: '应用级动作：list / open / focus / close；系统接口启动、切前台和关闭，带结果回执',
  },
  stream: {
    group: '流程',
    risk: '配置',
    summary: '连续采集：start / stop / frames / mode',
  },
  playbook: {
    group: '流程',
    risk: '存储',
    summary: 'playbook：list / get / save / note / delete / apply',
  },
  advanced: {
    group: '高级',
    risk: '应急',
    summary: '应急调用底层动作；不传 name 时列出底层动作',
  },
}

const TOOL_DESCRIPTION = [
  'dsh-whale-eye 执行引擎的唯一入口。用 action 选择高层意图，args 是该意图的参数对象；也可以把参数直接平铺在调用里（兼容，推荐用 args）。',
  '看：observe（截图；controls:true 附前台控件，desktopIcons:true 按准确显示名称+图标本体坐标列桌面图标，tileIds:["r2c2"] 放大局部）',
  '操作：click（可按 target:{text}/ref/坐标/desktopIcon:"微信"；桌面图标由系统枚举名称和本体中心，必要时切到桌面后默认双击，只在本次回执同步等 250ms，读到控件就返回，超时绝不后台补发；其余场景由插件找目标、滚到可见、移鼠标、点击、回执）、type（text 必填，可给 target/ref/坐标先聚焦）、key（keys 数组，单键或组合键）、scroll、drag、app（list 查可见窗口；open 按已登记名称/可执行名或路径启动；focus 切前台；close 默认正常关闭窗口，force:true 才强制结束唯一目标进程；均不靠图标或 OCR）',
  '流程：stream（op: start/stop/frames/mode）、playbook（op: list/get/save/note/delete/apply）',
  '高级：advanced（应急调用底层 screen_* 动作；正常桌面任务优先用上面的高层意图）',
  'help：查看完整参数；例如 whale({action:"help", args:{name:"click"}})',
  '规则：先看后操作；图片坐标用 imgX/imgY，屏幕坐标用 x/y；动作成功后回“已执行”，失败给原因；默认附动作结束后的结果图，observe:false 才跳过并关闭这次动作后的主动观察；回执带图时，那张图就是动作完成后的结果画面，可直接用于判断，不要仅为确认再截屏；只有 expect 失败或未确认、画面看不清，或需要 OCR/控件/放大细节时才 observe；动作后默认继续观察 10 秒，画面一有变化，插件就会立刻唤醒你并把变化瓦片送入下一步，不需要先等下一个动作（activeObserveMs=0 可关闭）；提供 expect 时启用异步下一步预测与验收；图片已随结果返回，不必再 read_image；动作型任务建议 reasoningEffort 开 low/medium。',
].join('\n')

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function pick(source, keys) {
  const out = {}
  for (const key of keys) {
    if (source[key] !== undefined) out[key] = source[key]
  }
  return out
}

function asResult(value) {
  if (typeof value === 'string') return { text: value }
  if (isObject(value)) {
    const out = { text: typeof value.text === 'string' ? value.text : '' }
    if (value.image) out.image = value.image
    return out
  }
  return { text: String(value ?? '') }
}

const FAILURE_TEXT = /(失败|未找到|未点击|未执行|未能|不支持|只能选一种|不完整|无法|没有可用|拒绝|路径不存在|参数不对|参数错误|不合法|未通过)/
const RECEIPT_IMAGE_GUIDANCE = '这张图就是动作完成后的结果画面，可直接用于判断；不要仅为确认再截屏。'

function looksFailed(text) {
  return FAILURE_TEXT.test(String(text ?? ''))
}

function firstNonEmptyLine(text) {
  return String(text ?? '').split('\n').map((line) => line.trim()).find(Boolean) ?? ''
}

function operationReceipt(label, result, expect) {
  // 桌面按名打开的同步回执本身就是“已点击/未点击 + 250ms 内窗口控件或明确未就绪”，不能再压成一行“已执行”。
  if (label === 'click' && result && typeof result === 'object' && result.desktopReceipt === true) return asResult(result)
  const base = asResult(result)
  const lines = base.text.split('\n')
  const firstVerified = base.text.includes('[验收] expect 通过')
  const coreText = lines
    .filter((line) => !line.startsWith('[异步预测]') && line !== '[验收] expect 通过')
    .join('\n')
  // 低层成功回执的首行固定以“已”开头；目标名、控件名里出现“失败/无法”等字样时不能误判。
  const coreFailed = !firstNonEmptyLine(base.text).startsWith('已') && looksFailed(coreText)
  const firstExpectFailed = /当前动作的 expect 未通过/.test(base.text) && !firstVerified
  const predictionFailed = /\[异步预测\].*(失败|未通过)/.test(base.text)
  if (coreFailed || firstExpectFailed) {
    return {
      ...base,
      text: `[${label}] 结果: 失败\n${base.text}`,
    }
  }
  // 正常成功首行只留“已执行”；只保留异步预测尾注和图片回退路径，图片和回执提示由 base 另行附带。
  const extra = lines.filter((line) => line.startsWith('[异步预测]') || line.startsWith('截图: ') || line.startsWith('动作后最终画面: '))
  if (expect) {
    let status
    if (predictionFailed) status = '已执行，后续预测步骤失败'
    else if (firstVerified) status = '已执行，expect 通过'
    else status = '已执行，验收状态未确认'
    return { ...base, text: [status, ...extra].join('\n') + (base.image ? `\n[回执] ${RECEIPT_IMAGE_GUIDANCE}` : '') }
  }
  return { ...base, text: ['已执行', ...extra].join('\n') + (base.image ? `\n[回执] ${RECEIPT_IMAGE_GUIDANCE}` : '') }
}

const TARGET_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    text: { type: 'string', required: true, description: '可见文字' },
  },
  description: '按可见文字识别目标',
}

const TARGET_OPTIONS = {
  reveal: { type: 'boolean', description: '目标不在当前画面时是否滚动查找；target 默认 true' },
  direction: { type: 'string', enum: ['up', 'down'], description: '查找方向，默认 down' },
  maxScrolls: { type: 'number', description: '最多滚动几次，默认 4，范围 0–10' },
}

const CLICK_OPTIONS = {
  button: { type: 'string', enum: ['left', 'right', 'middle'], description: '鼠标键，默认 left' },
  count: { type: 'number', description: '点击次数，默认 1；打开文件/文件夹用 2' },
  window: { type: 'string', description: '点击前先把标题包含这段文字的窗口切到前台' },
}

const OBSERVE_OPTIONS = {
  observe: { type: 'boolean', description: '动作后是否附结果图片，默认 true；传 false 才不附图并关闭这次动作后的主动观察；回执图就是动作后的结果画面' },
  purpose: { type: 'string', description: '可选：这一步要做什么' },
  expect: { type: 'object', description: '可选：成功验收条件；提供后启用异步下一步预测' },
}

const OBSERVE_OPTIONS_KEY_TYPE = {
  ...OBSERVE_OPTIONS,
  observe: {
    type: 'boolean',
    description: '是否附结果图片，默认 true；传 false 才不附图并关闭这次动作后的主动观察；需要动作后画面时保持默认，不要事后仅为确认再截屏',
  },
}

const TARGET_FIELDS = {
  x: { type: 'number', description: '屏幕物理像素 x' },
  y: { type: 'number', description: '屏幕物理像素 y' },
  imgX: { type: 'number', description: '最近一张截图的像素 x' },
  imgY: { type: 'number', description: '最近一张截图的像素 y' },
  ref: { type: 'string', description: '最近一次 observe({controls:true}) 返回的控件编号，如 U1' },
  target: TARGET_SCHEMA,
}

const EXPECT_DESCRIPTION = '期望成功时的验收条件；提供后启用异步下一步预测和结果验收'

function targetPrepare(args) {
  if (args.reveal === false) return undefined
  return {
    reveal: true,
    ...(args.direction !== undefined ? { direction: args.direction } : {}),
    ...(args.maxScrolls !== undefined ? { maxScrolls: args.maxScrolls } : {}),
  }
}

export function createWhaleEngine({ primitives, timeoutMs = 120000, onExecuted }) {
  const list = Array.from(primitives instanceof Map ? primitives.values() : primitives)
  const byName = new Map(list.map((primitive) => [primitive.name, primitive]))

  async function invoke(name, args, exec) {
    const primitive = byName.get(name)
    if (!primitive) return { text: `内部动作 ${name} 不存在` }
    const commandArgs = args ?? {}
    const errors = validateCommandArgs(primitive.parameters, commandArgs)
    if (errors.length > 0) {
      return { text: `内部动作 ${name} 参数不合法：\n- ${errors.join('\n- ')}` }
    }
    return await primitive.execute(commandArgs, exec)
  }

  function buildClickArgs(args) {
    const out = pick(args, ['x', 'y', 'imgX', 'imgY', 'ref', 'desktopIcon', 'button', 'count', 'window', 'observe', 'purpose', 'expect'])
    if (args.target !== undefined) {
      out.target = args.target
      const prepare = targetPrepare(args)
      if (prepare) out.prepare = prepare
    }
    return out
  }

  function hasFocus(args) {
    return ['x', 'y', 'imgX', 'imgY', 'ref', 'target'].some((key) => args[key] !== undefined)
  }

  const intents = [
    {
      name: 'observe',
      description: '看当前屏幕。默认截主屏并返回图片和坐标映射；controls=true 时同时附前台窗口的 UIA 控件列表（带 U 编号）；desktopIcons=true 时同时附 Windows 桌面图标的准确显示名称、本体矩形与中心（截图仍会返回），不依赖截图/OCR 猜名称，可以拿结果里的 desktopIcon 名称给 click 按名打开；tileIds 给一块或相邻几块时改取原生分辨率瓦片；ocr=true 时对 ocrRegion 做 OCR（不能和 tileIds 同时用）。用坐标操作前先看。',
      parameters: {
        controls: { type: 'boolean', description: '同时附上前台窗口的 UIA 控件列表（带 U 编号）' },
        desktopIcons: { type: 'boolean', description: '同时附上 Windows 桌面图标的准确显示名称、图标本体矩形和中心点；用名称选择 click({desktopIcon:"…"})，不要拿 D 编号当控件 U 编号' },
        tileIds: { type: 'array', items: { type: 'string' }, description: '瓦片 ID 数组，如 ["r2c2"]；空数组或省略为整屏' },
        maxDim: { type: 'number', description: '瓦片长边上限，默认 1400，范围 512–2048' },
        force: { type: 'boolean', description: '画面没变也强制重新截图' },
        ocr: { type: 'boolean', description: '对 ocrRegion 做 OCR；不能和 tileIds 同时用' },
        ocrRegion: {
          type: 'object',
          additionalProperties: false,
          properties: {
            imgX: { type: 'number', required: true, description: '截图像素 x' },
            imgY: { type: 'number', required: true, description: '截图像素 y' },
            width: { type: 'number', required: true, description: '截图区域宽度' },
            height: { type: 'number', required: true, description: '截图区域高度' },
          },
          description: 'OCR 区域；只收截图坐标',
        },
        maxOcrLines: { type: 'number', description: 'OCR 最多返回多少行，默认 40，范围 1–100' },
      },
      async execute(args, exec) {
        if (Array.isArray(args.tileIds) && args.tileIds.length > 0 && args.ocr === true) {
          return { text: '[observe] 失败：tileIds 不能和 ocr 同时使用' }
        }
        const useTiles = Array.isArray(args.tileIds) && args.tileIds.length > 0
        const main = useTiles
          ? await invoke('screen_tile', { ids: args.tileIds, ...pick(args, ['maxDim']) }, exec)
          : await invoke('screen_shot', pick(args, ['force', 'ocr', 'ocrRegion', 'maxOcrLines']), exec)
        const base = asResult(main)
        if (args.controls !== true && args.desktopIcons !== true) return main
        const sections = [base.text]
        if (args.controls === true) {
          const controls = asResult(await invoke('screen_controls', {}, exec))
          sections.push(`--- 前台控件 ---\n${controls.text}`)
        }
        if (args.desktopIcons === true) {
          const desktopIcons = asResult(await invoke('screen_controls', { desktopIcons: true }, exec))
          sections.push(`--- 桌面图标 ---\n${desktopIcons.text}`)
        }
        return { ...base, text: sections.join('\n\n') }
      },
    },
    {
      name: 'click',
      description: '点击。target 按可见文字找目标，默认找不到会滚动查找；ref 点最近一次 observe 返回的控件中心；desktopIcon 按 Windows 桌面图标的准确显示名称打开（插件枚举名称和图标本体中心，必要时切到桌面；默认双击，单击用 count:1）。只有 desktopIcon 走同步快速回执：本次调用最多在点击后等 250ms，读到目标窗口的控件前缀就一起返回，超时明确报未就绪，不后台补发控件也不启动主动变化观察；不要因为收到未就绪而立即重复双击，需要时用 observe({controls:true}) 重新读取。其他目标也可给截图/屏幕坐标。插件内部负责滚动露出、移动鼠标和点击；成功后回“已执行”，默认附动作结束后的结果图；画面有变化时由动作后的主动观察立刻唤醒下一步并送入变化瓦片；不需要图时传 observe:false。target、ref、desktopIcon 和坐标只能选一种。',
      parameters: {
        desktopIcon: { type: 'string', description: 'Windows 桌面图标的准确显示名称，如 "微信"；由系统枚举名称与图标本体中心。默认双击打开；点击后只同步等 250ms，读到控件随本次结果返回，否则不后台补发。与 target/ref/坐标/window 互斥' },
        ...TARGET_FIELDS,
        ...CLICK_OPTIONS,
        ...TARGET_OPTIONS,
        ...OBSERVE_OPTIONS,
      },
      async execute(args, exec) {
        const result = await invoke('screen_click', buildClickArgs(args), exec)
        return operationReceipt('click', result, args.expect)
      },
    },
    {
      name: 'type',
      description: '输入文本。没有目标时发给当前前台焦点。给了 target/ref/坐标时会先自动点击聚焦，确认聚焦点击没有失败后才输入；聚焦失败则停止，不输入。成功后回“已执行”，默认附动作后的结果图；不需要时传 observe:false，不要事后仅为确认再截屏。',
      parameters: {
        text: { type: 'string', required: true, description: '要输入的文本' },
        perCharDelayMs: { type: 'number', description: '逐字间隔毫秒，默认 0' },
        ...TARGET_FIELDS,
        ...TARGET_OPTIONS,
        ...OBSERVE_OPTIONS_KEY_TYPE,
      },
      async execute(args, exec) {
        if (hasFocus(args)) {
          const focusArgs = pick(args, ['x', 'y', 'imgX', 'imgY', 'ref', 'target'])
          if (args.target !== undefined) {
            const prepare = targetPrepare(args)
            if (prepare) focusArgs.prepare = prepare
          }
          focusArgs.observe = false
          const focus = await invoke('screen_click', focusArgs, exec)
          const focusResult = asResult(focus)
          if (!firstNonEmptyLine(focusResult.text).startsWith('已')) {
            return {
              ...focusResult,
              text: `[type] 结果: 失败（聚焦未完成，未输入文本）\n${focusResult.text}`,
            }
          }
        }
        const result = await invoke('screen_type', {
          ...pick(args, ['text', 'perCharDelayMs', 'purpose', 'expect']),
          ...(args.observe !== undefined ? { observe: args.observe } : {}),
        }, exec)
        return operationReceipt('type', result, args.expect)
      },
    },
    {
      name: 'key',
      description: '按键。keys 是键名数组：一项是单键，如 ["enter"]；多项是同时按下的组合键，如 ["ctrl","s"]。单键可用 count 重复；组合键不支持 count。成功后回“已执行”，默认附动作后的结果图；不需要时传 observe:false，不要事后仅为确认再截屏。',
      parameters: {
        keys: { type: 'array', required: true, items: { type: 'string' }, description: '键名数组，如 ["enter"] 或 ["ctrl","s"]' },
        count: { type: 'number', description: '单键的按击次数，默认 1' },
        ...OBSERVE_OPTIONS_KEY_TYPE,
      },
      async execute(args, exec) {
        if (!Array.isArray(args.keys) || args.keys.length === 0) return { text: '[key] 结果: 失败：keys 不能为空' }
        const observe = args.observe !== undefined ? { observe: args.observe } : {}
        let result
        if (args.keys.length === 1) {
          result = await invoke('screen_key', { key: args.keys[0], ...pick(args, ['count', 'purpose', 'expect']), ...observe }, exec)
        } else {
          if (args.count !== undefined && args.count !== 1) return { text: '[key] 结果: 失败：组合键不支持 count' }
          result = await invoke('screen_hotkey', { keys: args.keys, ...pick(args, ['purpose', 'expect']), ...observe }, exec)
        }
        return operationReceipt('key', result, args.expect)
      },
    },
    {
      name: 'scroll',
      description: '在指定位置平滑滚动。x/y 为屏幕坐标，imgX/imgY 为最近一张截图的坐标；deltaY 正数向下，120 为一格。',
      parameters: {
        x: { type: 'number', description: '屏幕物理像素 x' },
        y: { type: 'number', description: '屏幕物理像素 y' },
        imgX: { type: 'number', description: '最近一张截图的像素 x' },
        imgY: { type: 'number', description: '最近一张截图的像素 y' },
        deltaX: { type: 'number', description: '横向滚动量' },
        deltaY: { type: 'number', description: '纵向滚动量，正数向下，120 为一格' },
        ...OBSERVE_OPTIONS,
      },
      async execute(args, exec) {
        const result = await invoke('screen_scroll', pick(args, ['x', 'y', 'imgX', 'imgY', 'deltaX', 'deltaY', 'observe', 'purpose', 'expect']), exec)
        return operationReceipt('scroll', result, args.expect)
      },
    },
    {
      name: 'drag',
      description: '从起点拖到终点。坐标各给屏幕坐标或最近一张截图的坐标；插件内部处理平滑移动和拖动。',
      parameters: {
        fromX: { type: 'number', description: '起点屏幕 x' },
        fromY: { type: 'number', description: '起点屏幕 y' },
        fromImgX: { type: 'number', description: '起点截图 x' },
        fromImgY: { type: 'number', description: '起点截图 y' },
        toX: { type: 'number', description: '终点屏幕 x' },
        toY: { type: 'number', description: '终点屏幕 y' },
        toImgX: { type: 'number', description: '终点截图 x' },
        toImgY: { type: 'number', description: '终点截图 y' },
        button: { type: 'string', enum: ['left', 'right', 'middle'], description: '鼠标键，默认 left' },
        durationMs: { type: 'number', description: '拖动时长毫秒，默认 400' },
        ...OBSERVE_OPTIONS,
      },
      async execute(args, exec) {
        const result = await invoke('screen_drag', pick(args, ['fromX', 'fromY', 'fromImgX', 'fromImgY', 'toX', 'toY', 'toImgX', 'toImgY', 'button', 'durationMs', 'observe', 'purpose', 'expect']), exec)
        return operationReceipt('drag', result, args.expect)
      },
    },
    {
      name: 'app',
      description: '应用级操作，不靠图标、OCR 或任务管理器。op=list 只读列出可见应用窗口和 PID/进程；op=open 按 Windows 开始菜单登记的显示名、PATH 中的可执行文件名或现有文件路径启动，name 必填；op=focus 切到匹配的已有窗口；op=close 关闭唯一匹配窗口。聚焦/关闭用 name（标题或进程名一部分）或精确 pid，多个候选会返回列表要求缩小范围。open 在启动请求发出后只同步等 250ms 确认新窗口或前台切换，过期不后台补发。close 默认只发正常关闭请求并等 800ms，不强制结束；只有明确 force:true 才强制结束匹配到的唯一进程，不等保存确认。所有会改变窗口状态的操作先作废旧控件编号、旧截图映射和待投递瓦片，默认像其他动作一样在完成后取回执图并更新截图基准；游戏/应用内部是否加载完成仍需看回执或再 observe。',
      parameters: {
        op: { type: 'string', required: true, enum: ['list', 'open', 'focus', 'close'], description: '要执行的应用操作' },
        name: { type: 'string', description: 'open：如 "QQ音乐"、"notepad.exe" 或完整路径；focus/close：窗口标题或进程名的一部分，如 "QQMusic" 或 "字符映射表"' },
        pid: { type: 'number', description: 'focus/close：精确进程 PID；和 name 同给时两者都要匹配。open/list 不用' },
        force: { type: 'boolean', description: '只用于 close；true 强制结束唯一目标进程，不等保存；默认 false 只向窗口发正常关闭请求' },
        observe: { type: 'boolean', description: '是否附动作后的结果图，默认 true；传 false 只回文字' },
      },
      async execute(args, exec) {
        const result = await invoke('whale_app', pick(args, ['op', 'name', 'pid', 'force', 'observe']), exec)
        return asResult(result)
      },
    },
    {
      name: 'stream',
      description: '连续采集管理。op=start/stop/frames/mode。frames 用 n 取帧；没在采集时自动短采 1.5 秒后停止。mode 不带 mode 时只查询当前模式。',
      parameters: {
        op: { type: 'string', required: true, enum: ['start', 'stop', 'frames', 'mode'], description: '要执行的采集操作' },
        fps: { type: 'number', description: 'start 的帧率，默认 5' },
        bufferSize: { type: 'number', description: 'start 的缓冲帧数，默认 12' },
        threshold: { type: 'number', description: 'start 的变化阈值，默认 0.02' },
        n: { type: 'number', description: 'frames 取几帧，默认 9' },
        onlyChanged: { type: 'boolean', description: 'frames 只取有变化的帧' },
        full: { type: 'boolean', description: 'frames 额外返回最新一帧全图' },
        mode: { type: 'string', enum: ['default', 'continuous'], description: 'mode 要切换到的采集模式' },
      },
      async execute(args, exec) {
        if (args.op === 'start') return await invoke('screen_stream_start', pick(args, ['fps', 'bufferSize', 'threshold']), exec)
        if (args.op === 'stop') return await invoke('screen_stream_stop', {}, exec)
        if (args.op === 'frames') return await invoke('screen_stream_frames', pick(args, ['n', 'onlyChanged', 'full']), exec)
        if (args.op === 'mode') return await invoke('screen_mode', pick(args, ['mode']), exec)
        return { text: `[stream] 结果: 失败：未知 op ${args.op}` }
      },
    },
    {
      name: 'playbook',
      description: '程序性 playbook 的读写与应用。op=list/get/save/note/delete/apply；get/save/note/delete/apply 需要 name；save 需要 description、when、steps；apply 只执行 prep 低风险准备，不点击不输入。',
      parameters: {
        op: { type: 'string', required: true, enum: ['list', 'get', 'save', 'note', 'delete', 'apply'], description: 'playbook 操作' },
        name: { type: 'string', description: 'playbook 名称' },
        description: { type: 'string', description: 'save：一句话说明这条流程做什么' },
        when: { type: 'string', description: 'save：适用条件，写窗口、标题、文本、文件等可核对条件' },
        steps: { type: 'array', items: { type: 'string' }, description: 'save：最短步骤字符串数组' },
        expect: { type: 'array', items: { type: 'string' }, description: 'save：成功验收条件' },
        notes: { type: 'string', description: 'save：失败过的地方、边界或回退方式' },
        tags: { type: 'array', items: { type: 'string' }, description: 'save：标签' },
        prep: { type: 'array', items: { type: 'object', additionalProperties: true }, description: 'save：只允许 reveal/scroll/move 的低风险准备动作' },
        outcome: { type: 'string', enum: ['success', 'failure'], description: 'note：这次使用的结果' },
        observe: { type: 'boolean', description: 'apply：画面变化时是否附图，默认 true；传 false 才不附图并关闭 prep 后的主动观察' },
      },
      async execute(args, exec) {
        if (args.op === 'list') return await invoke('whale_playbook_list', {}, exec)
        if (args.op === 'get') return await invoke('whale_playbook_get', pick(args, ['name']), exec)
        if (args.op === 'save') return await invoke('whale_playbook_save', pick(args, ['name', 'description', 'when', 'steps', 'expect', 'notes', 'prep', 'tags']), exec)
        if (args.op === 'note') return await invoke('whale_playbook_note', pick(args, ['name', 'outcome']), exec)
        if (args.op === 'delete') return await invoke('whale_playbook_delete', pick(args, ['name']), exec)
        if (args.op === 'apply') return await invoke('whale_playbook_apply', pick(args, ['name', 'observe']), exec)
        return { text: `[playbook] 结果: 失败：未知 op ${args.op}` }
      },
    },
    {
      name: 'advanced',
      description: '应急底层动作。正常桌面任务优先用 observe/click/type/key/scroll/drag/app/stream/playbook。传 name 和 args 调内部底层动作；不传 name 时列出所有底层动作。',
      parameters: {
        name: { type: 'string', description: '底层动作名，如 screen_shot；不传则列出底层动作' },
        args: { type: 'object', additionalProperties: true, description: '底层动作的参数对象；也可以把底层参数直接平铺在 advanced 的 args 里' },
      },
      async execute(args, exec) {
        if (!args.name) {
          return {
            text: [
              '底层动作（通过 advanced 调用）：',
              ...list.map((primitive) => {
                const meta = ACTION_META[primitive.name]
                return `- ${primitive.name}：${meta?.summary ?? primitive.description?.split('。')[0] ?? '底层动作'}`
              }),
            ].join('\n'),
          }
        }
        if (args.args !== undefined && !isObject(args.args)) return { text: 'advanced: args.args 必须是对象' }
        const primitive = byName.get(args.name)
        if (!primitive) {
          return { text: `advanced: 未知底层动作 "${args.name}"；不带 name 调用 advanced 可查看列表。` }
        }
        const { name: _name, args: nested, ...flat } = args
        const primitiveArgs = { ...flat, ...(nested ?? {}) }
        return await invoke(args.name, primitiveArgs, exec)
      },
    },
  ]

  return createWhaleTool({
    commands: intents,
    meta: { ...ACTION_META, ...INTENT_META },
    groups: INTENT_GROUPS,
    hiddenCommands: list,
    description: TOOL_DESCRIPTION,
    timeoutMs,
    onExecuted,
  })
}
