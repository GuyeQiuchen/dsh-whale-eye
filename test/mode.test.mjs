import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setMode, getMode, listModes, DEFAULT_MODE } from '../src/mode.js'
import { getCaptureBackendInfo } from '../src/capture.js'

test('默认模式是 continuous，行为字段齐全', () => {
  assert.equal(DEFAULT_MODE, 'continuous')
  const m = getMode()
  assert.equal(m.name, 'continuous')
  assert.equal(m.backend, 'dxgi')
  assert.equal(m.native, false)
  assert.equal(m.observe, 'grid')
  assert.equal(m.frames, 'grid')
})

test('切到 continuous 会切后端（DXGI 探不通时落到备选并带原因）', () => {
  const m = setMode('continuous')
  assert.equal(m.backend, 'dxgi')
  assert.equal(m.native, false)
  assert.equal(m.observe, 'grid')
  assert.equal(m.frames, 'grid')
  if (m.fellBackFrom) {
    assert.equal(m.name, 'fallback')
    assert.equal(typeof m.fallbackReason, 'string')
  } else {
    assert.equal(m.name, 'continuous')
    assert.equal(getCaptureBackendInfo().backend, 'dxgi')
  }
  setMode('fallback')
})

test('未知模式抛错且不改变当前模式', () => {
  setMode('fallback')
  assert.throws(() => setMode('game'), /未知模式/)
  assert.equal(getMode().name, 'fallback')
})

test('default 是旧名字，落到 fallback', () => {
  const m = setMode('default')
  assert.equal(m.name, 'fallback')
  assert.equal(m.backend, 'gdi')
  assert.equal(m.native, true)
})

test('listModes 列出两种模式', () => {
  const names = listModes().map((m) => m.name)
  assert.deepEqual(names, ['continuous', 'fallback'])
})
