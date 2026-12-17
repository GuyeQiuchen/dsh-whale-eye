// Win32 绑定：按用途拆成 native（DLL 声明与常量）/ capture（截图）/ input（鼠标键盘）/ window（窗口）。
// 全部坐标是物理像素；宿主进程不设 DPI 虚拟化。
import { GetDC, ReleaseDC, GetSystemMetrics, SetCursorPos, GetCursorPos, GetForegroundWindow, SetForegroundWindow, ShowWindow, IsWindowVisible, IsIconic, IsZoomed, GetWindowRect, GetWindowTextW, GetWindowTextLengthW, GetClassNameW, GetWindowThreadProcessId, GetWindowLongW, BringWindowToTop, AttachThreadInput, SetFocus, GetCurrentThreadId, SetProcessDpiAwarenessContext, SendInput, MapVirtualKeyW, VkKeyScanW, GetKeyState, GetAsyncKeyState, keybd_event, CreateCompatibleDC, CreateCompatibleBitmap, SelectObject, BitBlt, GetDIBits, CreateDIBSection, DeleteObject, DeleteDC, EnumWindows, PrintWindow, PostMessageW, GetWindowLongPtrW, SetWindowPos, OpenProcess, QueryFullProcessImageNameW, CloseHandle, ShellExecuteW, ensureDpi, SM, MOUSEEVENTF, KEYEVENTF, VK, INPUT_SIZE } from './native.js'

export function screenMetrics() {
  ensureDpi()
  const x = GetSystemMetrics(SM.XVIRTUALSCREEN)
  const y = GetSystemMetrics(SM.YVIRTUALSCREEN)
  const width = GetSystemMetrics(SM.CXVIRTUALSCREEN) || GetSystemMetrics(SM.CXSCREEN)
  const height = GetSystemMetrics(SM.CYVIRTUALSCREEN) || GetSystemMetrics(SM.CYSCREEN)
  return { x, y, width, height, monitors: GetSystemMetrics(SM.CMONITORS), primary: { width: GetSystemMetrics(SM.CXSCREEN), height: GetSystemMetrics(SM.CYSCREEN) } }
}

/**
 * Grab a rectangle of the desktop. Returns BGRA rows (top-down) as a Buffer.
 * @param {{x:number,y:number,width:number,height:number}} rect
 */
export function captureRect({ x, y, width, height }) {
  ensureDpi()
  const screenDc = GetDC(null)
  if (!screenDc) throw new Error('GetDC(NULL) failed')
  let memDc = null
  let bitmap = null
  let previous = null
  try {
    memDc = CreateCompatibleDC(screenDc)
    bitmap = CreateCompatibleBitmap(screenDc, width, height)
    if (!memDc || !bitmap) throw new Error('failed to allocate capture surface')
    previous = SelectObject(memDc, bitmap)
    const ok = BitBlt(memDc, 0, 0, width, height, screenDc, x, y, 0x00cc0020)
    if (!ok) throw new Error('BitBlt failed')

    const header = Buffer.alloc(40)
    header.writeUInt32LE(40, 0)
    header.writeInt32LE(width, 4)
    header.writeInt32LE(-height, 8) // negative height: top-down rows
    header.writeUInt16LE(1, 12)
    header.writeUInt16LE(32, 14)
    header.writeUInt32LE(0, 16) // BI_RGB
    header.writeUInt32LE(width * height * 4, 20)

    const pixels = Buffer.alloc(width * height * 4)
    const lines = GetDIBits(memDc, bitmap, 0, height, pixels, header, 0)
    if (!lines) throw new Error('GetDIBits failed')
    return { width, height, bgra: pixels }
  } finally {
    if (previous && memDc) SelectObject(memDc, previous)
    if (bitmap) DeleteObject(bitmap)
    if (memDc) DeleteDC(memDc)
    ReleaseDC(null, screenDc)
  }
}

/** BGRA -> packed RGB, so PNG encoding and vision both stay small. */
export function bgraToRgb({ width, height, bgra }) {
  const out = Buffer.alloc(width * height * 3)
  for (let i = 0, o = 0; i < bgra.length; i += 4, o += 3) {
    out[o] = bgra[i + 2]
    out[o + 1] = bgra[i + 1]
    out[o + 2] = bgra[i]
  }
  return { width, height, data: out, channels: 3 }
}
