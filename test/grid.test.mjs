import { test } from 'node:test'
import assert from 'node:assert/strict'
import { makeThumb, diffThumbs, composeGrid } from '../src/grid.js'

function solidFrame(w, h, r, g, b) {
  const data = Buffer.alloc(w * h * 3)
  for (let i = 0; i < w * h; i++) {
    data[i * 3] = r
    data[i * 3 + 1] = g
    data[i * 3 + 2] = b
  }
  return { width: w, height: h, data }
}

test('makeThumb 尺寸固定为 64x36x3', () => {
  const t = makeThumb(solidFrame(1280, 720, 10, 20, 30))
  assert.equal(t.length, 64 * 36 * 3)
  assert.equal(t[0], 10)
  assert.equal(t[1], 20)
  assert.equal(t[2], 30)
})

test('diffThumbs 相同的帧差为 0', () => {
  const a = makeThumb(solidFrame(1280, 720, 100, 100, 100))
  const b = makeThumb(solidFrame(1280, 720, 100, 100, 100))
  assert.equal(diffThumbs(a, b), 0)
})

test('diffThumbs 全黑 vs 全白差为 1', () => {
  const a = makeThumb(solidFrame(1280, 720, 0, 0, 0))
  const b = makeThumb(solidFrame(1280, 720, 255, 255, 255))
  assert.ok(Math.abs(diffThumbs(a, b) - 1) < 1e-9)
})

test('diffThumbs 缺帧时返回 1', () => {
  const a = makeThumb(solidFrame(1280, 720, 50, 50, 50))
  assert.equal(diffThumbs(null, a), 1)
})

test('composeGrid 3x3 尺寸为 1278x720', () => {
  const frames = Array.from({ length: 9 }, (_, i) => solidFrame(1280, 720, i * 10, i * 10, i * 10))
  const g = composeGrid(frames, { cols: 3 })
  assert.equal(g.width, 426 * 3)
  assert.equal(g.height, 240 * 3)
})

test('composeGrid 不足 9 帧时行数向上取整', () => {
  const frames = Array.from({ length: 4 }, () => solidFrame(1280, 720, 0, 0, 0))
  const g = composeGrid(frames, { cols: 3 })
  assert.equal(g.height, 240 * 2)
})

test('composeGrid 每格内容对应源帧颜色', () => {
  const red = solidFrame(1280, 720, 255, 0, 0)
  const blue = solidFrame(1280, 720, 0, 0, 255)
  const g = composeGrid([red, blue], { cols: 2, cellW: 426, cellH: 240 })
  // 第一格左上角应该是红
  assert.deepEqual([g.data[0], g.data[1], g.data[2]], [255, 0, 0])
  // 第二格左上角应该是蓝
  const x = 426 * 3
  assert.deepEqual([g.data[x], g.data[x + 1], g.data[x + 2]], [0, 0, 255])
})