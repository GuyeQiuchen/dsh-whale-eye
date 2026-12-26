// Win32 绑定：按用途拆成 native（DLL 声明与常量）/ capture（截图）/ input（鼠标键盘）/ window（窗口）。
// 全部坐标是物理像素；宿主进程不设 DPI 虚拟化。
import { GetDC, ReleaseDC, GetSystemMetrics, SetCursorPos, GetCursorPos, GetForegroundWindow, SetForegroundWindow, ShowWindow, IsWindowVisible, IsIconic, IsZoomed, GetWindowRect, GetWindowTextW, GetWindowTextLengthW, GetClassNameW, GetWindowThreadProcessId, GetWindowLongW, BringWindowToTop, AttachThreadInput, SetFocus, GetCurrentThreadId, SetProcessDpiAwarenessContext, SendInput, MapVirtualKeyW, VkKeyScanW, GetKeyState, GetAsyncKeyState, keybd_event, CreateCompatibleDC, CreateCompatibleBitmap, SelectObject, BitBlt, GetDIBits, CreateDIBSection, DeleteObject, DeleteDC, EnumWindows, PrintWindow, PostMessageW, GetWindowLongPtrW, SetWindowPos, OpenProcess, QueryFullProcessImageNameW, CloseHandle, ShellExecuteW, ensureDpi, SM, MOUSEEVENTF, KEYEVENTF, VK, INPUT_SIZE } from './native.js'
import koffi from 'koffi'

function readWide(fn, hwnd, length) {
  if (length <= 0) return ''
  const buf = Buffer.alloc((length + 1) * 2)
  const n = fn(hwnd, buf, length + 1)
  if (n <= 0) return ''
  return buf.toString('utf16le', 0, n * 2)
}

function windowTitle(hwnd) {
  const len = GetWindowTextLengthW(hwnd)
  return readWide(GetWindowTextW, hwnd, len)
}

function windowClass(hwnd) {
  const buf = Buffer.alloc(512)
  const n = GetClassNameW(hwnd, buf, 256)
  return n > 0 ? buf.toString('utf16le', 0, n * 2) : ''
}

function windowRect(hwnd) {
  const rect = Buffer.alloc(16)
  if (!GetWindowRect(hwnd, rect)) return null
  const left = rect.readInt32LE(0)
  const top = rect.readInt32LE(4)
  const right = rect.readInt32LE(8)
  const bottom = rect.readInt32LE(12)
  return { x: left, y: top, width: right - left, height: bottom - top }
}

let enumCallback = null
let collector = null

/** Visible top-level windows with their rects, process ids and styles. */
export function listWindows() {
  ensureDpi()
  if (!enumCallback) {
    const proto = koffi.proto('bool __stdcall WNDENUMPROC(void *hwnd, intptr lParam)')
    enumCallback = koffi.register((hwnd) => {
      try {
        if (!IsWindowVisible(hwnd)) return true
        const rect = windowRect(hwnd)
        if (!rect || rect.width <= 0 || rect.height <= 0) return true
        const pidBuf = Buffer.alloc(4)
        GetWindowThreadProcessId(hwnd, pidBuf)
        const title = windowTitle(hwnd)
        const cls = windowClass(hwnd)
        if (!title && !cls) return true
        collector?.push({
          handle: Number(koffi.address(hwnd) ?? 0) || String(hwnd),
          hwndRaw: hwnd,
          title,
          class: cls,
          pid: pidBuf.readUInt32LE(0),
          rect,
          minimized: Boolean(IsIconic(hwnd)),
          maximized: Boolean(IsZoomed(hwnd)),
          style: GetWindowLongW(hwnd, -16),
        })
      } catch { /* skip windows that vanish mid-enumeration */ }
      return true
    }, koffi.pointer(proto))
  }
  const collected = []
  collector = collected
  try {
    EnumWindows(enumCallback, 0)
  } finally {
    collector = null
  }
  return collected
}

