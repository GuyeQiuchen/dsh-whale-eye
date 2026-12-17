// Win32 bindings through koffi: screen capture, window enumeration, SendInput.
// Everything is in PHYSICAL pixels; the host process sets no DPI virtualization for us.
import koffi from 'koffi'
import { existsSync } from 'node:fs'

const user32 = koffi.load('user32.dll')
const gdi32 = koffi.load('gdi32.dll')
const kernel32 = koffi.load('kernel32.dll')
const shell32 = koffi.load('shell32.dll')

const f = (lib, sig) => lib.func(sig)

export const GetDC = f(user32, 'void * __stdcall GetDC(void *hWnd)')
export const ReleaseDC = f(user32, 'int __stdcall ReleaseDC(void *hWnd, void *hdc)')
export const GetSystemMetrics = f(user32, 'int __stdcall GetSystemMetrics(int nIndex)')
export const SetCursorPos = f(user32, 'int __stdcall SetCursorPos(int X, int Y)')
export const GetCursorPos = f(user32, 'int __stdcall GetCursorPos(void *lpPoint)')
export const GetForegroundWindow = f(user32, 'void * __stdcall GetForegroundWindow()')
export const SetForegroundWindow = f(user32, 'int __stdcall SetForegroundWindow(void *hWnd)')
export const ShowWindow = f(user32, 'int __stdcall ShowWindow(void *hWnd, int nCmdShow)')
export const IsWindowVisible = f(user32, 'int __stdcall IsWindowVisible(void *hWnd)')
export const IsIconic = f(user32, 'int __stdcall IsIconic(void *hWnd)')
export const IsZoomed = f(user32, 'int __stdcall IsZoomed(void *hWnd)')
export const GetWindowRect = f(user32, 'int __stdcall GetWindowRect(void *hWnd, void *lpRect)')
export const GetWindowTextW = f(user32, 'int __stdcall GetWindowTextW(void *hWnd, void *lpString, int nMaxCount)')
export const GetWindowTextLengthW = f(user32, 'int __stdcall GetWindowTextLengthW(void *hWnd)')
export const GetClassNameW = f(user32, 'int __stdcall GetClassNameW(void *hWnd, void *lpClassName, int nMaxCount)')
export const GetWindowThreadProcessId = f(user32, 'uint32 __stdcall GetWindowThreadProcessId(void *hWnd, void *lpdwProcessId)')
export const GetWindowLongW = f(user32, 'long __stdcall GetWindowLongW(void *hWnd, int nIndex)')
export const BringWindowToTop = f(user32, 'int __stdcall BringWindowToTop(void *hWnd)')
export const AttachThreadInput = f(user32, 'int __stdcall AttachThreadInput(uint32 idAttach, uint32 idAttachTo, int fAttach)')
export const SetFocus = f(user32, 'void * __stdcall SetFocus(void *hWnd)')
export const GetCurrentThreadId = f(kernel32, 'uint32 __stdcall GetCurrentThreadId()')
export const SetProcessDpiAwarenessContext = f(user32, 'int __stdcall SetProcessDpiAwarenessContext(intptr value)')
export const SendInput = f(user32, 'uint32 __stdcall SendInput(uint32 cInputs, void *pInputs, int cbSize)')
export const MapVirtualKeyW = f(user32, 'uint32 __stdcall MapVirtualKeyW(uint32 uCode, uint32 uMapType)')
export const VkKeyScanW = f(user32, 'int16 __stdcall VkKeyScanW(uint16 ch)')
export const GetKeyState = f(user32, 'int16 __stdcall GetKeyState(int nVirtKey)')
export const GetAsyncKeyState = f(user32, 'int16 __stdcall GetAsyncKeyState(int vKey)')
export const keybd_event = f(user32, 'void __stdcall keybd_event(uint8 bVk, uint8 bScan, uint32 dwFlags, uint64 dwExtraInfo)')

export const CreateCompatibleDC = f(gdi32, 'void * __stdcall CreateCompatibleDC(void *hdc)')
export const CreateCompatibleBitmap = f(gdi32, 'void * __stdcall CreateCompatibleBitmap(void *hdc, int cx, int cy)')
export const SelectObject = f(gdi32, 'void * __stdcall SelectObject(void *hdc, void *h)')
export const BitBlt = f(gdi32, 'int __stdcall BitBlt(void *hdcDest, int x, int y, int cx, int cy, void *hdcSrc, int x1, int y1, uint32 rop)')
export const GetDIBits = f(gdi32, 'int __stdcall GetDIBits(void *hdc, void *hbm, uint32 start, uint32 cLines, void *lpvBits, void *lpbmi, uint32 usage)')
export const CreateDIBSection = f(gdi32, 'void * __stdcall CreateDIBSection(void *hdc, void *pbmi, uint32 usage, void *ppvBits, void *hSection, uint32 offset)')
export const DeleteObject = f(gdi32, 'int __stdcall DeleteObject(void *ho)')
export const DeleteDC = f(gdi32, 'int __stdcall DeleteDC(void *hdc)')

