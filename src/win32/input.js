// Win32 绑定：按用途拆成 native（DLL 声明与常量）/ capture（截图）/ input（鼠标键盘）/ window（窗口）。
// 全部坐标是物理像素；宿主进程不设 DPI 虚拟化。
import { GetDC, ReleaseDC, GetSystemMetrics, SetCursorPos, GetCursorPos, GetForegroundWindow, SetForegroundWindow, ShowWindow, IsWindowVisible, IsIconic, IsZoomed, GetWindowRect, GetWindowTextW, GetWindowTextLengthW, GetClassNameW, GetWindowThreadProcessId, GetWindowLongW, BringWindowToTop, AttachThreadInput, SetFocus, GetCurrentThreadId, SetProcessDpiAwarenessContext, SendInput, MapVirtualKeyW, VkKeyScanW, GetKeyState, GetAsyncKeyState, keybd_event, CreateCompatibleDC, CreateCompatibleBitmap, SelectObject, BitBlt, GetDIBits, CreateDIBSection, DeleteObject, DeleteDC, EnumWindows, PrintWindow, PostMessageW, GetWindowLongPtrW, SetWindowPos, OpenProcess, QueryFullProcessImageNameW, CloseHandle, ShellExecuteW, ensureDpi, SM, MOUSEEVENTF, KEYEVENTF, VK, INPUT_SIZE } from './native.js'
import koffi from 'koffi'
import { screenMetrics } from './capture.js'
import { pointerMovePlan, wheelScrollPlan } from '../motion.js'
import { clampInt } from '../config.js'

function waitMs(ms) {
  const delay = Number(ms)
  if (!Number.isFinite(delay) || delay <= 0) return
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay)
}

/** 单击/连点次数归一化：NaN / 空值回落 1，并限制最大连点数。 */
export function normalizeClickCount(count) {
  return clampInt(count, 1, 1, 20)
}

/** 单键重复参数归一化：避免 count=0 不按键却报成功，或 NaN 跳过循环。 */
export function normalizePressOptions({ count = 1, holdMs = 0 } = {}) {
  return {
    count: clampInt(count, 1, 1, 100),
    holdMs: clampInt(holdMs, 0, 0, 5000),
  }
}

/** 拖动时长与步数归一化：避免 steps/时长 NaN 时只按下再松开、不产生移动。 */
export function normalizeDragOptions({ durationMs = 400, steps = 20 } = {}) {
  return {
    durationMs: clampInt(durationMs, 400, 0, 60000),
    steps: clampInt(steps, 20, 1, 200),
  }
}

export function cursorPosition() {
  const point = Buffer.alloc(8)
  GetCursorPos(point)
  return { x: point.readInt32LE(0), y: point.readInt32LE(4) }
}

export function moveCursor(x, y) {
  ensureDpi()
  const ok = SetCursorPos(Math.round(x), Math.round(y))
  if (!ok) {
    const code = (() => { try { return koffi.errno() } catch { return '?' } })()
    throw new Error(`SetCursorPos failed (errno ${code}) at ${x},${y}`)
  }
}

/**
 * 类似人手的连续移动：带一点弧度、加速再减速。终点精确落在目标上；
 * 每一步仍走 SetCursorPos，失败时退回 SendInput。
 */
export function moveCursorHuman(x, y, options = {}) {
  ensureDpi()
  const start = cursorPosition()
  const plan = pointerMovePlan(start, { x, y }, options)
  const bounds = screenMetrics()
  plan.points.forEach((point, index) => {
    if (index === plan.points.length - 1) return
    point.x = Math.max(bounds.x, Math.min(bounds.x + bounds.width - 1, point.x))
    point.y = Math.max(bounds.y, Math.min(bounds.y + bounds.height - 1, point.y))
  })
  for (const point of plan.points) {
    waitMs(point.delayMs)
    const method = tryMoveCursor(point.x, point.y)
    if (method === null && point === plan.points[plan.points.length - 1]) {
      throw new Error(`鼠标移动失败，无法到达 ${x},${y}`)
    }
  }
  return plan
}

/** Move through SendInput instead of SetCursorPos; some fullscreen/anti-cheat contexts block one but not the other. */
export function moveCursorSendInput(x, y) {
  ensureDpi()
  const p = absoluteCoords(x, y)
  mouseEvent(MOUSEEVENTF.ABSOLUTE | MOUSEEVENTF.VIRTUALDESK | MOUSEEVENTF.MOVE, p.nx, p.ny)
}

