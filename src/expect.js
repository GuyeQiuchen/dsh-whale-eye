// Expectation verifier for desktop actions.
//
// An expectation describes what must be true AFTER an action. Verifiers are
// pure over explicit snapshots so the async lookahead path can be tested
// without Windows. Coordinates for regions and OCR lines are screen pixels.

import { stat } from 'node:fs/promises'
import path from 'node:path'

export const EXPECTATION_TYPES = Object.freeze([
  'resultOk',
  'regionChanged',
  'regionUnchanged',
  'textVisible',
  'textGone',
  'windowTitle',
  'fileExists',
  'fileChanged',
  'all',
  'any',
  'not',
])

const MAX_DEPTH = 4
const MAX_BRANCHES = 8
const MAX_TEXT = 2000
const MAX_PATH = 4096
const DEFAULT_MIN_CHANGED_FRACTION = 0.003
const DEFAULT_PIXEL_THRESHOLD = 24
const TARGET_SAMPLES = 20000

const ok = (extra = {}) => ({ ok: true, ...extra })
const fail = (reason, extra = {}) => ({ ok: false, reason, ...extra })
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

function finiteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value)
}

function validateRegion(region, label = 'region') {
  if (!isObject(region)) return `${label} 需要对象`
  for (const key of ['x', 'y', 'width', 'height']) {
    if (!finiteNumber(region[key])) return `${label}.${key} 需要有限数字`
  }
  if (region.width <= 0 || region.height <= 0) return `${label} 的 width/height 必须大于 0`
  return null
}

function normalizeText(text, caseSensitive) {
  let value = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (!caseSensitive) value = value.toLowerCase()
  return value
}

/** @returns {{ok: true} | {ok: false, reason: string}} */
export function validateExpectation(expectation, depth = 0) {
  if (depth > MAX_DEPTH) return fail('expectation 嵌套太深')
  if (!isObject(expectation)) return fail('expectation 需要对象')
  const type = expectation.type
  if (!EXPECTATION_TYPES.includes(type)) return fail(`不支持的 expectation 类型: ${String(type)}`)

  if (type === 'resultOk') return ok()
  if (type === 'all' || type === 'any') {
    const list = expectation.expectations
    if (!Array.isArray(list) || list.length === 0 || list.length > MAX_BRANCHES) {
      return fail(`${type}.expectations 需要 1–${MAX_BRANCHES} 项`)
    }
    for (let i = 0; i < list.length; i++) {
      const checked = validateExpectation(list[i], depth + 1)
      if (!checked.ok) return fail(`${type}[${i}]: ${checked.reason}`)
    }
    return ok()
  }
  if (type === 'not') return validateExpectation(expectation.expectation, depth + 1)

  if (type === 'regionChanged' || type === 'regionUnchanged') {
    if (expectation.region !== undefined) {
      const error = validateRegion(expectation.region)
      if (error) return fail(error)
    }
    if (expectation.minChangedFraction !== undefined
      && (!finiteNumber(expectation.minChangedFraction) || expectation.minChangedFraction < 0 || expectation.minChangedFraction > 1)) {
      return fail('minChangedFraction 必须在 0–1 之间')
    }
    if (expectation.pixelThreshold !== undefined
      && (!finiteNumber(expectation.pixelThreshold) || expectation.pixelThreshold < 0 || expectation.pixelThreshold > 765)) {
      return fail('pixelThreshold 必须在 0–765 之间')
    }
    return ok()
  }

  if (type === 'textVisible' || type === 'textGone') {
    if (typeof expectation.text !== 'string' || expectation.text.trim() === '') return fail('text 需要非空字符串')
    if (expectation.text.length > MAX_TEXT) return fail(`text 太长（最多 ${MAX_TEXT} 字符）`)
    if (expectation.region !== undefined) {
      const error = validateRegion(expectation.region)
      if (error) return fail(error)
    }
    if (expectation.caseSensitive !== undefined && typeof expectation.caseSensitive !== 'boolean') return fail('caseSensitive 需要布尔值')
    return ok()
  }

  if (type === 'windowTitle') {
    const hasEquals = typeof expectation.equals === 'string'
    const hasContains = typeof expectation.contains === 'string'
    if (!hasEquals && !hasContains) return fail('windowTitle 需要 equals 或 contains 字符串')
    if (hasEquals && hasContains) return fail('windowTitle 的 equals 和 contains 只能给一种')
    const value = hasEquals ? expectation.equals : expectation.contains
    if (!value.trim()) return fail('windowTitle 匹配文本不能为空')
    if (value.length > MAX_TEXT) return fail('windowTitle 匹配文本太长')
    if (expectation.caseSensitive !== undefined && typeof expectation.caseSensitive !== 'boolean') return fail('caseSensitive 需要布尔值')
    return ok()
  }

  if (type === 'fileExists' || type === 'fileChanged') {
    if (typeof expectation.path !== 'string' || !expectation.path.trim()) return fail('path 需要非空字符串')
    if (expectation.path.length > MAX_PATH) return fail('path 太长')
    if (!path.isAbsolute(expectation.path)) return fail('path 必须是绝对路径')
    if (expectation.minSize !== undefined && (!finiteNumber(expectation.minSize) || expectation.minSize < 0)) return fail('minSize 必须是非负数字')
    if (type === 'fileChanged' && expectation.since !== undefined) {
      const since = typeof expectation.since === 'number' ? expectation.since : Date.parse(expectation.since)
      if (!Number.isFinite(since)) return fail('since 必须是时间戳或可解析的时间')
    }
    return ok()
  }

  return fail(`未实现的 expectation 类型: ${type}`)
}

