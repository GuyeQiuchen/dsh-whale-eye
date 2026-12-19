// Windows 自带 OCR：只读图片文字和包围盒，作为 UIA 控件树看不清/读不到时的补充。
// 运行环境是 Windows 内置的 Windows PowerShell（5.1）和 Windows.Media.Ocr。
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const execFileAsync = promisify(execFile)
const OCR_TIMEOUT_MS = 15000
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024

const POWERSHELL_SCRIPT = String.raw`param([string]$ImagePath)

[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$ErrorActionPreference = 'Stop'

Add-Type -AssemblyName System.Runtime.WindowsRuntime
$null = [Windows.Storage.StorageFile, Windows.Storage, ContentType=WindowsRuntime]
$null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics.Imaging, ContentType=WindowsRuntime]
$null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType=WindowsRuntime]
$null = [Windows.Globalization.Language, Windows.Globalization, ContentType=WindowsRuntime]

$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -like 'IAsyncOperation*'
})[0]

function Await($operation, [Type]$type) {
    $method = $asTaskGeneric.MakeGenericMethod($type)
    $task = $method.Invoke($null, @($operation))
    $task.Wait(-1) | Out-Null
    $task.Result
}

try {
    $file = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync($ImagePath)) ([Windows.Storage.StorageFile])
    $stream = Await ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
    $decoder = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
    $bitmap = Await ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])

    $language = New-Object Windows.Globalization.Language 'zh-Hans'
    $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($language)
    if (-not $engine) {
        $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
    }
    if (-not $engine) {
        throw '没有可用的 Windows OCR 语言包'
    }

    $stopwatch = [System.Diagnostics.Stopwatch]::StartNew()
    $result = Await ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
    $stopwatch.Stop()

    $items = New-Object System.Collections.Generic.List[object]
    foreach ($line in $result.Lines) {
        $words = @($line.Words)
        if ($words.Count -eq 0) { continue }

        $minX = [double]::MaxValue
        $minY = [double]::MaxValue
        $maxX = [double]::MinValue
        $maxY = [double]::MinValue
        foreach ($word in $words) {
            try {
                $rect = $word.BoundingRect
                $x = [double]$rect.X
                $y = [double]$rect.Y
                $w = [double]$rect.Width
                $h = [double]$rect.Height
                if ($x -lt $minX) { $minX = $x }
                if ($y -lt $minY) { $minY = $y }
                if (($x + $w) -gt $maxX) { $maxX = $x + $w }
                if (($y + $h) -gt $maxY) { $maxY = $y + $h }
            } catch { }
        }
        if ($minX -eq [double]::MaxValue) { continue }

        $text = ([string]$line.Text -replace '\s+', ' ').Trim()
        if (-not $text) { continue }

        $items.Add([pscustomobject]@{
            text = $text
            x = [int][math]::Round($minX)
            y = [int][math]::Round($minY)
            width = [int][math]::Round($maxX - $minX)
            height = [int][math]::Round($maxY - $minY)
        })
    }

    try { $bitmap.Dispose() } catch { }
    try { $stream.Dispose() } catch { }

    [pscustomobject]@{
        ok = $true
        language = $engine.RecognizerLanguage.LanguageTag
        recognizeMs = [int]$stopwatch.ElapsedMilliseconds
        lines = $items.ToArray()
        error = $null
    } | ConvertTo-Json -Depth 5 -Compress
} catch {
    [pscustomobject]@{
        ok = $false
        language = $null
        recognizeMs = 0
        lines = @()
        error = $_.Exception.Message
    } | ConvertTo-Json -Compress
}
`

/** 中文 OCR 常把一个词拆成带空格的字符；把中文字符之间的空格压掉，英文单词间保留空格。 */
export function normalizeOcrText(value) {
  let text = String(value ?? '').replace(/\s+/g, ' ').trim()
  text = text.replace(/(?<=[\u3400-\u9fff])\s+(?=[\u3400-\u9fff])/g, '')
  text = text.replace(/\s+([，。！？；：、）】》」』])/g, '$1')
  text = text.replace(/([（【《「『])\s+/g, '$1')
  return text
}

/** 解析 PowerShell 返回的 OCR JSON；返回 null 表示没有可读内容。 */
export function parseOcrOutput(stdout) {
  const raw = String(stdout ?? '').replace(/^\uFEFF/, '').trim()
  if (!raw) return null
  try {
    return JSON.parse(raw)
  } catch {
    return null
  }
}

/**
 * 对一张已经落盘的 PNG 做 Windows OCR。
 * 返回的坐标是图片像素；调用方再按屏幕映射换算。
 */
export async function readScreenText(imagePath, options = {}) {
  if (process.platform !== 'win32') {
    return { ok: false, error: 'Windows OCR 只支持 Windows', lines: [] }
  }
  if (!imagePath) {
    return { ok: false, error: '没有传入图片路径', lines: [] }
  }

  let dir = null
  try {
    dir = await mkdtemp(join(tmpdir(), 'dsh-whale-eye-ocr-'))
    const scriptPath = join(dir, 'ocr.ps1')
    await writeFile(scriptPath, `\uFEFF${POWERSHELL_SCRIPT}`, 'utf8')

    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, imagePath],
      {
        encoding: 'utf8',
        windowsHide: true,
        timeout: OCR_TIMEOUT_MS,
        maxBuffer: MAX_OUTPUT_BYTES,
      },
    )

    const payload = parseOcrOutput(stdout)
    if (!payload) {
      return { ok: false, error: 'Windows OCR 没有返回可解析的内容', lines: [] }
    }
    const lines = Array.isArray(payload.lines) ? payload.lines : []
    const normalized = lines
      .map((line) => ({
        text: normalizeOcrText(line?.text),
        x: Number(line?.x),
        y: Number(line?.y),
        width: Number(line?.width),
        height: Number(line?.height),
      }))
      .filter((line) => line.text && Number.isFinite(line.x) && Number.isFinite(line.y)
        && Number.isFinite(line.width) && Number.isFinite(line.height))
    const maxLines = Number(options.maxLines)
    const limited = Number.isFinite(maxLines) && maxLines > 0 ? normalized.slice(0, maxLines) : normalized
    return {
      ok: payload.ok !== false,
      language: payload.language ?? null,
      recognizeMs: Number(payload.recognizeMs) || 0,
      lines: limited,
      total: normalized.length,
      error: payload.ok === false ? (payload.error || 'Windows OCR 失败') : null,
    }
  } catch (error) {
    const timeout = error?.killed ? `读取超时（${OCR_TIMEOUT_MS}ms）` : null
    const stderr = String(error?.stderr ?? '').trim()
    return {
      ok: false,
      error: timeout ?? (stderr ? stderr.split(/\r?\n/).slice(-2).join(' ') : (error?.message || String(error))),
      lines: [],
    }
  } finally {
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}
