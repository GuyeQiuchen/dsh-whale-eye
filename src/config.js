/**
 * 配置归一化：宿主配置、手工改配置或旧版配置里可能出现空串、NaN、越界值。
 * 所有数值在这里统一回落默认值并钳制到安全范围，避免 NaN 沿热路径扩散
 * （例如异步预测步数变成 NaN 会让步数上限失效）。
 */
export const DEFAULT_CONFIG = Object.freeze({
  shotDir: '',
  observeDelayMs: 250,
  activeObserveMs: 10000,
  activeObservePollMs: 250,
  playbookDir: '',
  playbookReminder: true,
  playbookMaintenanceReminder: true,
  asyncLookahead: true,
  asyncLookaheadMaxSteps: 4,
  asyncLookaheadTimeoutMs: 10000,
  asyncLookaheadNextSettleMs: 300,
  mode: 'default',
})

/** 空值（null / undefined / ''）和 NaN 回落默认值，其余转成有限数字。 */
export function finiteNumber(value, fallback) {
  if (value === null || value === undefined || value === '') return fallback
  if (typeof value === 'boolean') return fallback
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}

/** 取整并钳制到 [min, max]；非法值用 fallback。 */
export function clampInt(value, fallback, min, max) {
  const n = finiteNumber(value, fallback)
  return Math.max(min, Math.min(max, Math.round(n)))
}

/** 钳制到 [min, max]（不取整）；非法值用 fallback。 */
export function clampNumber(value, fallback, min, max) {
  const n = finiteNumber(value, fallback)
  return Math.max(min, Math.min(max, n))
}

export function normalizeConfig(config) {
  const source = config && typeof config === 'object' && !Array.isArray(config) ? config : {}
  const merged = { ...DEFAULT_CONFIG, ...source }
  return {
    ...merged,
    shotDir: typeof merged.shotDir === 'string' ? merged.shotDir : '',
    playbookDir: typeof merged.playbookDir === 'string' ? merged.playbookDir : '',
    mode: typeof merged.mode === 'string' ? merged.mode : DEFAULT_CONFIG.mode,
    playbookReminder: merged.playbookReminder !== false,
    playbookMaintenanceReminder: merged.playbookMaintenanceReminder !== false,
    asyncLookahead: merged.asyncLookahead !== false,
    observeDelayMs: clampInt(merged.observeDelayMs, DEFAULT_CONFIG.observeDelayMs, 0, 600000),
    activeObserveMs: clampInt(merged.activeObserveMs, DEFAULT_CONFIG.activeObserveMs, 0, 60000),
    activeObservePollMs: clampInt(merged.activeObservePollMs, DEFAULT_CONFIG.activeObservePollMs, 100, 60000),
    asyncLookaheadMaxSteps: clampInt(merged.asyncLookaheadMaxSteps, DEFAULT_CONFIG.asyncLookaheadMaxSteps, 1, 12),
    asyncLookaheadTimeoutMs: clampInt(merged.asyncLookaheadTimeoutMs, DEFAULT_CONFIG.asyncLookaheadTimeoutMs, 1000, 60000),
    asyncLookaheadNextSettleMs: clampInt(merged.asyncLookaheadNextSettleMs, DEFAULT_CONFIG.asyncLookaheadNextSettleMs, 0, 60000),
  }
}