/** Executable path for a PID, or '' when Windows refuses access (protected/elevated process). */
export function processImageByPid(pid) {
  const id = Number(pid)
  if (!Number.isInteger(id) || id <= 0) return ''
  const handle = OpenProcess(0x1000, 0, id) // PROCESS_QUERY_LIMITED_INFORMATION
  if (!handle) return ''
  try {
    const buf = Buffer.alloc(65536)
    const size = Buffer.alloc(4)
    size.writeUInt32LE(buf.length / 2)
    if (!QueryFullProcessImageNameW(handle, 0, buf, size)) return ''
    return buf.toString('utf16le', 0, Math.min(size.readUInt32LE(0), buf.length / 2) * 2)
  } catch {
    return ''
  } finally {
    try { CloseHandle(handle) } catch { /* already closed by the OS */ }
  }
}

export function foregroundWindow() {
  ensureDpi()
  const hwnd = GetForegroundWindow()
  if (!hwnd) return null
  const pidBuf = Buffer.alloc(4)
  GetWindowThreadProcessId(hwnd, pidBuf)
  return {
    handle: Number(koffi.address(hwnd) ?? 0) || String(hwnd),
    hwndRaw: hwnd,
    title: windowTitle(hwnd),
    class: windowClass(hwnd),
    pid: pidBuf.readUInt32LE(0),
    rect: windowRect(hwnd),
    minimized: Boolean(IsIconic(hwnd)),
    maximized: Boolean(IsZoomed(hwnd)),
  }
}

/** Numeric identity of a handle, so two handles can be compared without object equality. */
function addressOf(hwnd) {
  try { return Number(koffi.address(hwnd) ?? 0) } catch { return 0 }
}

/** True when that exact window owns the foreground right now. */
export function isForeground(hwndRaw) {
  const fg = GetForegroundWindow()
  if (!fg || !hwndRaw) return false
  return addressOf(fg) === addressOf(hwndRaw)
}

/**
 * Bring a window to the foreground, defeating Windows' foreground lock.
 *
 * `SetForegroundWindow` alone is refused unless the caller already owns the
 * foreground; the documented workaround is to attach this thread to the input queue
 * of the foreground thread (and of the target), then try again. When even that is
 * refused — a different desktop, a busy target — a synthetic ALT tap resets the
 * lock and a second attempt usually lands. Returns true only when the window really
 * is in front, so a caller can refuse to click into the wrong app.
 */
export function focusWindow(hwndRaw) {
  ensureDpi()
  if (!hwndRaw) return false
  if (IsIconic(hwndRaw)) ShowWindow(hwndRaw, 9) // SW_RESTORE
  if (isForeground(hwndRaw)) return true

  const current = GetCurrentThreadId() >>> 0
  const targetThread = GetWindowThreadProcessId(hwndRaw, null) >>> 0
  const fg = GetForegroundWindow()
  const fgThread = fg ? GetWindowThreadProcessId(fg, null) >>> 0 : 0
  const attached = []
  for (const thread of new Set([fgThread, targetThread])) {
    if (!thread || thread === current) continue
    try {
      if (AttachThreadInput(current, thread, 1)) attached.push(thread)
    } catch { /* one queue refusing must not stop the other */ }
  }
  try {
    BringWindowToTop(hwndRaw)
    SetForegroundWindow(hwndRaw)
    try { SetFocus(hwndRaw) } catch { /* SetFocus fails across threads; foreground is what matters */ }
  } finally {
    for (const thread of attached) {
      try { AttachThreadInput(current, thread, 0) } catch { /* detached with the call */ }
    }
  }
  if (isForeground(hwndRaw)) return true

  // Last resort: a lone ALT press/release clears the foreground lock.
  try {
    keyEvent(VK.alt, 0, 0)
    keyEvent(VK.alt, 0, KEYEVENTF.KEYUP)
  } catch { /* desktop locked; the verification below reports it */ }
  BringWindowToTop(hwndRaw)
  SetForegroundWindow(hwndRaw)
  return isForeground(hwndRaw)
}

/** 窗口标题查询归一化：空串/纯空白不能当成“匹配任意窗口”。 */
export function normalizeWindowQuery(match) {
  return String(match ?? '').trim().toLowerCase()
}

export function windowHandleByTitle(match) {
  const wanted = normalizeWindowQuery(match)
  if (!wanted) return null
  const windows = listWindows()
  const exact = windows.find(w => w.title.toLowerCase() === wanted)
  if (exact) return exact
  const partial = windows.find(w => w.title.toLowerCase().includes(wanted))
  return partial ?? null
}

export function rectOfWindow(hwndRaw) {
  ensureDpi()
  return windowRect(hwndRaw)
}
