/**
 * dsh-whale-eye —— 可投影、可连续操作的屏幕读取与操作插件。
 *
 * 眼睛：截图等比缩到 <=1280x720，返回精确的像素映射（截图像素 <-> 屏幕物理像素）；
 *       另有只读的前台窗口 UI Automation 控件快照，作为截图的语义补充。
 * 手：点击/拖动/输入/按键，接受屏幕坐标或截图像标，坐标可验证；
 *     动作序列一次调用跑完多步；连续截图 5fps 环形缓冲可随时取帧。
 */
import { z, hasHostRuntime } from './runtime.js'
import { createTools } from './tools.js'
import { screenMetrics } from './win32.js'
import { initShotDir, disposeCaptureBackend, getCaptureBackendInfo } from './capture.js'
import { stopStream } from './stream.js'
import { setMode, getMode } from './mode.js'
import { stopAllActiveObservers } from './active-observe.js'
import { createPlaybookStore, renderFastSkill, FAST_SKILL_NAME, FAST_SKILL_DESCRIPTION } from './playbooks.js'
import { createPlaybookMaintenanceTracker } from './playbook-maintenance.js'
import { normalizeConfig } from './config.js'

export const name = 'dsh-whale-eye'

export const inject = ['tools', 'attachments']

export const Config = hasHostRuntime
  ? z.object({
    shotDir: z.string().description('截图存哪里，默认系统临时目录下的 dsh-whale-eye/shots'),
    observeDelayMs: z.number().default(250).description('动作回执取结果图前等多久（毫秒，默认 250）；第一帧没看到变化时会再等 250 毫秒确认，默认回执总等待最多约 500 毫秒；也用于 expect 验收的稳定等待；传 observe:false 才跳过'),
    activeObserveMs: z.number().default(10000).description('动作后继续观察多少毫秒；发现变化立刻唤醒模型并注入变化瓦片/全屏图；默认 10000（开启）；设为 0 关闭'),
    activeObservePollMs: z.number().default(250).description('主动观察的取帧间隔（毫秒，默认 250）'),
    playbookDir: z.string().description('playbook 存哪里，默认 $DSH_HOME/whale-eye/playbooks（没有 DSH_HOME 时用 ~/.dsh/whale-eye/playbooks）'),
    playbookReminder: z.boolean().default(true).description('在 observe 和变化注入的结果里附带简短 playbook 提醒；不再按用户回合注入'),
    playbookMaintenanceReminder: z.boolean().default(true).description('本轮用鲸眼执行过实际桌面操作且自然停下时，通过独立的 turn-stopping steer 追加一次 playbook 维护提醒；不写进动作回执'),
    asyncLookahead: z.boolean().default(true).description('动作带有 expect 时，边执行边后台预测低风险下一步；预测会多花一次模型调用'),
    asyncLookaheadMaxSteps: z.number().default(4).description('一次工具调用最多连续执行多少步（含当前动作），防止预测链失控'),
    asyncLookaheadTimeoutMs: z.number().default(10000).description('后台预测超过多久就放弃，继续只返回当前动作'),
    asyncLookaheadNextSettleMs: z.number().default(300).description('每执行完一个预测动作后等多久再截图验收'),
    mode: z.string().default('default').description('工作模式：default 四合一拼接 / continuous DXGI 连续采集（点后给过程网格）；运行中可用 whale 的 action:"stream", args:{op:"mode"} 切换'),
  })
  : undefined

function resolveConfig(config) {
  const merged = normalizeConfig(config)
  merged.shotDir = initShotDir(merged.shotDir)
  return merged
}

