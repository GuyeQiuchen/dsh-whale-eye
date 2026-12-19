/**
 * 两种工作模式：连续 / 备选（默认）。
 *
 * 每个模式决定四件事：
 *   backend  —— 单帧与连续采集用哪个截图后端（gdi / dxgi）
 *   native   —— screen_shot 不带 native 参数时走不走四等分拼接
 *   fps      —— screen_stream_start 不带 fps 参数时的默认帧率
 *   observe / frames —— 点后给帧网格还是单帧、取帧给网格还是列表
 *
 * 连续（continuous）：DXGI 整屏连续采集，点后给一段帧网格（看得见过程）。
 * 备选（fallback）  ：四合一拼接，GDI 后端，默认启用；DXGI 不可用时 continuous 也会落到这里。
 */
import { setCaptureBackend, probeDxgi } from './capture.js'

export const DEFAULT_MODE = 'fallback'

export const MODES = {
  continuous: { label: '连续', backend: 'dxgi', native: false, fps: 5, observe: 'grid', frames: 'grid', note: 'DXGI 整屏连续采集，点后给过程网格' },
  fallback: { label: '备选', backend: 'gdi', native: true, fps: 5, observe: 'shot', frames: 'list', note: '四合一拼接，单帧最完整；DXGI 不可用时自动接管' },
  // 旧名字，配置里可能还写着 default
  default: { label: '备选', backend: 'gdi', native: true, fps: 5, observe: 'shot', frames: 'list', note: '四合一拼接，单帧最完整；DXGI 不可用时自动接管' },
}

let current = 'fallback'
let fellBackFrom = null
let fallbackReason = null

/**
 * 切模式。要 continuous 就先探 DXGI：探不通就实际落到 fallback，并把原因带上，
 * 这样调用方（工具输出、启动日志）能说清楚为什么没用上连续模式。
 */
export function setMode(name) {
  if (!MODES[name]) {
    throw new Error(`未知模式: ${name}（可选：${Object.keys(MODES).filter(k => k !== 'default').join(' / ')}）`)
  }
  fellBackFrom = null
  fallbackReason = null

  if (name === 'continuous') {
    const probe = probeDxgi()
    if (!probe.ok) {
      current = 'fallback'
      fellBackFrom = 'continuous'
      fallbackReason = probe.error
      setCaptureBackend('gdi')
      return getMode()
    }
  }

  current = name === 'default' ? 'fallback' : name
  setCaptureBackend(MODES[current].backend)
  return getMode()
}

export function getMode() {
  const mode = { name: current, ...MODES[current] }
  return fellBackFrom ? { ...mode, fellBackFrom, fallbackReason } : mode
}

export function listModes() {
  return ['continuous', 'fallback'].map(name => ({ name, ...MODES[name] }))
}
