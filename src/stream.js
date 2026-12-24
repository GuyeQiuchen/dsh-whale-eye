/**
 * 连续采集：固定节奏抓帧进内存环形缓冲，取帧时才编码 PNG 落盘。
 *
 * 帧只留在内存里（1280x720 RGB 每帧约 2.7MB），不每帧编码 —— 这是能把帧率从 10fps
 * 提到 30fps+ 的关键。取帧（screen_stream_frames）时才做 PNG 编码，只编被取的那几帧。
 *
 * 采集节奏用自适应 setTimeout（不是 setInterval）：抓一帧耗时超过周期时，下一帧立刻开始，
 * 不会像 setInterval 那样堆积任务。
 */
import { grabFrameRgb, saveFramePng } from './capture.js'
import { makeThumb, diffThumbs } from './grid.js'
import { clampInt, clampNumber } from './config.js'

const DEFAULTS = { fps: 5, bufferSize: 12, threshold: 0.02, idleMs: 60000 }
// 缓冲上限同时受帧数和内存约束（单帧按 1280×720×3 ≈ 2.7MB 估，总内存不超过 96MB）
const MAX_BUFFER_BYTES = 96 * 1024 * 1024
const FRAME_BYTES = 1280 * 720 * 3
const MAX_BUFFER_BY_BYTES = Math.floor(MAX_BUFFER_BYTES / FRAME_BYTES)

/** 把 startStream 的选项归一化成有限、在范围内的数值；空串 / NaN 回落默认值。 */
export function normalizeStreamOptions(options = {}) {
  const source = options && typeof options === 'object' ? options : {}
  const fps = clampInt(source.fps, DEFAULTS.fps, 1, 60)
  const bufferSize = Math.max(2, Math.min(120, MAX_BUFFER_BY_BYTES, clampInt(source.bufferSize, DEFAULTS.bufferSize, 2, 120)))
  const threshold = clampNumber(source.threshold, DEFAULTS.threshold, 0, 1)
  const idleMs = clampInt(source.idleMs, DEFAULTS.idleMs, 0, 24 * 60 * 60 * 1000)
  return { fps, bufferSize, threshold, idleMs, period: Math.round(1000 / fps), native: Boolean(source.native) }
}

/** 取帧数量归一化：NaN 回落默认 9，越界钳到 [1, bufferSize]。 */
export function normalizeFrameCount(value, bufferSize, fallback = 9) {
  return clampInt(value, fallback, 1, Math.max(1, bufferSize))
}

let state = null
let lastUse = 0

export function startStream(options = {}) {
  if (state) { lastUse = Date.now(); return { ok: true, already: true, fps: state.fps, bufferSize: state.bufferSize } }
  const { fps, bufferSize, threshold, idleMs, period, native } = normalizeStreamOptions(options)
  const buffer = []
  let timer = null
  let lastError = null
  let frames = 0
  let stopped = false

  const tick = () => {
    if (stopped) return
    // 闲置自动停：一段时间没人取帧，说明这段任务已经结束，不再常驻抓屏
    if (idleMs > 0 && Date.now() - lastUse > idleMs) {
      stopped = true
      if (state) state = null
      return
    }
    const started = Date.now()
    try {
      const frame = grabFrameRgb({ native })
      const thumb = makeThumb(frame)
      const prev = buffer.length ? buffer[buffer.length - 1].thumb : null
      const diff = prev ? diffThumbs(prev, thumb) : 0
      buffer.push({ ...frame, thumb, diff, changed: prev ? diff >= threshold : null, at: started })
      while (buffer.length > bufferSize) buffer.shift()
      frames++
      lastError = null
    } catch (error) {
      lastError = error?.message || String(error)
    }
    const elapsed = Date.now() - started
    timer = setTimeout(tick, Math.max(0, period - elapsed))
  }

  lastUse = Date.now()
  state = { fps, bufferSize, period, threshold, idleMs, buffer, lastError: () => lastError, startedAt: Date.now(), captured: () => frames, stop: () => { stopped = true; if (timer) clearTimeout(timer) } }
  tick()
  return { ok: true, fps, periodMs: period, bufferSize, threshold, idleMs }
}

export function stopStream() {
  if (!state) return { ok: true, already: true }
  state.stop()
  const info = { ok: true, fps: state.fps, bufferFrames: state.buffer.length, captured: state.captured() }
  state = null
  return info
}

export function streamStatus() {
  if (!state) return { running: false }
  return {
    running: true,
    fps: state.fps,
    threshold: state.threshold,
    idleMs: state.idleMs,
    idleLeftMs: state.idleMs > 0 ? Math.max(0, state.idleMs - (Date.now() - lastUse)) : null,
    frameCount: state.buffer.length,
    captured: state.captured(),
    error: state.lastError(),
    startedAt: state.startedAt,
  }
}

/**
 * 取缓冲里最近的帧，统一成一种形状（字段只在这里映射）。
 * @param {{n?:number, onlyChanged?:boolean}} options
 */
function pickFrames(options = {}) {
  const count = normalizeFrameCount(options?.n, state.bufferSize, 9)
  let picked = state.buffer.slice(-count)
  if (options?.onlyChanged) {
    const changed = picked.filter((f) => f.changed === true)
    picked = changed.length ? changed : picked.slice(-1)
  }
  return picked.map((f) => ({
    width: f.width,
    height: f.height,
    data: f.data,
    screenW: f.screenW,
    screenH: f.screenH,
    mapping: f.mapping,
    at: f.at,
    diff: f.diff,
    changed: f.changed,
  }))
}

/**
 * 取最近 n 帧的原始帧（不编码、不落盘）。给网格拼图和变化筛选用。
 * @param {{n?:number, onlyChanged?:boolean}} [options]
 */
export function latestFramesRaw(options = {}) {
  if (!state) return { running: false, frames: [], threshold: 0 }
  lastUse = Date.now()
  return { running: true, frames: pickFrames(options), threshold: state.threshold }
}

/** 取最近 n 帧（不停止采集）；取的时候才编码 PNG 落盘。 */
export function latestFrames(n = 5) {
  if (!state) return { running: false, frames: [] }
  lastUse = Date.now()
  const frames = pickFrames({ n }).map((f) => {
    const saved = saveFramePng(f, 'stream')
    return {
      path: saved.path,
      bytes: saved.bytes,
      imageW: f.width,
      imageH: f.height,
      screenW: f.screenW,
      screenH: f.screenH,
      mapping: f.mapping,
      at: f.at,
      diff: f.diff,
      changed: f.changed,
    }
  })
  return { running: true, frames }
}
