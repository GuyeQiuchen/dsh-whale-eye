import { test } from 'node:test'
import assert from 'node:assert/strict'
import { normalizeOcrText, parseOcrOutput } from '../src/ocr.js'

test('OCR 文本压掉中文之间的空格，保留英文空格', () => {
  assert.equal(normalizeOcrText('网 易 云 音 乐'), '网易云音乐')
  assert.equal(normalizeOcrText('DeepSeek  Harness'), 'DeepSeek Harness')
  assert.equal(normalizeOcrText('  （ 你好 ）  '), '（你好）')
})

test('OCR 输出解析能处理正常 JSON、空输出和坏 JSON', () => {
  const payload = parseOcrOutput('\uFEFF{"ok":true,"lines":[{"text":"你好","x":1,"y":2,"width":3,"height":4}]}')
  assert.equal(payload.ok, true)
  assert.equal(payload.lines[0].text, '你好')
  assert.equal(parseOcrOutput(''), null)
  assert.equal(parseOcrOutput('not json'), null)
})
