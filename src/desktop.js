// 桌面图标（名称 + 图标本体矩形）与按名打开的纯逻辑、短命 PowerShell 助手客户端。
// 打开动作只保留一次同步 250ms 窗口；过期即丢弃，不排后台任务，也不主动补发控件。
import { spawn } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { performance } from 'node:perf_hooks'
import { DESKTOP_WORKER_SCRIPT } from './desktop-worker-script.js'

export const DESKTOP_LAUNCH_WAIT_MS = 250
// 快速回执只取足以开始操作的控件前缀；助手内部另有 160ms 遍历预算，截断会明确标注。
export const DESKTOP_SNAPSHOT_MAX_ELEMENTS = 32
export const DESKTOP_SNAPSHOT_MAX_DEPTH = 12

const SHELL_CLASSES = new Set([
  'Progman', 'WorkerW', 'Shell_TrayWnd', 'Shell_SecondaryTrayWnd',
  'Windows.UI.Core.CoreWindow', 'MultitaskingViewFrame', 'TaskListThumbnailWnd',
  'NotifyIconOverflowWindow', 'TopLevelWindowForOverflowXamlIsland',
])

export function isDesktopWindow(win) {
  if (!win) return false
  return win.class === 'Progman' || win.class === 'WorkerW' || win.title === 'Program Manager'
}

export function normalizeDesktopIcons(raw) {
  if (!Array.isArray(raw)) return []
  const items = []
  for (const item of raw) {
    const name = String(item?.name ?? '').replace(/\0/g, '').trim()
    const x = Number(item?.x)
    const y = Number(item?.y)
    const width = Number(item?.width)
    const height = Number(item?.height)
    const centerX = Number(item?.centerX)
    const centerY = Number(item?.centerY)
    if (!name || ![x, y, width, height, centerX, centerY].every(Number.isFinite)) continue
    if (width <= 0 || height <= 0) continue
    items.push({ name, x, y, width, height, centerX: Math.round(centerX), centerY: Math.round(centerY) })
  }
  // 先按纵坐标聚成行，再在行内从左到右排；不按 Explorer 的列优先返回顺序。
  const sorted = [...items].sort((a, b) => a.y - b.y || a.x - b.x)
  const rows = []
  for (const item of sorted) {
    const last = rows[rows.length - 1]
    if (!last || item.y - last.y > Math.max(item.height, last.height) / 2) rows.push({ y: item.y, height: item.height, items: [item] })
    else last.items.push(item)
  }
  return rows.flatMap((row) => row.items.sort((a, b) => a.x - b.x))
}

export function formatDesktopIcons(icons) {
  if (!Array.isArray(icons)) return '桌面图标枚举失败，未提供任何坐标'
  if (!icons.length) return '桌面图标 0 个（桌面列表未枚举到图标，不提供猜测坐标）'
  const lines = [`桌面图标 ${icons.length} 个 · 屏幕物理像素 · 中心点取图标本体矩形`, '编号仅本次有效；名称来自 Windows 桌面列表，坐标为图标本体矩形，不含下方标签']
  icons.forEach((icon, index) => {
    lines.push(`D${index + 1} ${icon.name}  中心(${icon.centerX}, ${icon.centerY})  矩形(${icon.x}, ${icon.y}, ${icon.width}, ${icon.height})`)
  })
  return lines.join('\n')
}

export function findDesktopIcon(icons, name) {
  const wanted = String(name ?? '').trim()
  if (!wanted) return { ok: false, error: 'desktopIcon 需要非空的图标显示名称' }
  const matches = icons.filter((icon) => icon.name === wanted)
  if (!matches.length) return { ok: false, error: `桌面图标列表里没有名为「${wanted}」的图标；未点击，也未用 OCR 猜坐标` }
  if (matches.length > 1) return { ok: false, error: `桌面上有 ${matches.length} 个名为「${wanted}」的图标，无法按名称唯一确定；未点击，请改用截图确认后 click({x,y,count:2})` }
  return { ok: true, icon: matches[0] }
}

export function isShellSurface(win) {
  if (!win) return true
  if (SHELL_CLASSES.has(win.class)) return true
  // Win11 的搜索、任务视图和部分托盘浮层也可能用 Shell 的 XAML 宿主类。
  return /^Windows\.UI\.(Core|Xaml)./i.test(win.class || '')
}

/**
 * 找点击后新出现或新激活的可见顶层窗口。优先当前前台；否则取不在点击前列表里的新窗口。
 * 不把桌面、任务栏、开始菜单等 Shell 表面当成打开成功。
 */
export function findLaunchCandidate(before, foreground, windows) {
  const oldHandles = new Set((before.windows || []).map((win) => String(win.handle)))
  const accept = (win) => win && !win.minimized && !isShellSurface(win) && (win.title || win.class)
  // 只有前台真的换了才叫“激活”。原本就留在前台的旧窗口不能冒充启动结果。
  const foregroundChanged = accept(foreground) && String(foreground.handle) !== String(before.foregroundHandle)
  if (foregroundChanged && !oldHandles.has(String(foreground.handle))) {
    return { kind: 'foreground', ...foreground }
  }
  // 目标可能本来就在运行：接受未最小化、并且现在真正成为前台的已有窗口。
  if (foregroundChanged) return { kind: 'activated', ...foreground }
  const fresh = (windows || []).find((win) => accept(win) && !oldHandles.has(String(win.handle)))
  return fresh ? { kind: 'new-window', ...fresh } : null
}