/** Summarize which evidence a (possibly nested) expectation will need. */
export function expectationNeeds(expectation) {
  const needs = { frames: false, ocr: false, window: false, files: false, result: false }
  const visit = (value) => {
    if (!isObject(value)) return
    switch (value.type) {
      case 'regionChanged':
      case 'regionUnchanged':
        needs.frames = true
        break
      case 'textVisible':
      case 'textGone':
        needs.ocr = true
        break
      case 'windowTitle':
        needs.window = true
        break
      case 'fileExists':
      case 'fileChanged':
        needs.files = true
        break
      case 'resultOk':
        needs.result = true
        break
      case 'all':
      case 'any':
        if (Array.isArray(value.expectations)) for (const item of value.expectations) visit(item)
        break
      case 'not':
        visit(value.expectation)
        break
    }
  }
  visit(expectation)
  return needs
}

function frameOf(snapshot, side) {
  return snapshot?.frame ?? snapshot?.frames?.[side] ?? null
}

function mappingOf(snapshot, frame) {
  return frame?.mapping ?? snapshot?.mapping ?? null
}

function regionToFrameRect(region, frame, mapping) {
  if (!frame || !frame.data || !Number.isInteger(frame.width) || !Number.isInteger(frame.height)) return null
  if (!region) return { x: 0, y: 0, width: frame.width, height: frame.height }
  if (!mapping || !finiteNumber(mapping.scaleX) || !finiteNumber(mapping.scaleY)) return null
  const screenX = finiteNumber(mapping.screenX) ? mapping.screenX : 0
  const screenY = finiteNumber(mapping.screenY) ? mapping.screenY : 0
  const left = (region.x - screenX) / mapping.scaleX
  const top = (region.y - screenY) / mapping.scaleY
  const right = (region.x + region.width - screenX) / mapping.scaleX
  const bottom = (region.y + region.height - screenY) / mapping.scaleY
  const x = Math.max(0, Math.floor(left))
  const y = Math.max(0, Math.floor(top))
  const width = Math.min(frame.width, Math.ceil(right)) - x
  const height = Math.min(frame.height, Math.ceil(bottom)) - y
  if (width <= 0 || height <= 0) return null
  return { x, y, width, height }
}

