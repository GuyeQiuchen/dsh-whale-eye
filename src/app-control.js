// 应用级控制：按注册入口启动、按窗口标题/进程选择并切前台或关闭。
// 所有动作都是一次性同步调用，不保留后台等待器；回执和状态清理由 tools.js 的同一条链负责。
import { execFile } from 'node:child_process'
import { basename } from 'node:path'
import { promisify } from 'node:util'
import { isShellSurface } from './desktop.js'

export const APP_OPEN_WAIT_MS = 250
export const APP_CLOSE_WAIT_MS = 800

const execFileAsync = promisify(execFile)

function cleanName(value) {
  return String(value ?? '').replace(/\0/g, '').trim()
}

function processName(path) {
  const raw = String(path ?? '').trim()
  if (!raw) return ''
  return basename(raw.replace(/\\/g, '/'))
}

/** Add process names to listWindows() rows without exposing Windows paths in tool output. */
export function enrichAppWindows(windows, imageByPid) {
  const names = new Map()
  return (Array.isArray(windows) ? windows : []).map((win) => {
    const pid = Number(win?.pid) || 0
    if (pid && !names.has(pid)) {
      let image = ''
      try { image = imageByPid(pid) || '' } catch { /* protected process: leave the name unknown */ }
      names.set(pid, processName(image))
    }
    return { ...win, process: names.get(pid) || '' }
  })
}

/** Only real visible application windows; shell surfaces and untitled helper windows are not candidates. */
export function appWindowRows(windows) {
  return (Array.isArray(windows) ? windows : []).filter((win) => {
    if (!win) return false
    if (isShellSurface(win)) return false
    return Boolean(cleanName(win.title))
  })
}

function matchScore(win, query) {
  const q = cleanName(query).toLowerCase()
  if (!q) return 0
  const title = cleanName(win.title).toLowerCase()
  const process = cleanName(win.process).toLowerCase()
  const stem = process.endsWith('.exe') ? process.slice(0, -4) : process
  if (title === q) return 100
  if (process === q || stem === q) return 90
  if (title.includes(q)) return 70
  if (process.includes(q) || (stem && stem.includes(q))) return 60
  return 0
}

/**
 * Select visible top-level windows by an optional exact PID and/or a title/process substring.
 * Name matching is case-insensitive and ranked, but multiple equal matches are returned for the model to choose.
 */
export function selectAppWindows(windows, { name, pid } = {}) {
  const hasPid = pid !== undefined && pid !== null
  const hasName = cleanName(name) !== ''
  if (!hasPid && !hasName) return { ok: false, error: '需要 name（窗口标题或进程名的一部分）或 pid；未操作' }
  let numericPid = 0
  if (hasPid) {
    numericPid = Number(pid)
    if (!Number.isInteger(numericPid) || numericPid <= 0 || numericPid > 0xffffffff) {
      return { ok: false, error: `pid 不合法：${pid}；未操作` }
    }
  }
  let rows = appWindowRows(windows)
  if (hasPid) rows = rows.filter((win) => Number(win.pid) === numericPid)
  let scored = rows.map((win) => ({ win, score: hasName ? matchScore(win, name) : 100 })).filter((item) => item.score > 0)
  if (scored.length === 0) {
    return { ok: false, error: `没有找到${hasPid ? ` PID ${numericPid}` : ''}${hasPid && hasName ? ' 且' : ''}${hasName ? `匹配「${cleanName(name)}」` : ''}的可见应用窗口；未操作`, candidates: [] }
  }
  scored.sort((a, b) => b.score - a.score || Number(a.win.pid) - Number(b.win.pid) || String(a.win.title).localeCompare(String(b.win.title)))
  const best = scored[0].score
  const top = scored.filter((item) => item.score === best).map((item) => item.win)
  return { ok: top.length === 1, windows: top, candidates: scored.map((item) => item.win), score: best }
}

export function describeAppWindow(win) {
  if (!win) return ''
  const process = cleanName(win.process) || '进程名未知'
  const title = cleanName(win.title) || '无标题'
  return `PID ${win.pid ?? '?'} · ${process} · 「${title}」${win.minimized ? '（已最小化）' : ''}`
}

export function formatAppWindows(windows, limit = 60) {
  const rows = appWindowRows(windows).sort((a, b) => Number(a.pid) - Number(b.pid) || String(a.title).localeCompare(String(b.title)))
  if (!rows.length) return '可见应用窗口 0 个'
  const shown = rows.slice(0, limit)
  return [
    `可见应用窗口 ${rows.length} 个${rows.length > shown.length ? `（只列前 ${shown.length} 个）` : ''}`,
    ...shown.map((win, i) => `W${i + 1} ${describeAppWindow(win)}`),
  ].join('\n')
}

