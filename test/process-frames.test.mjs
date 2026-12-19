import { test } from 'node:test'
import assert from 'node:assert/strict'
import { pickProcessFrames } from '../src/process-frames.js'

function solidFrame(w, h, r, g, b) {
  const data = Buffer.alloc(w * h * 3)
  for (let i = 0; i < w * h; i++) {
    data[i * 3] = r
    data[i * 3 + 1] = g
    data[i * 3 + 2] = b
  }
  return { width: w, height: h, data }
}

function frameAt(at, r, g, b) {
  return { ...solidFrame(8, 6, r, g, b), at }
}

function labelsOf(frames) {
  return frames.map((frame) => frame.label)
}

test('pickProcessFrames 取起始、每步窗口里的最后一帧，跳过没变化的步骤', () => {
  const frames = [
    frameAt(0, 0, 0, 0),
    frameAt(200, 255, 255, 255),
    frameAt(400, 255, 255, 255),
    frameAt(600, 255, 0, 0),
    frameAt(800, 255, 0, 0),
  ]
  const picked = pickProcessFrames(frames, {
    stepTimings: [
      { step: 1, startedAt: 50, completedAt: 150 },
      { step: 2, startedAt: 250, completedAt: 350 },
      { step: 3, startedAt: 450, completedAt: 550 },
      { step: 4, startedAt: 650, completedAt: 750 },
    ],
    endedAt: 900,
  })
  assert.deepEqual(labelsOf(picked), ['起始', '第1步', '第3步', '结束'])
  assert.equal(picked[0].at, 0)
  assert.equal(picked[1].at, 200)
  assert.equal(picked[2].at, 600)
  assert.equal(picked[3].at, 800)
})

test('pickProcessFrames 每步取动作结束到延时结束之间的最后一帧', () => {
  const frames = [
    frameAt(0, 0, 0, 0),
    frameAt(100, 255, 255, 255),
    frameAt(200, 255, 255, 0),
    frameAt(300, 255, 0, 0),
  ]
  const picked = pickProcessFrames(frames, {
    stepTimings: [
      { step: 1, startedAt: 40, actionDoneAt: 50, completedAt: 250 },
      { step: 2, startedAt: 260, actionDoneAt: 270, completedAt: 350 },
    ],
    endedAt: 400,
  })
  assert.deepEqual(labelsOf(picked), ['起始', '第1步', '第2步', '结束'])
  assert.deepEqual(picked.map((f) => f.at), [0, 200, 300, 300])
})

test('pickProcessFrames 失败时一定保留停住的那一帧，并标出停在第几步', () => {
  const frames = [
    frameAt(0, 0, 0, 0),
    frameAt(200, 255, 255, 255),
    frameAt(400, 255, 255, 255),
    frameAt(600, 255, 255, 255),
  ]
  const picked = pickProcessFrames(frames, {
    stepTimings: [
      { step: 1, startedAt: 50, completedAt: 150 },
      { step: 2, startedAt: 250, completedAt: null },
    ],
    failedStep: 2,
    failedAt: 350,
    endedAt: 500,
  })
  assert.deepEqual(labelsOf(picked), ['起始', '第1步', '停在第2步'])
  assert.equal(picked[picked.length - 1].at, 600)
})

test('pickProcessFrames 没有步骤时间时也能给出起始和结束', () => {
  const frames = [frameAt(0, 0, 0, 0), frameAt(500, 255, 255, 255)]
  const picked = pickProcessFrames(frames, { actionStartedAt: 300, endedAt: 600 })
  assert.deepEqual(labelsOf(picked), ['起始', '结束'])
  assert.equal(picked[1].at, 500)
})

test('pickProcessFrames 在第一步就失败时也用最后的前台画面', () => {
  const frames = [frameAt(0, 0, 0, 0), frameAt(200, 0, 0, 0)]
  const picked = pickProcessFrames(frames, {
    stepTimings: [{ step: 1, startedAt: 100, completedAt: null }],
    failedStep: 1,
    failedAt: 250,
    endedAt: 300,
  })
  assert.deepEqual(labelsOf(picked), ['起始', '停在第1步'])
})

test('pickProcessFrames 帧数超过上限时保留首尾并按均匀间隔取样', () => {
  const frames = Array.from({ length: 13 }, (_, i) => frameAt(i * 100, i * 20, i * 20, i * 20))
  const stepTimings = Array.from({ length: 10 }, (_, i) => ({
    step: i + 1,
    startedAt: i * 100 + 50,
    completedAt: i * 100 + 150,
  }))
  const picked = pickProcessFrames(frames, { stepTimings, endedAt: 1200, maxFrames: 9 })
  assert.equal(picked.length, 9)
  assert.equal(picked[0].label, '起始')
  assert.equal(picked[picked.length - 1].label, '结束')
})

test('pickProcessFrames 忽略无效帧和空输入', () => {
  assert.deepEqual(pickProcessFrames([], {}), [])
  const picked = pickProcessFrames(
    [null, { at: 0, width: 0, height: 4, data: Buffer.alloc(0) }, frameAt(100, 10, 10, 10)],
    { endedAt: 200 },
  )
  assert.equal(picked.length, 2)
  assert.deepEqual(labelsOf(picked), ['起始', '结束'])
})