export function apply(ctx, config) {
  const resolved = resolveConfig(config)
  const disposers = []
  const playbookStore = createPlaybookStore(resolved.playbookDir || undefined)
  const maintenanceTracker = createPlaybookMaintenanceTracker({
    enabled: resolved.playbookMaintenanceReminder !== false,
    logger: ctx.logger,
  })
  let skillRegistry = null
  let disposeSkill = null

  const registerFastSkill = () => {
    if (!skillRegistry) return
    try { disposeSkill?.() } catch { /* 刷新时忽略旧注册清理错误 */ }
    disposeSkill = null
    try {
      disposeSkill = skillRegistry.skills.register({
        name: FAST_SKILL_NAME,
        description: FAST_SKILL_DESCRIPTION,
        source: 'runtime',
        provider: 'dsh-whale-eye',
        content: renderFastSkill(playbookStore.list()),
      })
    } catch (error) {
      ctx.logger?.warn?.(`[dsh-whale-eye] could not register ${FAST_SKILL_NAME}: ${error?.message ?? error}`)
    }
  }

  try {
    if (typeof ctx.inject === 'function') {
      ctx.inject(['skills'], (skillCtx) => {
        skillRegistry = skillCtx
        registerFastSkill()
      })
    }
  } catch (error) {
    ctx.logger?.warn?.(`[dsh-whale-eye] skills service unavailable: ${error?.message ?? error}`)
  }

  try {
    setMode(resolved.mode)
  } catch (error) {
    ctx.logger?.warn?.(`[dsh-whale-eye] invalid mode "${resolved.mode}": ${error?.message ?? error}; using default`)
    setMode('default')
  }

  try {
    const metrics = screenMetrics()
    const size = pickSizeNote(metrics)
    const mode = getMode()
    ctx.logger?.info?.(`[dsh-whale-eye] ready: 主屏 ${metrics.primary.width}x${metrics.primary.height}${size}, mode=${mode.name}(${mode.label}) backend=${getCaptureBackendInfo().backend}, shots in ${resolved.shotDir}`)
  } catch (error) {
    ctx.logger?.warn?.(`[dsh-whale-eye] Win32 unavailable, tools will report the failure: ${error?.message ?? error}`)
  }

  if (typeof ctx.on === 'function') {
    try {
      const disposeMaintenance = ctx.on('agent/turn-stopping', async (payload) => {
        await maintenanceTracker.onTurnStopping(payload)
      })
      if (typeof disposeMaintenance === 'function') disposers.push(disposeMaintenance)
    } catch (error) {
      ctx.logger?.warn?.(`[dsh-whale-eye] could not register playbook maintenance reminder: ${error?.message ?? error}`)
    }
  }

  for (const tool of createTools(ctx, resolved, {
    playbookStore,
    onPlaybookChange: registerFastSkill,
    onWhaleExecuted: maintenanceTracker.observeWhaleCall,
    onPlaybookMaintained: maintenanceTracker.markPlaybookMaintained,
  })) {
    try {
      const dispose = ctx.tools.register(tool)
      if (typeof dispose === 'function') disposers.push(dispose)
    } catch (error) {
      ctx.logger?.warn?.(`[dsh-whale-eye] could not register ${tool.name}: ${error?.message ?? error}`)
    }
  }

  return () => {
    try { stopAllActiveObservers() } catch { /* 卸载时忽略 */ }
    try { disposeSkill?.() } catch { /* 卸载时忽略 */ }
    disposeSkill = null
    skillRegistry = null
    // 卸载时先把连续采集停掉，别留下一个还在抓屏的循环
    try {
      stopStream()
    } catch { /* 卸载时忽略 */ }
    for (const dispose of disposers.reverse()) {
      try {
        dispose()
      } catch { /* 卸载时忽略单个工具的清理错误 */ }
    }
    disposeCaptureBackend()
  }
}

function pickSizeNote(metrics) {
  try {
    const maxW = 1280
    const maxH = 720
    const scale = Math.max(metrics.primary.width / maxW, metrics.primary.height / maxH)
    if (scale <= 1) return '（截图不缩放）'
    const w = Math.round(metrics.primary.width / scale)
    const h = Math.round(metrics.primary.height / scale)
    return `，截图 ${w}x${h}（scale ${scale.toFixed(3)}）`
  } catch {
    return ''
  }
}