export function formatAmbiguousSelection(selection, action) {
  const rows = (selection?.windows?.length ? selection.windows : selection?.candidates ?? []).slice(0, 12)
  return [
    `未${action}：匹配结果不唯一，请给更准确的 name（窗口标题或进程名）或 pid`,
    ...rows.map((win) => `- ${describeAppWindow(win)}`),
  ].join('\n')
}

const LAUNCH_SCRIPT = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
function Return-Result($value) { $value | ConvertTo-Json -Depth 6 -Compress; exit 0 }
try {
  $payload = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('__PAYLOAD__')) | ConvertFrom-Json
  $name = ([string]$payload.name).Trim()
  if (-not $name) { Return-Result @{ ok = $false; code = 'empty-name'; error = '需要非空的应用名、可执行文件名或路径；未启动' } }
  $item = Get-Item -LiteralPath $name -ErrorAction SilentlyContinue
  if ($null -ne $item) {
    Start-Process -FilePath $item.FullName
    Return-Result @{ ok = $true; kind = 'path'; target = $item.FullName; requested = $name }
  }
  $commands = @(Get-Command -Name $name -CommandType Application -ErrorAction SilentlyContinue)
  if ($commands.Count -gt 0) {
    $command = $commands[0]
    Start-Process -FilePath $command.Source
    Return-Result @{ ok = $true; kind = 'executable'; target = [string]$command.Source; requested = $name }
  }
  $apps = @(Get-StartApps)
  $exact = @($apps | Where-Object { ([string]$_.Name).Trim() -ieq $name })
  if ($exact.Count -eq 0) {
    $exact = @($apps | Where-Object { ([string]$_.Name).IndexOf($name, [System.StringComparison]::OrdinalIgnoreCase) -ge 0 })
  }
  if ($exact.Count -gt 1) {
    $names = @($exact | Select-Object -First 12 | ForEach-Object { [string]$_.Name })
    Return-Result @{ ok = $false; code = 'ambiguous'; error = ('名称匹配到多个已登记应用，未启动：' + ($names -join '、')) }
  }
  if ($exact.Count -eq 1) {
    $app = $exact[0]
    $appId = [string]$app.AppID
    Start-Process -FilePath 'explorer.exe' -ArgumentList ('"shell:AppsFolder\\' + $appId.Replace('"', '') + '"')
    Return-Result @{ ok = $true; kind = 'registered'; target = [string]$app.Name; appId = $appId; requested = $name }
  }
  Return-Result @{ ok = $false; code = 'not-found'; error = ('没有找到应用「' + $name + '」：不是现有文件、PATH 中的可执行文件，也不在 Windows 的开始菜单登记里；未启动') }
} catch {
  Return-Result @{ ok = $false; code = 'launcher-error'; error = [string]$_.Exception.Message }
}
`

export function buildLauncherScript(name) {
  const payload = Buffer.from(JSON.stringify({ name: cleanName(name) }), 'utf8').toString('base64')
  return LAUNCH_SCRIPT.replace('__PAYLOAD__', payload)
}

/** Resolve and launch one application through Windows' normal shell registrations. */
export async function launchRegisteredApp(name, { runner = execFileAsync, timeout = 15000 } = {}) {
  const script = buildLauncherScript(name)
  try {
    const { stdout } = await runner('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], {
      timeout, maxBuffer: 1024 * 1024, windowsHide: true,
    })
    const lines = String(stdout ?? '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
    const parsed = JSON.parse(lines.at(-1) ?? '{}')
    return parsed && typeof parsed === 'object' ? parsed : { ok: false, error: '启动助手没有返回有效结果；无法确认是否已启动' }
  } catch (error) {
    const timedOut = Boolean(error?.killed || error?.signal || /timed out/i.test(String(error?.message ?? '')))
    return { ok: false, uncertain: timedOut, error: `启动助手失败：${error?.message || error}${timedOut ? '；启动请求是否已发出未知，未重试' : ''}` }
  }
}

export function processAlive(pid, kill = process.kill) {
  try {
    kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

/** Force-terminate one PID. Resolves only after the OS no longer reports it alive or the grace timeout expires. */
export async function terminateProcessByPid(pid, { kill = process.kill, alive = processAlive, sleep, timeoutMs = APP_CLOSE_WAIT_MS } = {}) {
  const id = Number(pid)
  if (!Number.isInteger(id) || id <= 0) return { ok: false, error: `PID 不合法：${pid}` }
  try {
    kill(id, 'SIGKILL')
  } catch (error) {
    if (error?.code === 'ESRCH') return { ok: true, alreadyGone: true }
    return { ok: false, error: `强制结束 PID ${id} 失败：${error?.message || error}` }
  }
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (!alive(id, kill)) return { ok: true }
    if (sleep) await sleep(25)
    else await new Promise((resolve) => setTimeout(resolve, 25))
  }
  return { ok: !alive(id, kill), error: alive(id, kill) ? `强制结束请求已发给 PID ${id}，但 ${timeoutMs}ms 内进程仍存在` : undefined }
}
