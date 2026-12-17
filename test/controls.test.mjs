import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  normalizeControlLimits,
  formatForegroundControls,
  DEFAULT_MAX_ELEMENTS,
  DEFAULT_MAX_DEPTH,
} from '../src/controls.js'

test('控件读取默认值和边界', () => {
  assert.deepEqual(normalizeControlLimits({}), {
    maxElements: DEFAULT_MAX_ELEMENTS,
    maxDepth: DEFAULT_MAX_DEPTH,
  })
  assert.deepEqual(normalizeControlLimits({ maxElements: 0, maxDepth: -2 }), { maxElements: 1, maxDepth: 0 })
  assert.deepEqual(normalizeControlLimits({ maxElements: 999, maxDepth: 99 }), { maxElements: 300, maxDepth: 20 })
  assert.deepEqual(normalizeControlLimits({ maxElements: '45', maxDepth: '6' }), { maxElements: 45, maxDepth: 6 })
})

test('前台控件格式化保留层级、矩形和状态', () => {
  const out = formatForegroundControls({
    ok: true,
    window: { title: '记事本 - test.txt', class: 'Notepad', process: 'notepad.exe' },
    controls: [
      { name: '保存', type: 'Button', x: 10, y: 20, width: 30, height: 40, enabled: false, focused: true, depth: 0 },
      { name: '文本区', type: 'Edit', x: 5, y: 50, width: 100, height: 200, enabled: true, focused: false, depth: 1 },
    ],
    truncated: false,
  })
  assert.ok(out.includes('前台窗口: 记事本 - test.txt（notepad.exe / Notepad）'))
  assert.ok(out.includes('控件 2 个:'))
  assert.match(out, /^1\. Button "保存"  \(x=10, y=20, w=30, h=40\)  禁用 聚焦$/m)
  assert.match(out, /^  2\. Edit "文本区"  \(x=5, y=50, w=100, h=200\)$/m)
  assert.ok(out.includes('点击前先用 screen_shot 确认'))
})

test('控件达到上限时标明截断', () => {
  const out = formatForegroundControls({
    ok: true,
    window: { title: '窗口' },
    controls: [{ name: '确定', type: 'Button', x: 1, y: 2, width: 3, height: 4, depth: 0 }],
    truncated: true,
  })
  assert.ok(out.includes('控件 1 个（可能已截断）'))
})

test('没有控件时提示退回截图', () => {
  const out = formatForegroundControls({ ok: true, window: { title: '画布', process: 'game.exe' }, controls: [] })
  assert.ok(out.includes('未读到可用控件'))
  assert.ok(out.includes('继续用截图'))
})

test('读取失败时给出错误并保留截图路径', () => {
  const out = formatForegroundControls({ ok: false, error: '读取超时' })
  assert.ok(out.startsWith('读取前台控件失败：读取超时'))
  assert.ok(out.includes('继续用 screen_shot'))
})

test('控件名和标题里的空白与超长内容被压平', () => {
  const long = '按钮'.repeat(80)
  const out = formatForegroundControls({
    ok: true,
    window: { title: '  a\n b  ' },
    controls: [{ name: `  保存\n\t文件  `, type: 'Button', x: 0, y: 0, width: 1, height: 1, depth: 0 }],
  })
  assert.ok(out.includes('前台窗口: a b'))
  assert.ok(out.includes('1. Button "保存 文件"'))
  const longOut = formatForegroundControls({
    ok: true,
    window: { title: long },
    controls: [{ name: long, type: 'Button', x: 0, y: 0, width: 1, height: 1, depth: 0 }],
  })
  assert.ok(longOut.includes('…'))
})
