// 前台窗口 UI Automation：有界只读快照，以及按控件执行一批动作。
// PowerShell 放在独立进程里，UIA 卡住或窗口消失不会拖住眼睛的主流程。
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { normalizeControlLimits } from './controls.js'

const execFileAsync = promisify(execFile)
const UIA_TIMEOUT_MS = 12000
const ACTION_TIMEOUT_BASE_MS = 15000
const ACTION_TIMEOUT_PER_STEP_MS = 4000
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

$maxElements = 300
if ($env:DSH_WHALE_MAX_ELEMENTS) {
    try { $maxElements = [Math]::Max(1, [Math]::Min(300, [int]$env:DSH_WHALE_MAX_ELEMENTS)) } catch { }
}
$maxDepth = 20
if ($env:DSH_WHALE_MAX_DEPTH) {
    try { $maxDepth = [Math]::Max(0, [Math]::Min(20, [int]$env:DSH_WHALE_MAX_DEPTH)) } catch { }
}

$script:maxElements = $maxElements
$script:collectLimit = $maxElements + 1
$script:maxDepth = $maxDepth
$script:maxNodes = [Math]::Min(4000, [Math]::Max(600, $maxElements * 10))
$script:controls = New-Object System.Collections.Generic.List[object]
$script:nodes = New-Object System.Collections.Generic.List[object]
$script:visited = 0
$script:truncated = $false
$script:pathCounter = 0

$interactiveTypes = @(
    'Button', 'CheckBox', 'ComboBox', 'Edit', 'Hyperlink', 'ListItem', 'MenuItem',
    'RadioButton', 'TabItem', 'TreeItem', 'Slider', 'Spinner', 'SplitButton'
)

function Get-WindowMeta {
    param([IntPtr]$hwnd)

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

    return [pscustomobject]@{
        title = $titleBuilder.ToString()
        class = $classBuilder.ToString()
        process = $processName
    }
}

function Add-ControlRow {
    param($element, [int]$depth, [string]$nodePath, $parentNode)

    try {
        $current = $element.Current
        $type = ''
        try { $type = ($current.ControlType.ProgrammaticName -replace '^ControlType\.', '') } catch { }
        $name = ''
        try { $name = ([string]$current.Name -replace '\s+', ' ').Trim() } catch { }
        $automationId = ''
        try { $automationId = ([string]$current.AutomationId -replace '\s+', ' ').Trim() } catch { }

        if (-not $name -and ($interactiveTypes -notcontains $type)) { return $null }

        $isOffscreen = $false
        try { $isOffscreen = [bool]$current.IsOffscreen } catch { }
        if ($isOffscreen) { return $null }

        $rect = $current.BoundingRectangle
        foreach ($value in @($rect.X, $rect.Y, $rect.Width, $rect.Height)) {
            if ([double]::IsNaN($value) -or [double]::IsInfinity($value)) { return $null }
        }
        if ($rect.Width -lt 1 -or $rect.Height -lt 1) { return $null }

        $summary = [pscustomobject]@{
            type = $type
            name = $name
            automationId = $automationId
        }
        $ancestors = @()
        if ($null -ne $parentNode) {
            $ancestors = @($parentNode.ancestors) + @($parentNode.summary)
            if ($ancestors.Count -gt 8) {
                $ancestors = @($ancestors[($ancestors.Count - 8)..($ancestors.Count - 1)])
            }
        }

        $node = [pscustomobject]@{
            element = $element
            summary = $summary
            ancestors = $ancestors
            name = $name
            type = $type
            automationId = $automationId
            x = [int][Math]::Round($rect.X)
            y = [int][Math]::Round($rect.Y)
            width = [int][Math]::Round($rect.Width)
            height = [int][Math]::Round($rect.Height)
            enabled = [bool]$current.IsEnabled
            focused = [bool]$current.HasKeyboardFocus
            depth = $depth
            path = $nodePath
        }

        $script:nodes.Add($node)
        $script:controls.Add([pscustomobject]@{
            name = $node.name
            type = $node.type
            automationId = $node.automationId
            x = $node.x
            y = $node.y
            width = $node.width
            height = $node.height
            enabled = $node.enabled
            focused = $node.focused
            depth = $node.depth
        })
        return $node
    } catch { return $null }
}

