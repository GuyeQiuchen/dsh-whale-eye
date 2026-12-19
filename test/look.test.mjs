import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  normalizeOcrOptions,
  ocrRectToScreen,
  buildOcrElements,
  formatOcrSection,
  DEFAULT_LOOK_MAX_OCR_LINES,
  MAX_LOOK_OCR_LINES,
} from '../src/look.js'

const mapping = { screenX: 0, screenY: 0, scaleX: 1.5, scaleY: 1.5 }

test('OCR 参数默认值和边界', () => {
  assert.deepEqual(normalizeOcrOptions({}), {
    maxOcrLines: DEFAULT_LOOK_MAX_OCR_LINES,
  })
  assert.deepEqual(normalizeOcrOptions({ maxOcrLines: 0 }), { maxOcrLines: 1 })
  assert.deepEqual(normalizeOcrOptions({ maxOcrLines: 999 }), { maxOcrLines: MAX_LOOK_OCR_LINES })
})

test('OCR 图片矩形按映射换算成屏幕物理像素', () => {
  assert.deepEqual(ocrRectToScreen({ x: 10, y: 20, width: 40, height: 10 }, mapping), {
    x: 15,
    y: 30,
    width: 60,
    height: 15,
  })
  assert.equal(ocrRectToScreen({ x: 0, y: 0, width: 0, height: 10 }, mapping), null)
  assert.equal(ocrRectToScreen({ x: 0, y: 0, width: 10, height: 10 }, null), null)
})

test('OCR 文字层按阅读顺序排序', () => {
  const elements = buildOcrElements({
    ocrLines: [
      { text: '下面一行', x: 10, y: 200, width: 40, height: 10 },
      { text: '上面一行', x: 10, y: 20, width: 40, height: 10 },
      { text: ' ', x: 1, y: 1, width: 10, height: 10 },
    ],
    mapping: { screenX: 0, screenY: 0, scaleX: 1, scaleY: 1 },
    maxOcrLines: 40,
  })
  assert.deepEqual(elements.ocr.map((line) => line.text), ['上面一行', '下面一行'])
  assert.equal(elements.ocrTotal, 2)
  assert.equal(elements.ocrTruncated, false)
})

test('OCR 截断时给出总数与截断标记', () => {
  const ocrLines = Array.from({ length: 4 }, (_, i) => ({
    text: `文字${i}`, x: i * 20, y: 100, width: 15, height: 8,
  }))
  const elements = buildOcrElements({
    ocrLines,
    mapping: { screenX: 0, screenY: 0, scaleX: 1, scaleY: 1 },
    maxOcrLines: 2,
  })
  assert.equal(elements.ocr.length, 2)
  assert.equal(elements.ocrTotal, 4)
  assert.equal(elements.ocrTruncated, true)
})

test('OCR 段包含编号和坐标，并说明它不读取控件', () => {
  const ocr = {
    ok: true, language: 'zh-Hans-CN', recognizeMs: 120,
    lines: [{ text: '千千阙歌', x: 10, y: 20, width: 50, height: 12 }],
    total: 1,
  }
  const elements = buildOcrElements({
    ocrLines: ocr.lines,
    mapping: { screenX: 0, screenY: 0, scaleX: 1, scaleY: 1 },
    maxOcrLines: 40,
    ocrTotal: ocr.total,
  })
  const text = formatOcrSection({ ocr, elements })
  assert.ok(text.includes('O1. [OCR] "千千阙歌"  中心=(35, 26) 矩形=(10, 20, 50, 12)'))
  assert.ok(text.includes('整屏'))
  assert.ok(text.includes('screen_controls'))
  assert.ok(!text.includes('UIA 元素'))
})

test('OCR 失败或没有文字时仍能说明原因', () => {
  const failed = formatOcrSection({
    ocr: { ok: false, error: 'OCR 超时', lines: [] },
    elements: { ocr: [], ocrTotal: 0, ocrTruncated: false },
  })
  assert.ok(failed.includes('OCR: 读取失败：OCR 超时'))

  const empty = formatOcrSection({
    ocr: { ok: true, language: 'zh-Hans-CN', lines: [] },
    elements: { ocr: [], ocrTotal: 0, ocrTruncated: false },
  })
  assert.ok(empty.includes('OCR: 没有读到可用文字'))
})
