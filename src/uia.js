// 前台窗口 UI Automation 读取：只做一个有界的只读快照。
// PowerShell 放在独立进程里，UIA 卡住或窗口消失不会拖住眼睛的主流程。
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { normalizeControlLimits } from './controls.js'

const execFileAsync = promisify(execFile)
const UIA_TIMEOUT_MS = 12000
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024

const POWERSHELL_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)

Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes

Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class DshWhaleEyeUiaNative
{
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int maxCount);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr hWnd, StringBuilder text, int maxCount);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);
    [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr value);
    [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();

    public static void EnableDpiAwareness()
    {
        try { if (SetProcessDpiAwarenessContext(new IntPtr(-4))) return; } catch { }
        try { SetProcessDPIAware(); } catch { }
    }
}
'@

[DshWhaleEyeUiaNative]::EnableDpiAwareness()

$maxElements = 120
if ($env:DSH_WHALE_MAX_ELEMENTS) {
    try { $maxElements = [Math]::Max(1, [Math]::Min(300, [int]$env:DSH_WHALE_MAX_ELEMENTS)) } catch { }
}
$maxDepth = 10
if ($env:DSH_WHALE_MAX_DEPTH) {
    try { $maxDepth = [Math]::Max(0, [Math]::Min(20, [int]$env:DSH_WHALE_MAX_DEPTH)) } catch { }
}

$script:maxElements = $maxElements
$script:collectLimit = $maxElements + 1
$script:maxDepth = $maxDepth
$script:maxNodes = [Math]::Min(4000, [Math]::Max(600, $maxElements * 10))
$script:controls = New-Object System.Collections.Generic.List[object]
$script:visited = 0
$script:truncated = $false

$interactiveTypes = @(
    'Button', 'CheckBox', 'ComboBox', 'Edit', 'Hyperlink', 'ListItem', 'MenuItem',
    'RadioButton', 'TabItem', 'TreeItem', 'Slider', 'Spinner', 'SplitButton'
)

function Add-ControlRow {
    param($element, [int]$depth)

    try {
        $current = $element.Current
        $type = ''
        try { $type = ($current.ControlType.ProgrammaticName -replace '^ControlType\.', '') } catch { }
        $name = ''
        try { $name = ([string]$current.Name -replace '\s+', ' ').Trim() } catch { }

        if (-not $name -and ($interactiveTypes -notcontains $type)) { return }

        $isOffscreen = $false
        try { $isOffscreen = [bool]$current.IsOffscreen } catch { }
        if ($isOffscreen) { return }

        $rect = $current.BoundingRectangle
        foreach ($value in @($rect.X, $rect.Y, $rect.Width, $rect.Height)) {
            if ([double]::IsNaN($value) -or [double]::IsInfinity($value)) { return }
        }
        if ($rect.Width -lt 1 -or $rect.Height -lt 1) { return }

        $script:controls.Add([pscustomobject]@{
            name = $name
            type = $type
            x = [int][Math]::Round($rect.X)
            y = [int][Math]::Round($rect.Y)
            width = [int][Math]::Round($rect.Width)
            height = [int][Math]::Round($rect.Height)
            enabled = [bool]$current.IsEnabled
            focused = [bool]$current.HasKeyboardFocus
            depth = $depth
        })
    } catch { }
}

function Walk-Controls {
    param($parent, [int]$depth)

    if ($depth -gt $script:maxDepth -or $script:truncated) { return }

    $child = $null
    try { $child = $script:walker.GetFirstChild($parent) } catch { return }

    while ($null -ne $child) {
        if ($script:truncated) { return }

        $script:visited++

        Add-ControlRow $child $depth
        if ($script:controls.Count -ge $script:collectLimit) {
            $script:truncated = $true
            return
        }

        if ($script:visited -ge $script:maxNodes) {
            $script:truncated = $true
            return
        }

        if ($depth -lt $script:maxDepth) {
            Walk-Controls $child ($depth + 1)
            if ($script:truncated) { return }
        }

        try { $child = $script:walker.GetNextSibling($child) } catch { break }
    }
}

$window = $null
$result = $null

try {
    $hwnd = [DshWhaleEyeUiaNative]::GetForegroundWindow()
    if ($hwnd -eq [IntPtr]::Zero) {
        throw '没有前台窗口'
    }

    $titleBuilder = New-Object System.Text.StringBuilder 512
    [void][DshWhaleEyeUiaNative]::GetWindowText($hwnd, $titleBuilder, $titleBuilder.Capacity)
    $classBuilder = New-Object System.Text.StringBuilder 256
    [void][DshWhaleEyeUiaNative]::GetClassName($hwnd, $classBuilder, $classBuilder.Capacity)
    $processId = [uint32]0
    [void][DshWhaleEyeUiaNative]::GetWindowThreadProcessId($hwnd, [ref]$processId)

    $processName = ''
    try {
        $processName = (Get-Process -Id ([int]$processId) -ErrorAction Stop).ProcessName + '.exe'
    } catch { }

    $window = [pscustomobject]@{
        title = $titleBuilder.ToString()
        class = $classBuilder.ToString()
        process = $processName
    }

    $root = [System.Windows.Automation.AutomationElement]::FromHandle($hwnd)
    if ($null -eq $root) {
        throw '前台窗口没有 UI Automation 根节点'
    }

    $script:walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
    Walk-Controls $root 0

    $truncated = $script:truncated
    if ($script:controls.Count -gt $script:maxElements) {
        $script:controls.RemoveAt($script:controls.Count - 1)
        $truncated = $true
    }

    $result = [pscustomobject]@{
        ok = $true
        window = $window
        controls = $script:controls.ToArray()
        truncated = [bool]$truncated
        visited = $script:visited
        error = $null
    }
} catch {
    $message = $_.Exception.Message
    try { $message = "$message (script line $($_.InvocationInfo.ScriptLineNumber))" } catch { }
    $result = [pscustomobject]@{
        ok = $false
        window = $window
        controls = @()
        truncated = [bool]$script:truncated
        visited = $script:visited
        error = $message
    }
}

$result | ConvertTo-Json -Depth 6 -Compress
`

function errorText(error) {
  if (error?.killed) return `读取超时（${UIA_TIMEOUT_MS}ms）`
  const stderr = String(error?.stderr ?? '').trim()
  if (stderr) return stderr.split(/\r?\n/).slice(-3).join(' ')
  return error?.message || String(error)
}

/**
 * Read the current foreground window's visible UI Automation controls.
 * The foreground window is captured by the helper itself, so there is no
 * plugin-side window handle that can race with the foreground changing.
 */
export async function readForegroundControls(args = {}) {
  if (process.platform !== 'win32') {
    return { ok: false, error: '前台控件读取只支持 Windows' }
  }

  const limits = normalizeControlLimits(args)
  const encoded = Buffer.from(POWERSHELL_SCRIPT, 'utf16le').toString('base64')

  try {
    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
      {
        encoding: 'utf8',
        windowsHide: true,
        timeout: UIA_TIMEOUT_MS,
        maxBuffer: MAX_OUTPUT_BYTES,
        env: {
          ...process.env,
          DSH_WHALE_MAX_ELEMENTS: String(limits.maxElements),
          DSH_WHALE_MAX_DEPTH: String(limits.maxDepth),
        },
      },
    )

    const text = String(stdout ?? '').replace(/^\uFEFF/, '').trim()
    if (!text) {
      return { ok: false, error: 'UI Automation 没有返回内容', limits }
    }

    const payload = JSON.parse(text)
    return { ...payload, limits }
  } catch (error) {
    return { ok: false, error: errorText(error), limits }
  }
}