function Walk-Controls {
    param($parent, [int]$depth, [string]$parentPath, $parentNode)

    if ($depth -gt $script:maxDepth -or $script:truncated) { return }

    $child = $null
    try { $child = $script:walker.GetFirstChild($parent) } catch { return }

    while ($null -ne $child) {
        if ($script:truncated) { return }

        $script:visited++

        $script:pathCounter++
        $childPath = "$parentPath/$($script:pathCounter)"
        $node = Add-ControlRow $child $depth $childPath $parentNode
        if ($script:controls.Count -ge $script:collectLimit) {
            $script:truncated = $true
            return
        }

        if ($script:visited -ge $script:maxNodes) {
            $script:truncated = $true
            return
        }

        if ($depth -lt $script:maxDepth) {
            Walk-Controls $child ($depth + 1) $childPath $node
            if ($script:truncated) { return }
        }

        try { $child = $script:walker.GetNextSibling($child) } catch { break }
    }
}

function Get-Snapshot {
    $script:controls = New-Object System.Collections.Generic.List[object]
    $script:nodes = New-Object System.Collections.Generic.List[object]
    $script:visited = 0
    $script:truncated = $false
    $script:pathCounter = 0

    $hwnd = [DshWhaleEyeUiaNative]::GetForegroundWindow()
    if ($hwnd -eq [IntPtr]::Zero) {
        throw '没有前台窗口'
    }

    $window = Get-WindowMeta $hwnd
    $root = [System.Windows.Automation.AutomationElement]::FromHandle($hwnd)
    if ($null -eq $root) {
        throw '前台窗口没有 UI Automation 根节点'
    }

    $script:walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
    Walk-Controls $root 0 '' $null

    $truncated = $script:truncated
    if ($script:controls.Count -gt $script:maxElements) {
        $script:controls.RemoveAt($script:controls.Count - 1)
        $script:nodes.RemoveAt($script:nodes.Count - 1)
        $truncated = $true
    }

    return [pscustomobject]@{
        ok = $true
        window = $window
        controls = $script:controls.ToArray()
        nodes = $script:nodes.ToArray()
        truncated = [bool]$truncated
        visited = $script:visited
        handle = $hwnd
    }
}

function Find-Target {
    param($nodes, $target)

    $found = New-Object System.Collections.Generic.List[object]
    foreach ($node in $nodes) {
        $matched = $true
        if ($null -ne $target.name -and $node.name -ne [string]$target.name) { $matched = $false }
        if ($null -ne $target.type -and $node.type -ne [string]$target.type) { $matched = $false }
        if ($null -ne $target.automationId -and $node.automationId -ne [string]$target.automationId) { $matched = $false }
        if ($null -ne $target.path -and $node.path -ne [string]$target.path) { $matched = $false }
        if ($matched) { $found.Add($node) }
    }
    return $found.ToArray()
}

function Get-NodePath {
    param($node)

    if ($null -eq $node) { return @() }
    $items = New-Object System.Collections.Generic.List[object]
    if ($null -ne $node.ancestors) {
        foreach ($ancestor in @($node.ancestors)) { $items.Add($ancestor) }
    }
    $items.Add($node.summary)
    return $items.ToArray()
}

