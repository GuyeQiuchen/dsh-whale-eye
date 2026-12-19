import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  framesChanged,
  imageRefFromSaved,
  receiptOutput,
  routeAcceptsImages,
  saveImageFromPng,
} from '../src/receipt.js'

function solidFrame(w, h, r, g, b) {
  const data = Buffer.alloc(w * h * 3)
  for (let i = 0; i < w * h; i++) {
    data[i * 3] = r
    data[i * 3 + 1] = g
    data[i * 3 + 2] = b
  }
  return { width: w, height: h, data }
}

function fakeExec() {
  return {
    signal: undefined,
    agent: {
      options: { provider: 'test-provider', model: 'test-model' },
      session: { requestHeader: () => ({ config: { provider: 'test-provider', model: 'test-model' } }) },
    },
  }
}

function fakeCtx(modalities) {
  return {
    get(name) {
      if (name !== 'llm') return undefined
      return {
        resolveModelInfo: async () => ({ inputModalities: modalities }),
      }
    },
  }
}

test('framesChanged 识别相同帧、颜色变化和尺寸变化', () => {
  const black = solidFrame(32, 18, 0, 0, 0)
  const white = solidFrame(32, 18, 255, 255, 255)
  assert.equal(framesChanged(black, black), false)
  assert.equal(framesChanged(black, white), true)
  assert.equal(framesChanged(black, solidFrame(16, 18, 0, 0, 0)), true)
  assert.equal(framesChanged(null, black), true)
})

test('imageRefFromSaved 只保留 ImageBlock 需要的字段', () => {
  const saved = {
    attachmentId: 'sha256:abc',
    mediaType: 'image/jpeg',
    bytes: 123,
    width: 1280,
    height: 720,
    name: 'shot',
    originalDimensions: { width: 1280, height: 720 },
    extra: 'ignored',
  }
  assert.deepEqual(imageRefFromSaved(saved), {
    attachmentId: 'sha256:abc',
    mediaType: 'image/jpeg',
    bytes: 123,
    width: 1280,
    height: 720,
    name: 'shot',
  })
  assert.equal(imageRefFromSaved(null), null)
})

test('routeAcceptsImages 只在路由声明 image 输入时为真', async () => {
  const exec = fakeExec()
  assert.equal(await routeAcceptsImages(fakeCtx(['text', 'image']), exec), true)
  assert.equal(await routeAcceptsImages(fakeCtx(['text']), exec), false)
  assert.equal(await routeAcceptsImages({}, exec), false)
  assert.equal(await routeAcceptsImages(null, exec), false)
})

test('receiptOutput.render 在文本之后输出原生图片块', () => {
  const image = {
    attachmentId: 'sha256:abc',
    mediaType: 'image/jpeg',
    bytes: 123,
    width: 1280,
    height: 720,
  }
  const blocks = receiptOutput.render({}, { text: '已点击', image })
  assert.deepEqual(blocks, [
    { type: 'text', text: '已点击' },
    { type: 'image', attachment: image },
  ])
  assert.deepEqual(receiptOutput.render({}, { text: '没有变化' }), [
    { type: 'text', text: '没有变化' },
  ])
})

test('saveImageFromPng 支持图片路由时保存并返回引用，不支持时返回 null', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-whale-eye-receipt-'))
  const file = join(dir, 'shot.png')
  writeFileSync(file, Buffer.from([1, 2, 3]))
  let savedInput = null
  const ctx = {
    attachments: {
      async saveImage(input) {
        savedInput = input
        return { attachmentId: 'sha256:abc', mediaType: 'image/jpeg', bytes: 3, width: 8, height: 6, name: input.name }
      },
    },
    get(name) {
      if (name !== 'llm') return undefined
      return { resolveModelInfo: async () => ({ inputModalities: ['image'] }) }
    },
  }
  try {
    const ref = await saveImageFromPng(ctx, fakeExec(), file, 'unit-test')
    assert.deepEqual(ref, {
      attachmentId: 'sha256:abc',
      mediaType: 'image/jpeg',
      bytes: 3,
      width: 8,
      height: 6,
      name: 'unit-test',
    })
    assert.equal(savedInput.name, 'unit-test')
    assert.equal(savedInput.mediaType, 'image/png')
    assert.equal(savedInput.data.length, 3)

    const noImageCtx = { ...ctx, get: fakeCtx(['text']).get }
    assert.equal(await saveImageFromPng(noImageCtx, fakeExec(), file, 'unit-test'), null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
