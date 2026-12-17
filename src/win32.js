/**
 * Win32 绑定汇总入口（barrel）。
 *
 * 按用途拆开，改哪块进哪块：
 *   win32/native.js  —— koffi DLL 声明、常量、DPI 初始化
 *   win32/capture.js —— 屏幕尺寸、截图（BitBlt）
 *   win32/input.js   —— 鼠标移动/点击/拖拽/滚轮、键盘输入
 *   win32/window.js  —— 窗口枚举、前置、按标题找窗口
 *
 * 对外仍然只 import './win32.js'，不用改调用方。
 */
export * from './win32/native.js'
export * from './win32/capture.js'
export * from './win32/input.js'
export * from './win32/window.js'