function Invoke-NodeAction {
    param($node, [string]$action, $value)

    $element = $node.element
    $pattern = $null

    switch ($action) {
        'invoke' {
            if (-not $element.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$pattern)) {
                $script:actionErrorCode = 'PATTERN_UNSUPPORTED'
                throw '该控件不支持 Invoke（可改用 focus，或用 screen_click 点坐标）'
            }
            ([System.Windows.Automation.InvokePattern]$pattern).Invoke()
        }
        'setValue' {
            if (-not $element.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$pattern)) {
                $script:actionErrorCode = 'PATTERN_UNSUPPORTED'
                throw '该控件不支持 ValuePattern，不能写入文本'
            }
            ([System.Windows.Automation.ValuePattern]$pattern).SetValue([string]$value)
        }
        'toggle' {
            if (-not $element.TryGetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern, [ref]$pattern)) {
                $script:actionErrorCode = 'PATTERN_UNSUPPORTED'
                throw '该控件不支持 Toggle（可改用 invoke，或用 screen_click）'
            }
            ([System.Windows.Automation.TogglePattern]$pattern).Toggle()
        }
        'select' {
            if (-not $element.TryGetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern, [ref]$pattern)) {
                $script:actionErrorCode = 'PATTERN_UNSUPPORTED'
                throw '该控件不支持 SelectionItem（可改用 invoke，或用 screen_click）'
            }
            ([System.Windows.Automation.SelectionItemPattern]$pattern).Select()
        }
        'expand' {
            if (-not $element.TryGetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern, [ref]$pattern)) {
                $script:actionErrorCode = 'PATTERN_UNSUPPORTED'
                throw '该控件不支持 ExpandCollapse'
            }
            ([System.Windows.Automation.ExpandCollapsePattern]$pattern).Expand()
        }
        'collapse' {
            if (-not $element.TryGetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern, [ref]$pattern)) {
                $script:actionErrorCode = 'PATTERN_UNSUPPORTED'
                throw '该控件不支持 ExpandCollapse'
            }
            ([System.Windows.Automation.ExpandCollapsePattern]$pattern).Collapse()
        }
        'focus' {
            $element.SetFocus()
        }
        default {
            $script:actionErrorCode = 'ACTION_UNSUPPORTED'
            throw "不支持的 action：$action"
        }
    }
}

$actionFile = $env:DSH_WHALE_ACTIONS_FILE