/**
 * Best-effort move: SetCursorPos first, then SendInput.
 * A fullscreen game with raw input can refuse both, but refusing to throw keeps a drag
 * sequence from dying halfway with the button still logically down.
 */
export function tryMoveCursor(x, y) {
  try {
    moveCursor(x, y)
    return 'setcursorpos'
  } catch {
    try {
      moveCursorSendInput(x, y)
      return 'sendinput'
    } catch {
      return null
    }
  }
}

function absoluteCoords(x, y) {
  const m = screenMetrics()
  // Absolute SendInput coordinates are normalized over the whole virtual desktop.
  const nx = m.width <= 1 ? 0 : Math.round(((x - m.x) * 65535) / (m.width - 1))
  const ny = m.height <= 1 ? 0 : Math.round(((y - m.y) * 65535) / (m.height - 1))
  return { nx: Math.max(0, Math.min(65535, nx)), ny: Math.max(0, Math.min(65535, ny)) }
}

function mouseEvent(flags, x, y, data = 0) {
  const buf = Buffer.alloc(INPUT_SIZE)
  buf.writeUInt32LE(0, 0) // INPUT_MOUSE
  buf.writeInt32LE(x, 8)
  buf.writeInt32LE(y, 12)
  buf.writeUInt32LE(data >>> 0, 16)
  buf.writeUInt32LE(flags >>> 0, 20)
  buf.writeUInt32LE(0, 24)
  buf.writeUInt32LE(0, 28)
  buf.writeUInt32LE(0, 32)
  const sent = SendInput(1, buf, INPUT_SIZE)
  if (sent !== 1) throw new Error(`SendInput mouse rejected (${sent}) — the desktop may be locked`)
}

const BUTTON_FLAGS = {
  left: [MOUSEEVENTF.LEFTDOWN, MOUSEEVENTF.LEFTUP],
  right: [MOUSEEVENTF.RIGHTDOWN, MOUSEEVENTF.RIGHTUP],
  middle: [MOUSEEVENTF.MIDDLEDOWN, MOUSEEVENTF.MIDDLEUP],
}

export function click(x, y, { button = 'left', count = 1, modifiers = [] } = {}) {
  ensureDpi()
  count = normalizeClickCount(count)
  const [down, up] = BUTTON_FLAGS[button] ?? BUTTON_FLAGS.left
  moveCursorHuman(x, y)
  // 停在目标上再按，别做成一到就点的瞬间闪烁。
  waitMs(80)
  const held = pressModifiers(modifiers, true)
  try {
    const { nx, ny } = absoluteCoords(x, y)
    for (let i = 0; i < count; i++) {
      mouseEvent(down, nx, ny)
      mouseEvent(up, nx, ny)
      if (i + 1 < count) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30)
    }
  } finally {
    pressModifiers(held, false)
  }
}

export function drag(from, to, options = {}) {
  ensureDpi()
  const { button = 'left' } = options
  const { durationMs, steps } = normalizeDragOptions(options)
  const [down, up] = BUTTON_FLAGS[button] ?? BUTTON_FLAGS.left
  moveCursorHuman(from.x, from.y)
  waitMs(70)
  const first = absoluteCoords(from.x, from.y)
  mouseEvent(down, first.nx, first.ny)
  try {
    const sleep = Math.max(8, Math.round(durationMs / steps))
    for (let i = 1; i <= steps; i++) {
      const t = i / steps
      const px = Math.round(from.x + (to.x - from.x) * t)
      const py = Math.round(from.y + (to.y - from.y) * t)
      const p = absoluteCoords(px, py)
      mouseEvent(MOUSEEVENTF.ABSOLUTE | MOUSEEVENTF.VIRTUALDESK | MOUSEEVENTF.MOVE, p.nx, p.ny)
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, sleep)
    }
  } finally {
    // 无论拖动过程是否抛错，都把鼠标键松开，别让左键卡在按下状态
    try {
      const last = absoluteCoords(to.x, to.y)
      mouseEvent(up, last.nx, last.ny)
    } catch { /* 已经释放不了就交给系统 */ }
  }
}