export class DesktopWorker {
  constructor() {
    this.child = null
    this.dir = ''
    this.rl = null
    this.pending = new Map()
    this.nextId = 1
    this.stderr = ''
    this.ready = false
    this.disposed = false
  }

  static async start(timeoutMs = 8000) {
    const worker = new DesktopWorker()
    worker.dir = await mkdtemp(join(tmpdir(), 'whale-eye-desktop-'))
    const scriptPath = join(worker.dir, 'desktop-worker.ps1')
    // Windows PowerShell 5 对无 BOM 的 UTF-8 中文字符串会误解码，显式写 BOM。
    await writeFile(scriptPath, '\uFEFF' + DESKTOP_WORKER_SCRIPT, 'utf8')
    worker.child = spawn('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath], {
      stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    })
    worker.child.stderr.setEncoding('utf8')
    worker.child.stderr.on('data', (chunk) => { worker.stderr = (worker.stderr + chunk).slice(-3000) })
    worker.child.on('error', (error) => worker.failAll(error))
    worker.child.on('exit', (code, signal) => {
      worker.ready = false
      worker.failAll(new Error(`桌面助手已退出（code=${code}, signal=${signal || ''}）${worker.stderr ? '：' + worker.stderr.trim().slice(-2500) : ''}`))
    })
    worker.rl = createInterface({ input: worker.child.stdout, crlfDelay: Infinity })
    worker.rl.on('line', (line) => {
      let message
      try { message = JSON.parse(line) } catch { return }
      if (message?.ready) { worker.ready = true; return }
      const pending = worker.pending.get(String(message?.id))
      if (!pending) return
      worker.pending.delete(String(message.id))
      clearTimeout(pending.timer)
      if (message.ok === false) pending.reject(new Error(message.error || '桌面助手返回失败'))
      else pending.resolve(message)
    })
    try {
      await worker.waitReady(timeoutMs)
      return worker
    } catch (error) {
      worker.dispose()
      throw error
    }
  }

  waitReady(timeoutMs) {
    if (this.ready) return Promise.resolve()
    return new Promise((resolve, reject) => {
      const started = Date.now()
      const timer = setTimeout(() => reject(new Error(`桌面助手在 ${timeoutMs}ms 内未就绪${this.stderr ? '：' + this.stderr.trim().slice(-500) : ''}`)), timeoutMs)
      const tick = () => {
        if (this.ready) { clearTimeout(timer); resolve(); return }
        if (this.disposed || this.child?.exitCode !== null) { clearTimeout(timer); reject(new Error(`桌面助手提前退出${this.stderr ? '：' + this.stderr.trim().slice(-500) : ''}`)); return }
        if (Date.now() - started > timeoutMs) return // timer 负责拒绝
        setTimeout(tick, 10)
      }
      tick()
    })
  }

  request(command, timeoutMs) {
    if (this.disposed || !this.child || this.child.exitCode !== null) return Promise.reject(new Error('桌面助手不可用'))
    const id = String(this.nextId++)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error(`桌面助手未在 ${timeoutMs}ms 内返回`))
      }, Math.max(1, timeoutMs))
      this.pending.set(id, { resolve, reject, timer })
      this.child.stdin.write(`${command}\t${id}\n`, (error) => {
        if (!error) return
        const pending = this.pending.get(id)
        if (!pending) return
        this.pending.delete(id)
        clearTimeout(pending.timer)
        pending.reject(error)
      })
    })
  }

  async listIcons(timeoutMs = 4000) {
    const result = await this.request('list', timeoutMs)
    return normalizeDesktopIcons(result.icons)
  }

  async controls(handle, maxElements = DESKTOP_SNAPSHOT_MAX_ELEMENTS, maxDepth = DESKTOP_SNAPSHOT_MAX_DEPTH, timeoutMs = 2000) {
    const result = await this.request(`controls\t${handle}\t${maxElements}\t${maxDepth}`, timeoutMs)
    return result
  }

  failAll(error) {
    for (const [, pending] of this.pending) {
      clearTimeout(pending.timer)
      pending.reject(error)
    }
    this.pending.clear()
  }

  dispose() {
    if (this.disposePromise) return this.disposePromise
    this.disposed = true
    this.failAll(new Error('桌面助手已关闭'))
    const child = this.child
    const dir = this.dir
    this.dir = ''
    this.disposePromise = (async () => {
      try { this.rl?.close() } catch { /* already closed */ }
      try { child?.stdin.end() } catch { /* already closed */ }
      if (child && child.exitCode === null && child.signalCode === null) {
        // 先等进程真正退出再删临时目录；Windows 上被占用的脚本文件会让 rm 失败并留下空壳目录。
        const exited = new Promise((resolve) => child.once('exit', resolve))
        try { child.kill() } catch { /* already exited */ }
        await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 1000))])
      }
      if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 }).catch(() => {})
    })()
    return this.disposePromise
  }
}

/**
 * 点击桌面图标后的唯一等待窗。依赖都可替换，便于验证“候选出现太晚也绝不返回控件”。
 * 到 deadline 仍未拿到，会关闭助手并返回 null；不创建任何后续定时器。
 */
export async function controlsWithinDeadline({ worker, handle, deadline, now = () => performance.now() }) {
  const remaining = deadline - now()
  if (!(remaining > 0)) return null
  let timer
  try {
    const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve(null), remaining) })
    const result = await Promise.race([
      worker.controls(handle, DESKTOP_SNAPSHOT_MAX_ELEMENTS, DESKTOP_SNAPSHOT_MAX_DEPTH, Math.max(1, Math.ceil(remaining))),
      timeout,
    ])
    if (!result || now() > deadline) return null
    return result
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}