if ($actionFile) {
    $steps = @()
    $completed = 0
    $failedIndex = -1
    $failedAction = ''
    $failedTarget = $null
    $failedNode = $null
    $script:actionErrorCode = ''
    $delay = 120
    $snap = $null
    $timings = New-Object System.Collections.Generic.List[object]
    $currentStep = 0
    $currentStartedAt = $null
    $failedAt = $null

    try {
        $json = [System.IO.File]::ReadAllText($actionFile, [System.Text.Encoding]::UTF8)
        $spec = $json | ConvertFrom-Json
        $rawSteps = $spec.steps
        if ($rawSteps -is [System.Array]) { $steps = $rawSteps } elseif ($null -ne $rawSteps) { $steps = @($rawSteps) }
        if ($spec.stepDelayMs -ne $null) {
            $delay = [Math]::Max(0, [Math]::Min(2000, [int]$spec.stepDelayMs))
        }
        if ($steps.Count -eq 0) { throw '没有要执行的步骤' }

        $snap = Get-Snapshot

        for ($i = 0; $i -lt $steps.Count; $i++) {
            $step = $steps[$i]
            $action = [string]$step.action
            $currentStep = $i + 1
            $currentStartedAt = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()

            if ($action -eq 'wait') {
                $ms = 300
                if ($step.ms -ne $null) { $ms = [Math]::Max(0, [Math]::Min(60000, [int]$step.ms)) }
                if ($ms -gt 0) { Start-Sleep -Milliseconds $ms }
                $completed++
                $completedAt = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
                $timings.Add([pscustomobject]@{
                    step = $currentStep
                    startedAt = $currentStartedAt
                    actionDoneAt = $currentStartedAt
                    completedAt = $completedAt
                })
                continue
            }

            $currentHandle = [DshWhaleEyeUiaNative]::GetForegroundWindow()
            if ($currentHandle -ne $snap.handle) {
                $snap = Get-Snapshot
            }

            $target = $step.target
            $found = @(Find-Target $snap.nodes $target)

            if ($found.Count -eq 0) {
                $snap = Get-Snapshot
                $found = @(Find-Target $snap.nodes $target)
            }

            if ($found.Count -eq 0) {
                $failedIndex = $i
                $failedAction = $action
                $failedTarget = $target
                $script:actionErrorCode = 'TARGET_NOT_FOUND'
                throw '找不到匹配的控件'
            }

            $nth = 0
            if ($null -ne $target.nth) { $nth = [int]$target.nth }

            if ($found.Count -gt 1 -and $null -eq $target.nth) {
                $failedIndex = $i
                $failedAction = $action
                $failedTarget = $target
                $script:actionErrorCode = 'TARGET_AMBIGUOUS'
                throw "匹配到 $($found.Count) 个控件，请用 nth 指定（从 0 开始）"
            }
            if ($nth -lt 0 -or $nth -ge $found.Count) {
                $failedIndex = $i
                $failedAction = $action
                $failedTarget = $target
                $script:actionErrorCode = 'TARGET_NOT_FOUND'
                throw "nth=$nth 超出匹配数 $($found.Count)"
            }

            $node = $found[$nth]
            $value = $null
            if ($action -eq 'setValue') { $value = [string]$step.value }
            $failedIndex = $i
            $failedAction = $action
            $failedTarget = $target
            $failedNode = $node
            $script:actionErrorCode = 'ACTION_FAILED'

            Invoke-NodeAction $node $action $value
            $actionDoneAt = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
            $completed++
            if ($delay -gt 0) { Start-Sleep -Milliseconds $delay }
            $timings.Add([pscustomobject]@{
                step = $currentStep
                startedAt = $currentStartedAt
                actionDoneAt = $actionDoneAt
                completedAt = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
            })
        }

        $result = [pscustomobject]@{
            ok = $true
            completed = $completed
            steps = $steps.Count
            window = $snap.window
            failedStep = 0
            action = $null
            target = $null
            error = $null
            errorCode = $null
            nodePath = @()
            focusPath = @()
            stepTimings = $timings.ToArray()
            failedAt = $null
        }
    } catch {
        $message = $_.Exception.Message
        try { $message = "$message (script line $($_.InvocationInfo.ScriptLineNumber))" } catch { }

        $failedAt = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
        if ($currentStep -gt 0 -and $null -ne $currentStartedAt) {
            $hasTiming = $false
            foreach ($t in $timings) { if ($t.step -eq $currentStep) { $hasTiming = $true; break } }
            if (-not $hasTiming) {
                $timings.Add([pscustomobject]@{
                    step = $currentStep
                    startedAt = $currentStartedAt
                    actionDoneAt = $null
                    completedAt = $null
                })
            }
        }

        $current = $null
        try { $current = Get-Snapshot } catch { }

        $currentNode = $null
        if ($null -ne $current -and $null -ne $failedTarget) {
            $again = @(Find-Target $current.nodes $failedTarget)
            if ($again.Count -eq 1) {
                $currentNode = $again[0]
            } elseif ($again.Count -gt 1 -and $null -ne $failedTarget.nth) {
                $index = [int]$failedTarget.nth
                if ($index -ge 0 -and $index -lt $again.Count) { $currentNode = $again[$index] }
            }
        }
        if ($null -eq $currentNode -and $null -ne $failedNode) { $currentNode = $failedNode }

        $nodePath = @(Get-NodePath $currentNode)
        $focusPath = @()
        if ($null -ne $current) {
            foreach ($candidate in @($current.nodes)) {
                if ($candidate.focused) {
                    $focusPath = @(Get-NodePath $candidate)
                    break
                }
            }
        }

        $result = [pscustomobject]@{
            ok = $false
            completed = $completed
            steps = $steps.Count
            window = $(if ($null -ne $current) { $current.window } else { $null })
            failedStep = $(if ($failedIndex -ge 0) { $failedIndex + 1 } else { 0 })
            action = $failedAction
            target = $failedTarget
            error = $message
            errorCode = $(if ($script:actionErrorCode) { $script:actionErrorCode } else { 'ACTION_FAILED' })
            nodePath = $nodePath
            focusPath = $focusPath
            stepTimings = $timings.ToArray()
            failedAt = $failedAt
        }
    }

    $result | ConvertTo-Json -Depth 8 -Compress
    return
}