function changedFraction(before, after, expectation) {
  const a = frameOf(before, 'before')
  const b = frameOf(after, 'after')
  if (!a || !b) return { ok: false, reason: '缺少前后截图，无法判断区域变化' }
  if (a.width !== b.width || a.height !== b.height) return { ok: true, changedFraction: 1 }
  const mappingA = mappingOf(before, a)
  const mappingB = mappingOf(after, b)
  const ra = regionToFrameRect(expectation.region, a, mappingA)
  const rb = regionToFrameRect(expectation.region, b, mappingB)
  if (!ra || !rb) return { ok: false, reason: '区域无法映射到截图坐标（缺少 mapping 或区域越界）' }
  const width = Math.min(ra.width, rb.width)
  const height = Math.min(ra.height, rb.height)
  const pixelThreshold = expectation.pixelThreshold ?? DEFAULT_PIXEL_THRESHOLD
  const step = Math.max(1, Math.ceil(Math.sqrt((width * height) / TARGET_SAMPLES)))
  let samples = 0
  let changed = 0
  for (let y = 0; y < height; y += step) {
    for (let x = 0; x < width; x += step) {
      const ia = ((ra.y + y) * a.width + ra.x + x) * 3
      const ib = ((rb.y + y) * b.width + rb.x + x) * 3
      const delta = Math.abs(a.data[ia] - b.data[ib])
        + Math.abs(a.data[ia + 1] - b.data[ib + 1])
        + Math.abs(a.data[ia + 2] - b.data[ib + 2])
      samples += 1
      if (delta > pixelThreshold) changed += 1
    }
  }
  if (samples === 0) return { ok: false, reason: '区域太小，未采样到像素' }
  return { ok: true, changedFraction: changed / samples }
}

/** Expose the frame-region diff for callers that need a freshness guard. */
export function regionChangeInfo(before, after, expectation) {
  return changedFraction(before, after, expectation)
}

function getTitle(snapshot) {
  return snapshot?.foregroundWindow?.title
    ?? snapshot?.foreground?.title
    ?? snapshot?.window?.title
    ?? snapshot?.title
    ?? null
}

function getOcrLines(snapshot) {
  if (snapshot?.ocr?.ok === false) return { ok: false, reason: `OCR 失败: ${snapshot.ocr.error ?? '未知错误'}` }
  const lines = snapshot?.ocrLines ?? snapshot?.ocr?.lines
  if (!Array.isArray(lines)) return { ok: false, reason: '缺少 OCR 文本，无法判断文字' }
  return { ok: true, lines }
}

function lineInRegion(line, region) {
  if (!region) return true
  const x = Number(line?.x)
  const y = Number(line?.y)
  const width = Number(line?.width)
  const height = Number(line?.height)
  if (![x, y, width, height].every(Number.isFinite)) return false
  const cx = x + width / 2
  const cy = y + height / 2
  return cx >= region.x && cx <= region.x + region.width && cy >= region.y && cy <= region.y + region.height
}

function textEvidence(expectation, snapshot) {
  const ocr = getOcrLines(snapshot)
  if (!ocr.ok) return ocr
  const needle = normalizeText(expectation.text, expectation.caseSensitive === true)
  const lines = ocr.lines.filter((line) => lineInRegion(line, expectation.region))
  const hit = lines.find((line) => normalizeText(line?.text, expectation.caseSensitive === true).includes(needle))
  return { ok: true, hit: hit ?? null, checked: lines.length }
}

async function statFile(context, filePath) {
  try {
    const result = typeof context?.fileStat === 'function' ? await context.fileStat(filePath) : await stat(filePath)
    if (result?.isFile?.() === false || result?.isDirectory?.() === true) return { exists: false, reason: '不是文件' }
    return { exists: true, stat: result }
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return { exists: false }
    return { exists: false, error: String(error?.message ?? error) }
  }
}

function parseTime(value) {
  const time = typeof value === 'number' ? value : Date.parse(value)
  return Number.isFinite(time) ? time : null
}

/**
 * Check an expectation against explicit snapshots.
 *
 * context: {
 *   before?: { frame?, mapping?, foregroundWindow?, ocrLines? },
 *   after?:  { frame?, mapping?, foregroundWindow?, ocrLines? },
 *   result?: { ok?: boolean, ... },
 *   actionStartedAt?: number|string,
 *   fileStat?: (path) => Promise<Stat>
 * }
 */