export function scroll(x, y, { deltaY = 0, deltaX = 0 } = {}) {
  ensureDpi()
  const hasPoint = x !== undefined && y !== undefined
  if (hasPoint) moveCursorHuman(x, y)
  const plan = wheelScrollPlan({ deltaY, deltaX })
  for (const event of plan.events) {
    waitMs(event.delayMs)
    mouseEvent(event.axis === 'x' ? MOUSEEVENTF.HWHEEL : MOUSEEVENTF.WHEEL, 0, 0, event.delta >>> 0)
  }
  waitMs(plan.settleMs)
}

function keyEvent(vk, scan, flags, unicode = false) {
  const buf = Buffer.alloc(INPUT_SIZE)
  buf.writeUInt32LE(1, 0) // INPUT_KEYBOARD
  buf.writeUInt16LE(vk & 0xffff, 8)
  buf.writeUInt16LE(scan & 0xffff, 10)
  buf.writeUInt32LE(flags >>> 0, 12)
  buf.writeUInt32LE(0, 16)
  buf.writeUInt32LE(0, 20)
  buf.writeUInt32LE(0, 24)
  buf.writeUInt32LE(0, 28)
  buf.writeUInt32LE(0, 32)
  const sent = SendInput(1, buf, INPUT_SIZE)
  if (sent !== 1) throw new Error(`SendInput keyboard rejected (${sent}) — the desktop may be locked`)
}

export function resolveKey(name) {
  if (!name) throw new Error('empty key name')
  const key = String(name).toLowerCase()
  if (Object.hasOwn(VK, key)) return VK[key]
  if (/^[a-z0-9]$/.test(key)) return key.toUpperCase().charCodeAt(0)
  if (/^vk_?[0-9a-f]{1,2}$/.test(key)) return parseInt(key.replace(/^vk_?/, ''), 16)
  throw new Error(`unknown key: ${name}`)
}

/**
 * Is this key physically down right now? Async key state is global: it works even when
 * none of our windows has focus — exactly the case when the user reaches for Esc.
 * Returns false instead of throwing, because a status check must never break an action.
 */
export function isKeyDown(name) {
  try {
    return (GetAsyncKeyState(resolveKey(name)) & 0x8000) !== 0
  } catch {
    return false
  }
}

function pressModifiers(modifiers, down) {
  const held = []
  // pressModifiers(mods, true) returns the list it actually put down so the caller can release exactly those.
  const list = down ? (modifiers ?? []) : (modifiers ?? [])
  for (const mod of list) {
    const vk = resolveKey(mod)
    if (down) {
      keyEvent(vk, MapVirtualKeyW(vk, 0), 0)
      held.push(mod)
    } else {
      keyEvent(vk, MapVirtualKeyW(vk, 0), KEYEVENTF.KEYUP)
    }
  }
  return held
}

export function pressKey(name, options = {}) {
  ensureDpi()
  const vk = resolveKey(name)
  const scan = MapVirtualKeyW(vk, 0)
  const { count, holdMs } = normalizePressOptions(options)
  for (let i = 0; i < count; i++) {
    keyEvent(vk, scan, 0)
    if (holdMs > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, holdMs)
    keyEvent(vk, scan, KEYEVENTF.KEYUP)
    if (count > 1) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25)
  }
}

export function hotkey(keys) {
  ensureDpi()
  const list = Array.isArray(keys) ? keys : String(keys).split('+').map(s => s.trim()).filter(Boolean)
  if (!list.length) throw new Error('hotkey needs at least one key')
  const vks = list.map(resolveKey)
  const scans = vks.map(vk => MapVirtualKeyW(vk, 0))
  for (let i = 0; i < vks.length; i++) keyEvent(vks[i], scans[i], 0)
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20)
  for (let i = vks.length - 1; i >= 0; i--) keyEvent(vks[i], scans[i], KEYEVENTF.KEYUP)
}

/** Type arbitrary text (including CJK) via KEYEVENTF_UNICODE — no IME needed. */
export function typeText(text, settings = {}) {
  ensureDpi()
  const perCharDelayMs = clampInt(settings?.perCharDelayMs, 0, 0, 1000)
  const value = String(text)
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    // Surrogate pairs are sent as their own UTF-16 units, which is what Windows expects.
    keyEvent(0, code, KEYEVENTF.UNICODE)
    keyEvent(0, code, KEYEVENTF.UNICODE | KEYEVENTF.KEYUP)
    if (perCharDelayMs > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, perCharDelayMs)
  }
}