try {
    $snap = Get-Snapshot
    $result = [pscustomobject]@{
        ok = $true
        window = $snap.window
        controls = $snap.controls
        truncated = $snap.truncated
        visited = $snap.visited
        error = $null
    }
} catch {
    $message = $_.Exception.Message
    try { $message = "$message (script line $($_.InvocationInfo.ScriptLineNumber))" } catch { }
    $result = [pscustomobject]@{
        ok = $false
        window = $null
        controls = @()
        truncated = $false
        visited = 0
        error = $message
    }
}

$result | ConvertTo-Json -Depth 6 -Compress
`

function errorText(error, timeoutMs = UIA_TIMEOUT_MS) {
  if (error?.killed) return `读取超时（${timeoutMs}ms）`
  const stderr = String(error?.stderr ?? '').trim()
  if (stderr) return stderr.split(/\r?\n/).slice(-3).join(' ')
  return error?.message || String(error)
}

function powershellArgs(scriptFile) {
  // 脚本已经超过 Windows 命令行长度上限，所以写成临时 .ps1 再执行。
  return ['-NoLogo', '-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-File', scriptFile]
}

async function createScriptDir() {
  const dir = await mkdtemp(path.join(tmpdir(), 'dsh-whale-eye-uia-'))
  const file = path.join(dir, 'uia.ps1')
  await writeFile(file, `\uFEFF${POWERSHELL_SCRIPT}`, 'utf8')
  return { dir, file }
}

function parseOutput(stdout) {
  const text = String(stdout ?? '').replace(/^\uFEFF/, '').trim()
  if (!text) return null
  return JSON.parse(text)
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
  let dir = null

  try {
    const script = await createScriptDir()
    dir = script.dir
    const { stdout } = await execFileAsync(
      'powershell.exe',
      powershellArgs(script.file),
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

    const payload = parseOutput(stdout)
    if (!payload) {
      return { ok: false, error: 'UI Automation 没有返回内容', limits }
    }
    return { ...payload, limits }
  } catch (error) {
    return { ok: false, error: errorText(error), limits }
  } finally {
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

/**
 * Run a short batch of UIA actions against the current foreground window.
 * The whole batch uses one PowerShell process and one initial snapshot; the
 * snapshot is rebuilt only when the foreground changes, a target is missing,
 * or a step fails. Steps are validated by the caller.
 */
export async function runControlActions(steps, options = {}) {
  if (process.platform !== 'win32') {
    return { ok: false, error: '控件操作只支持 Windows' }
  }

  let dir = null
  const limits = normalizeControlLimits(options)
  const timeoutMs = Math.min(
    120000,
    ACTION_TIMEOUT_BASE_MS + steps.length * ACTION_TIMEOUT_PER_STEP_MS,
  )

  try {
    const script = await createScriptDir()
    dir = script.dir
    const actionsFile = path.join(dir, 'actions.json')
    await writeFile(actionsFile, JSON.stringify({ steps, stepDelayMs: options.stepDelayMs ?? 120 }), 'utf8')

    const { stdout } = await execFileAsync(
      'powershell.exe',
      powershellArgs(script.file),
      {
        encoding: 'utf8',
        windowsHide: true,
        timeout: timeoutMs,
        maxBuffer: MAX_OUTPUT_BYTES,
        env: {
          ...process.env,
          DSH_WHALE_ACTIONS_FILE: actionsFile,
          DSH_WHALE_MAX_ELEMENTS: String(limits.maxElements),
          DSH_WHALE_MAX_DEPTH: String(limits.maxDepth),
        },
      },
    )

    const payload = parseOutput(stdout)
    if (!payload) {
      return { ok: false, error: '控件操作没有返回内容' }
    }
    return payload
  } catch (error) {
    return { ok: false, error: errorText(error, timeoutMs) }
  } finally {
    if (dir) {
      await rm(dir, { recursive: true, force: true }).catch(() => {})
    }
  }
}