export const EnumWindows = f(user32, 'int __stdcall EnumWindows(void *lpEnumFunc, intptr lParam)')
export const PrintWindow = f(user32, 'int __stdcall PrintWindow(void *hWnd, void *hdcBlt, uint32 nFlags)')
export const PostMessageW = f(user32, 'int __stdcall PostMessageW(void *hWnd, uint32 Msg, uint64 wParam, int64 lParam)')
export const GetWindowLongPtrW = f(user32, 'void * __stdcall GetWindowLongPtrW(void *hWnd, int nIndex)')
export const SetWindowPos = f(user32, 'int __stdcall SetWindowPos(void *hWnd, void *hWndInsertAfter, int X, int Y, int cx, int cy, uint32 uFlags)')
export const OpenProcess = f(kernel32, 'void * __stdcall OpenProcess(uint32 dwDesiredAccess, int bInheritHandle, uint32 dwProcessId)')
export const QueryFullProcessImageNameW = f(kernel32, 'int __stdcall QueryFullProcessImageNameW(void *hProcess, uint32 dwFlags, void *lpExeName, void *lpdwSize)')
export const CloseHandle = f(kernel32, 'int __stdcall CloseHandle(void *hObject)')
export const ShellExecuteW = f(shell32, 'intptr __stdcall ShellExecuteW(void *hwnd, str16 lpOperation, str16 lpFile, str16 lpParameters, str16 lpDirectory, int nShowCmd)')

// SendInput(INPUT) layout on x64: 4 type + 4 pad + 32 union = 40 bytes.
export const INPUT_SIZE = process.arch === 'x64' ? 40 : 28

export const SM = {
  CXSCREEN: 0, CYSCREEN: 1,
  XVIRTUALSCREEN: 76, YVIRTUALSCREEN: 77, CXVIRTUALSCREEN: 78, CYVIRTUALSCREEN: 79, CMONITORS: 80,
}

export const MOUSEEVENTF = {
  MOVE: 0x0001, LEFTDOWN: 0x0002, LEFTUP: 0x0004, RIGHTDOWN: 0x0008, RIGHTUP: 0x0010,
  MIDDLEDOWN: 0x0020, MIDDLEUP: 0x0040, WHEEL: 0x0800, HWHEEL: 0x1000,
  ABSOLUTE: 0x8000, VIRTUALDESK: 0x4000,
}

export const KEYEVENTF = { EXTENDEDKEY: 0x0001, KEYUP: 0x0002, UNICODE: 0x0004, SCANCODE: 0x0008 }

export const VK = {
  backspace: 0x08, tab: 0x09, enter: 0x0d, return: 0x0d, shift: 0x10, ctrl: 0x11, control: 0x11,
  alt: 0x12, menu: 0x12, pause: 0x13, capslock: 0x14, esc: 0x1b, escape: 0x1b, space: 0x20,
  pageup: 0x21, pagedown: 0x22, end: 0x23, home: 0x24, left: 0x25, up: 0x26, right: 0x27, down: 0x28,
  printscreen: 0x2c, insert: 0x2d, delete: 0x2e, del: 0x2e,
  win: 0x5b, lwin: 0x5b, rwin: 0x5c, apps: 0x5d,
  numlock: 0x90, scrolllock: 0x91, multiply: 0x6a, add: 0x6b, subtract: 0x6d, decimal: 0x6e, divide: 0x6f,
  f1: 0x70, f2: 0x71, f3: 0x72, f4: 0x73, f5: 0x74, f6: 0x75, f7: 0x76, f8: 0x77,
  f9: 0x78, f10: 0x79, f11: 0x7a, f12: 0x7b,
  ';': 0xba, '=': 0xbb, ',': 0xbc, '-': 0xbd, '.': 0xbe, '/': 0xbf, '`': 0xc0,
  '[': 0xdb, '\\': 0xdc, ']': 0xdd, "'": 0xde, grave: 0xc0,
}

export let dpiConfigured = false
export function ensureDpi() {
  if (dpiConfigured) return
  dpiConfigured = true
  try {
    // DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 = -4; harmless no-op if the manifest already set it.
    SetProcessDpiAwarenessContext(-4)
  } catch { /* already aware, or older Windows */ }
}
