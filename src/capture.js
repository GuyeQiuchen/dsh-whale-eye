/**
 * 截图：抓整屏（GDI 或 DXGI 后端）-> 等比缩到 ≤1280×720 -> PNG，并同时产出坐标映射参数。
 *
 * 尺寸规则（pickCaptureSize）：宽 ≤1280 且高 ≤720，两边用同一比例，不 letterbox、不拉伸。
 *   1920x1080 -> 1280x720（1.5 倍）    2560x1440 -> 1280x720（2 倍）
 *   1366x768  -> 1280x720              1024x768  -> 960x720（约 1.067 倍）
 *   1080x1920（竖屏）-> 405x720
 *
 * 后端：
 *   gdi  —— BitBlt 从桌面合成取帧，兼容性最好，但 GPU 独占全屏截不到
 *   dxgi —— DXGI Desktop Duplication（koffi 直调，无外部进程），高速、支持独占全屏；
 *           桌面静止时复用上一帧，失败自动回退 gdi，原因留在 getCaptureBackendInfo() 里
 */
import { mkdirSync, writeFileSync, statSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { captureRect, screenMetrics } from './win32.js'
import { createDxgiCapture } from './backend-dxgi.js'
import { encodePng, downscale } from './png.js'
import { makeMapping } from './mapping.js'

const MAX_W = 1280
const MAX_H = 720

let shotDirCache = null
let lastFrame = { key: null, hash: null, path: null, bytes: 0 }

let backend = 'gdi'
let dxgi = null
let dxgiError = null

/** 初始化截图目录（由 index.js 在 apply 时调一次）。 */
export function initShotDir(configured) {
  shotDirCache = configured || join(tmpdir(), 'dsh-whale-eye', 'shots')
  mkdirSync(shotDirCache, { recursive: true })
  return shotDirCache
}

/** 当前截图目录。 */
export function shotDir() {
  if (!shotDirCache) initShotDir()
  return shotDirCache
}

/** 选择截图后端（'gdi' | 'dxgi'）。切的代价是释放旧 DXGI 会话。 */
export function setCaptureBackend(name) {
  backend = name === 'dxgi' ? 'dxgi' : 'gdi'
  if (backend === 'gdi' && dxgi) {
    try { dxgi.dispose() } catch { /* ignore */ }
    dxgi = null
  }
}

/** 当前实际在用的后端，以及 dxgi 失败原因（若有）。 */
export function getCaptureBackendInfo() {
  return { backend, dxgiError }
}

/** 释放长驻的 DXGI 采集器。 */
export function disposeCaptureBackend() {
  if (dxgi) {
    try { dxgi.dispose() } catch { /* ignore */ }
    dxgi = null
  }
}

/**
 * 探一下 DXGI 能不能起来：成功就把采集会话留着给连续采集用，返回 { ok: true }；
 * 失败返回 { ok: false, error }，并把当前后端落回 gdi。
 * mode.js 切连续模式前会先调它，探不通就落到备选模式并带上原因。
 */
export function probeDxgi() {
  if (dxgi) return { ok: true }
  try {
    dxgi = createDxgiCapture({ timeoutMs: 100, maxWaitMs: 600 })
    dxgiError = null
    return { ok: true }
  } catch (err) {
    dxgiError = err?.message ?? String(err)
    if (dxgi) {
      try { dxgi.dispose() } catch { /* ignore */ }
      dxgi = null
    }
    backend = 'gdi'
    return { ok: false, error: dxgiError }
  }
}

function stamp() {
  const now = new Date()
  const pad = (n, w = 2) => String(n).padStart(w, '0')
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}-${pad(now.getMilliseconds(), 3)}`
}

/** 计算截图尺寸：等比缩放，宽 ≤ MAX_W 且高 ≤ MAX_H。 */
export function pickCaptureSize(screenW, screenH) {
  const scale = Math.max(screenW / MAX_W, screenH / MAX_H)
  if (scale <= 1) return { imgW: screenW, imgH: screenH }
  return {
    imgW: Math.max(1, Math.round(screenW / scale)),
    imgH: Math.max(1, Math.round(screenH / scale)),
  }
}

/**
 * 从 BGRA（带 pitch）直接 box 降采样并输出 RGB —— 一步到位，省掉全尺寸 RGB 中间缓冲。
 * 连续采集的热路径，1.5 倍缩放时约 10ms。
 */
function bgraToScaledRgb({ width, height, pitch, bgra }, maxW = MAX_W, maxH = MAX_H) {
  const scale = Math.min(1, maxW / width, maxH / height)
  const outW = Math.max(1, Math.round(width * scale))
  const outH = Math.max(1, Math.round(height * scale))
  const out = Buffer.alloc(outW * outH * 3)
  if (scale >= 1) {
    for (let y = 0; y < height; y++) {
      let s = y * pitch
      let d = y * width * 3
      for (let x = 0; x < width; x++) {
        out[d] = bgra[s + 2]
        out[d + 1] = bgra[s + 1]
        out[d + 2] = bgra[s]
        s += 4
        d += 3
      }
    }
    return { width: outW, height: outH, data: out, channels: 3 }
  }
  const sx = width / outW
  const sy = height / outH
  for (let y = 0; y < outH; y++) {
    const y0 = Math.floor(y * sy)
    const y1 = Math.max(y0 + 1, Math.floor((y + 1) * sy))
    for (let x = 0; x < outW; x++) {
      const x0 = Math.floor(x * sx)
      const x1 = Math.max(x0 + 1, Math.floor((x + 1) * sx))
      let r = 0, g = 0, b = 0, n = 0
      for (let yy = y0; yy < y1; yy++) {
        let i = yy * pitch + x0 * 4
        for (let xx = x0; xx < x1; xx++) {
          b += bgra[i]
          g += bgra[i + 1]
          r += bgra[i + 2]
          i += 4
          n++
        }
      }
      const o = (y * outW + x) * 3
      out[o] = Math.round(r / n)
      out[o + 1] = Math.round(g / n)
      out[o + 2] = Math.round(b / n)
    }
  }
  return { width: outW, height: outH, data: out, channels: 3 }
}

/** 按当前后端抓一帧并降采样到目标尺寸；dxgi 失败则回退 gdi 并记录原因。 */
function captureScaledRgb(screenW, screenH) {
  const { imgW, imgH } = pickCaptureSize(screenW, screenH)
  if (backend === 'dxgi') {
    try {
      // 主屏分辨率变了（切分辨率/缩放）就重建会话，避免把旧尺寸的帧按新尺寸缩放
      if (dxgi && (dxgi.width !== screenW || dxgi.height !== screenH)) {
        try { dxgi.dispose() } catch { /* ignore */ }
        dxgi = null
      }
      if (!dxgi) dxgi = createDxgiCapture({ timeoutMs: 100, maxWaitMs: 600 })
      return bgraToScaledRgb(dxgi.grab(), imgW, imgH)
    } catch (err) {
      dxgiError = err?.message ?? String(err)
      backend = 'gdi'
      if (dxgi) {
        try { dxgi.dispose() } catch { /* ignore */ }
        dxgi = null
      }
    }
  }
  const raw = captureRect({ x: 0, y: 0, width: screenW, height: screenH })
  return bgraToScaledRgb({ width: screenW, height: screenH, pitch: screenW * 4, bgra: raw.bgra }, imgW, imgH)
}

/** 四等分抓取并拼回整屏 RGB（1920×1080），不压缩、不落盘。 */
function captureNativeRgb(screenW, screenH) {
  const halfW = Math.floor(screenW / 2)
  const halfH = Math.floor(screenH / 2)
  const quadrants = [
    { x: 0, y: 0, width: halfW, height: halfH },
    { x: halfW, y: 0, width: screenW - halfW, height: halfH },
    { x: 0, y: halfH, width: halfW, height: screenH - halfH },
    { x: halfW, y: halfH, width: screenW - halfW, height: screenH - halfH },
  ]

  const rgb = Buffer.alloc(screenW * screenH * 3)
  for (const q of quadrants) {
    const block = captureRect(q)
    const pitch = q.width * 4
    for (let row = 0; row < q.height; row++) {
      let s = row * pitch
      let d = ((q.y + row) * screenW + q.x) * 3
      for (let x = 0; x < q.width; x++) {
        rgb[d] = block.bgra[s + 2]
        rgb[d + 1] = block.bgra[s + 1]
        rgb[d + 2] = block.bgra[s]
        s += 4
        d += 3
      }
    }
  }
  return { width: screenW, height: screenH, data: rgb, channels: 3 }
}

/**
 * 抓一帧并降采样，只留在内存（不编码、不落盘）。给连续采集用。
 * @param {{native?:boolean, nativeScale?:number}} [options] native 时走四等分拼接
 * @returns {{width:number,height:number,data:Buffer,screenW:number,screenH:number,mapping:object}}
 */
export function grabFrameRgb(options = {}) {
  const metrics = screenMetrics()
  const screenW = metrics.primary.width
  const screenH = metrics.primary.height
  if (!(screenW > 0 && screenH > 0)) throw new Error(`读取主屏尺寸失败: ${screenW}x${screenH}`)
  let scaled
  if (options.native) {
    // nativeScale 的语义：1 = 原图，1.5/2/3 = 相对屏幕的缩小比；
    // 但最终尺寸必须落在 1280×720 预算内（大屏上「屏幕 ÷ 1.5」会超出预算）
    const fit = pickCaptureSize(screenW, screenH)
    const s = Number(options.nativeScale)
    let outW = fit.imgW
    let outH = fit.imgH
    if (Number.isFinite(s) && s >= 1) {
      if (s === 1) {
        outW = screenW
        outH = screenH
      } else {
        outW = Math.round(screenW / s)
        outH = Math.round(screenH / s)
        if (outW > MAX_W || outH > MAX_H) {
          const k = Math.max(outW / MAX_W, outH / MAX_H)
          outW = Math.max(1, Math.round(outW / k))
          outH = Math.max(1, Math.round(outH / k))
        }
      }
    }
    scaled = downscale(captureNativeRgb(screenW, screenH), outW, outH)
  } else {
    scaled = captureScaledRgb(screenW, screenH)
  }
  const mapping = makeMapping({ screenW, screenH, imgW: scaled.width, imgH: scaled.height })
  return {
    width: scaled.width,
    height: scaled.height,
    data: scaled.data,
    screenW,
    screenH,
    mapping,
  }
}

/** 把内存帧编码成 PNG 落盘，返回文件信息。 */
export function saveFramePng(frame, name = 'frame') {
  const png = encodePng({ width: frame.width, height: frame.height, data: frame.data, channels: 3 })
  const file = join(shotDir(), `${name}-${stamp()}.png`)
  writeFileSync(file, png)
  return { path: file, bytes: png.length }
}

/**
 * 抓一帧、编码落盘，返回文件信息 + 投影参数。
 * @param {{native?:boolean, scale?:number, name?:string, dedupe?:boolean, forceImage?:boolean}} options
 */
export function grab(options = {}) {
  const frame = grabFrameRgb({ native: Boolean(options.native), nativeScale: options.scale })
  const { screenW, screenH, width, height } = frame

  const dedupe = options.dedupe !== false
  // 只有开启去重时才需要对整帧做 SHA-1；native/强制重截等路径直接跳过哈希。
  const hash = dedupe ? createHash('sha1').update(frame.data).digest('hex') : null
  const key = `screen|${screenW}x${screenH}|${width}x${height}`
  if (dedupe && !options.forceImage && hash && lastFrame.key === key && lastFrame.hash === hash) {
    try {
      return {
        path: lastFrame.path,
        bytes: statSync(lastFrame.path).size,
        imageW: width,
        imageH: height,
        screenW,
        screenH,
        mapping: frame.mapping,
        unchanged: true,
      }
    } catch { /* 旧文件被清了，落下去重新写 */ }
  }

  const png = encodePng({ width, height, data: frame.data, channels: 3 })
  const file = join(shotDir(), `${options.name || 'screen'}-${stamp()}.png`)
  writeFileSync(file, png)
  const bytes = statSync(file).size
  lastFrame = { key, hash, path: file, bytes }

  return {
    path: file,
    bytes,
    imageW: width,
    imageH: height,
    screenW,
    screenH,
    mapping: frame.mapping,
    unchanged: false,
  }
}

/** 整屏截图（按当前后端，默认会做去重）。 */
export function grabScreen(options = {}) {
  return grab({ ...options, name: options.name || 'screen' })
}

/** 四等分拼接截图（GDI 四块各 BitBlt 一次，再按 scale 压到预算内）。 */
export function grabScreenNative(options = {}) {
  return grab({ ...options, native: true, scale: options.scale, name: options.name || 'native', dedupe: false })
}
