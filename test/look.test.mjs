import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  normalizeOcrOptions,
  normalizeOcrRegion,
  validateOcrRegion,
  ocrRegionToScreenRect,
  screenRectToOcrRect,
  cropOcrMapping,
  pickOcrCropScale,
  ocrRectToScreen,
  buildOcrElements,
  formatOcrSection,
  DEFAULT_LOOK_MAX_OCR_LINES,
  MAX_LOOK_OCR_LINES,
} from '../src/look.js'

const mapping = { screenX: 0, screenY: 0, scaleX: 1.5, scaleY: 1.5, imgW: 1280, imgH: 720 }

test('OCR 参数默认值和边界', () => {
  assert.deepEqual(normalizeOcrOptions({}), {
    maxOcrLines: DEFAULT_LOOK_MAX_OCR_LINES,
    ocrRegion: null,
  })
  assert.deepEqual(normalizeOcrOptions({ maxOcrLines: 0 }), { maxOcrLines: 1, ocrRegion: null })
  assert.deepEqual(normalizeOcrOptions({ maxOcrLines: 999 }), { maxOcrLines: MAX_LOOK_OCR_LINES, ocrRegion: null })
})

test('OCR 区域只收截图坐标并规整成整数', () => {
  assert.deepEqual(normalizeOcrOptions({
    maxOcrLines: 10,
    ocrRegion: { imgX: 10.4, imgY: 20.6, width: 100.2, height: 40.7 },
  }), {
    maxOcrLines: 10,
    ocrRegion: { imgX: 10, imgY: 21, width: 100, height: 41 },
  })
  assert.throws(() => normalizeOcrRegion({ imgX: 0, imgY: 0, width: 0, height: 10 }), /width\/height 必须大于 0/)
  assert.throws(() => normalizeOcrRegion({ imgX: -1, imgY: 0, width: 10, height: 10 }), /imgX\/imgY 不能为负/)
  assert.throws(() => normalizeOcrOptions({ ocrRegion: { imgX: 0, imgY: 0, width: 10 } }), /imgX、imgY、width、height/)
})

test('OCR 区域越出当前截图时拒绝', () => {
  assert.throws(
    () => validateOcrRegion({ imgX: 1200, imgY: 0, width: 100, height: 100 }, mapping),
    /超出当前截图范围/,
  )
  assert.deepEqual(
    validateOcrRegion({ imgX: 0, imgY: 0, width: 1280, height: 720 }, mapping),
    { imgX: 0, imgY: 0, width: 1280, height: 720 },
  )
})

test('OCR 截图区域换算成屏幕和原生裁剪矩形', () => {
  const shot = { screenX: 0, screenY: 0, scaleX: 1.5, scaleY: 1.5, imgW: 1280, imgH: 720 }
  const native = { screenX: 0, screenY: 0, scaleX: 1, scaleY: 1, imgW: 1920, imgH: 1080 }
  const region = { imgX: 100, imgY: 50, width: 200, height: 80 }
  const screenRect = ocrRegionToScreenRect(region, shot)
  assert.deepEqual(screenRect, { x: 150, y: 75, width: 300, height: 120 })
  assert.deepEqual(screenRectToOcrRect(screenRect, native), { x: 150, y: 75, width: 300, height: 120 })
  assert.throws(
    () => screenRectToOcrRect({ x: 1920, y: 0, width: 100, height: 10 }, native),
    /为空/,
  )
})

test('裁剪映射和放大倍数把 OCR 坐标换回屏幕', () => {
  const native = { screenX: 0, screenY: 0, scaleX: 1, scaleY: 1, imgW: 1920, imgH: 1080 }
  const adjusted = cropOcrMapping(native, { x: 100, y: 50, width: 300, height: 120 }, 2)
  assert.equal(adjusted.scaleX, 0.5)
  assert.equal(adjusted.screenX, 100)
  assert.equal(adjusted.screenY, 50)
  assert.deepEqual(
    ocrRectToScreen({ x: 20, y: 10, width: 40, height: 12 }, adjusted),
    { x: 110, y: 55, width: 20, height: 6 },
  )
  assert.equal(pickOcrCropScale({ width: 300, height: 120 }), 3)
  assert.equal(pickOcrCropScale({ width: 800, height: 600 }), 2)
  assert.equal(pickOcrCropScale({ width: 1920, height: 1080 }), 1)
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
  const text = formatOcrSection({
    ocr,
    elements,
    region: { imgX: 100, imgY: 40, width: 300, height: 120 },
    scale: 2,
  })
  assert.ok(text.includes('O1. [OCR] "千千阙歌"  中心=(35, 26) 矩形=(10, 20, 50, 12)'))
  assert.ok(text.includes('区域 imgX=100, imgY=40, width=300, height=120'))
  assert.ok(text.includes('放大 2x'))
  assert.ok(!text.includes('整屏'))
  assert.ok(text.includes('observe({controls:true})'))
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