export async function checkExpectation(expectation, context = {}) {
  const checked = validateExpectation(expectation)
  if (!checked.ok) return checked
  const type = expectation.type

  if (type === 'resultOk') {
    const passed = context?.result?.ok === true
    return passed ? ok({ type }) : fail('动作结果没有报告 ok', { type })
  }

  if (type === 'all') {
    for (let i = 0; i < expectation.expectations.length; i++) {
      const result = await checkExpectation(expectation.expectations[i], context)
      if (!result.ok) return { ...result, type, failedIndex: i }
    }
    return ok({ type, checked: expectation.expectations.length })
  }
  if (type === 'any') {
    const reasons = []
    for (let i = 0; i < expectation.expectations.length; i++) {
      const result = await checkExpectation(expectation.expectations[i], context)
      if (result.ok) return { ok: true, type, matchedIndex: i }
      reasons.push(result.reason)
    }
    return fail(`any 没有满足项: ${reasons.join('; ')}`, { type })
  }
  if (type === 'not') {
    const result = await checkExpectation(expectation.expectation, context)
    return result.ok ? fail('not 的内部条件成立', { type }) : ok({ type })
  }

  if (type === 'regionChanged' || type === 'regionUnchanged') {
    const diff = changedFraction(context.before, context.after, expectation)
    if (!diff.ok) return { ...diff, type }
    const min = expectation.minChangedFraction ?? DEFAULT_MIN_CHANGED_FRACTION
    const changed = diff.changedFraction >= min
    const passed = type === 'regionChanged' ? changed : !changed
    const evidence = { type, changedFraction: diff.changedFraction, threshold: min }
    return passed ? ok(evidence) : fail(type === 'regionChanged' ? '区域没有达到变化阈值' : '区域仍然在变化', evidence)
  }

  if (type === 'textVisible' || type === 'textGone') {
    const evidence = textEvidence(expectation, context.after)
    if (!evidence.ok) return { ...evidence, type }
    const passed = type === 'textVisible' ? Boolean(evidence.hit) : !evidence.hit
    const details = { type, matchedText: evidence.hit?.text ?? null, checked: evidence.checked }
    return passed ? ok(details) : fail(type === 'textVisible' ? '没有找到目标文字' : '目标文字仍然存在', details)
  }

  if (type === 'windowTitle') {
    const title = getTitle(context.after)
    if (typeof title !== 'string') return fail('缺少前台窗口标题', { type })
    const caseSensitive = expectation.caseSensitive === true
    const actual = normalizeText(title, caseSensitive)
    const expected = normalizeText(expectation.equals ?? expectation.contains, caseSensitive)
    const passed = expectation.equals !== undefined ? actual === expected : actual.includes(expected)
    return passed
      ? ok({ type, title })
      : fail('窗口标题不符合预期', { type, title, expected: expectation.equals ?? expectation.contains })
  }

  if (type === 'fileExists') {
    const found = await statFile(context, expectation.path)
    if (!found.exists) return fail(found.error ? `文件状态读取失败: ${found.error}` : '文件不存在', { type, path: expectation.path })
    const minSize = expectation.minSize ?? 0
    if (Number(found.stat?.size ?? 0) < minSize) return fail('文件存在但小于 minSize', { type, path: expectation.path })
    return ok({ type, path: expectation.path, size: found.stat?.size ?? null })
  }

  if (type === 'fileChanged') {
    const since = parseTime(expectation.since ?? context.actionStartedAt)
    if (since === null) return fail('fileChanged 缺少 since 或 actionStartedAt', { type })
    const found = await statFile(context, expectation.path)
    if (!found.exists) return fail(found.error ? `文件状态读取失败: ${found.error}` : '文件不存在', { type, path: expectation.path })
    const minSize = expectation.minSize ?? 0
    const size = Number(found.stat?.size ?? 0)
    const mtimeMs = Number(found.stat?.mtimeMs)
    if (!Number.isFinite(mtimeMs) || mtimeMs < since) return fail('文件修改时间没有晚于动作开始', { type, path: expectation.path })
    if (size < minSize) return fail('文件小于 minSize', { type, path: expectation.path })
    return ok({ type, path: expectation.path, size, mtimeMs })
  }

  return fail(`未实现的 expectation 类型: ${String(type)}`, { type })
}
