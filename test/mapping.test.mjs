import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  makeMapping,
  imageToScreen,
  screenToImage,
  imageRectToScreen,
  describeMapping,
  MappingError,
} from '../src/mapping.js'

const full = makeMapping({ screenW: 1920, screenH: 1080, imgW: 1280, imgH: 720 })
const half = makeMapping({ screenW: 1366, screenH: 768, imgW: 683, imgH: 384 })
const origin = makeMapping({ screenX: 100, screenY: 50, screenW: 1920, screenH: 1080, imgW: 1280, imgH: 720 })

test('1920x1080 -> 1280x720 比例 1.5，参数正确', () => {
  assert.equal(full.scaleX, 1.5)
  assert.equal(full.scaleY, 1.5)
  assert.equal(full.screenW, 1920)
  assert.equal(full.imgW, 1280)
})

test('角点换算：四角中心落在正确屏幕像素', () => {
  assert.deepEqual(imageToScreen(full, 0, 0), { x: 0, y: 0 })
  assert.deepEqual(imageToScreen(full, 1279, 719), { x: 1919, y: 1079 })
  // (0.5*1.5=0.75 -> floor 0; (1279.5)*1.5=1919.25 -> 1919)
  assert.deepEqual(imageToScreen(full, 640, 360), { x: 960, y: 540 })
})

test('1920x1080 -> 1280x720 全图往返恒等（图像->屏幕->图像）', () => {
  let checked = 0
  for (let iy = 0; iy < full.imgH; iy += 7) {
    for (let ix = 0; ix < full.imgW; ix += 7) {
      const s = imageToScreen(full, ix, iy)
      const back = screenToImage(full, s.x, s.y)
      assert.deepEqual(back, { ix, iy }, `round-trip 失败于 (${ix}, ${iy})`)
      checked++
    }
  }
  assert.ok(checked > 18000, `抽样太少: ${checked}`)
})

test('屏幕->图像->屏幕 误差在半像素内', () => {
  for (let sy = 0; sy < 1080; sy += 11) {
    for (let sx = 0; sx < 1920; sx += 11) {
      const img = screenToImage(full, sx, sy)
      const s2 = imageToScreen(full, img.ix, img.iy)
      assert.ok(Math.abs(s2.x - sx) <= full.scaleX, `x 漂移过大 ${sx} -> ${s2.x}`)
      assert.ok(Math.abs(s2.y - sy) <= full.scaleY, `y 漂移过大 ${sy} -> ${s2.y}`)
    }
  }
})

test('1366x768 用 1/2 低倍率（683x384）往返恒等', () => {
  assert.equal(half.scaleX, 2)
  assert.equal(half.scaleY, 2)
  for (let iy = 0; iy < 384; iy += 7) {
    for (let ix = 0; ix < 683; ix += 7) {
      const s = imageToScreen(half, ix, iy)
      const back = screenToImage(half, s.x, s.y)
      assert.deepEqual(back, { ix, iy }, `round-trip 失败于 (${ix}, ${iy})`)
    }
  }
})

test('屏幕原点偏移时正确换算', () => {
  assert.deepEqual(imageToScreen(origin, 0, 0), { x: 100, y: 50 })
  assert.deepEqual(screenToImage(origin, 100, 50), { ix: 0, iy: 0 })
  assert.deepEqual(screenToImage(origin, 101, 51), { ix: 0, iy: 0 })
})

test('越界输入抛明确错误', () => {
  assert.throws(() => imageToScreen(full, -1, 0), MappingError)
  assert.throws(() => imageToScreen(full, 1280, 0), MappingError)
  assert.throws(() => imageToScreen(full, 0, 720), MappingError)
  assert.throws(() => screenToImage(full, -1, 0), MappingError)
  assert.throws(() => screenToImage(full, 1920, 0), MappingError)
  assert.throws(() => screenToImage(origin, 0, 0), MappingError) // 原点偏移下 (0,0) 不在截图内
})

test('非法参数抛 MappingError', () => {
  assert.throws(() => makeMapping({ screenW: 0, screenH: 1080, imgW: 1280, imgH: 720 }), MappingError)
  assert.throws(() => makeMapping({ screenW: 1920, screenH: 1080, imgW: -1, imgH: 720 }), MappingError)
  assert.throws(() => makeMapping({ screenW: NaN, screenH: 1080, imgW: 1280, imgH: 720 }), MappingError)
})

test('describeMapping 给出一致说明', () => {
  const d = describeMapping(full)
  assert.equal(d.screen.w, 1920)
  assert.equal(d.image.w, 1280)
  assert.equal(d.scaleX, 1.5)
  assert.ok(d.formula.imageToScreen.includes('floor'))
})

test('imageRectToScreen 返回整屏矩形', () => {
  assert.deepEqual(imageRectToScreen(full), { x: 0, y: 0, width: 1920, height: 1080 })
})