import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  normalizeControlLimits,
  buildControlRefs,
  formatForegroundControls,
  DEFAULT_MAX_ELEMENTS,
  DEFAULT_MAX_DEPTH,
  MAX_CONTROL_STEPS,
  DEFAULT_CONTROL_STEP_DELAY_MS,
  validateControlSteps,
  normalizeActionOptions,
  formatControlActResult,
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
  assert.match(out, /^U1\. Button "保存"  \(x=10, y=20, w=30, h=40\)  禁用 聚焦$/m)
  assert.match(out, /^  U2\. Edit "文本区"  \(x=5, y=50, w=100, h=200\)$/m)
  assert.ok(out.includes('U 编号可以给 screen_click 的 ref'))
})

test('控件编号能解析成 screen_click 的中心坐标', () => {
  const refs = buildControlRefs([
    { name: '播放', type: 'Button', x: 100, y: 200, width: 40, height: 20 },
    { name: '坏控件', type: 'Button', x: 0, y: 0, width: 0, height: 0 },
  ])
  assert.equal(refs.size, 1)
  assert.deepEqual(refs.get('U1'), {
    id: 'U1', kind: 'uia', name: '播放', type: 'Button', x: 120, y: 210,
    rect: { x: 100, y: 200, width: 40, height: 20 },
  })
  assert.equal(refs.get('U2'), undefined)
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
  assert.ok(out.includes('U1. Button "保存 文件"'))
  const longOut = formatForegroundControls({
    ok: true,
    window: { title: long },
    controls: [{ name: long, type: 'Button', x: 0, y: 0, width: 1, height: 1, depth: 0 }],
  })
  assert.ok(longOut.includes('…'))
})

test('控件动作参数规范化并保留目标字段', () => {
  const steps = validateControlSteps([
    { action: 'setValue', target: { name: '输入框', type: 'Edit' }, value: '你好' },
    { action: 'invoke', target: { name: '保存', nth: 0 } },
    { action: 'wait', ms: 50 },
  ])
  assert.equal(steps.length, 3)
  assert.deepEqual(steps[0], {
    action: 'setValue',
    target: { name: '输入框', type: 'Edit' },
    value: '你好',
  })
  assert.deepEqual(steps[1], {
    action: 'invoke',
    target: { name: '保存', nth: 0 },
  })
  assert.deepEqual(steps[2], { action: 'wait', ms: 50 })
  assert.deepEqual(validateControlSteps([{ action: 'wait' }])[0], { action: 'wait', ms: 300 })
})

test('控件动作参数拒绝空批次、未知动作和无效目标', () => {
  assert.throws(() => validateControlSteps(null), /非空数组/)
  assert.throws(() => validateControlSteps([]), /非空数组/)
  assert.throws(
    () => validateControlSteps(Array.from({ length: MAX_CONTROL_STEPS + 1 }, () => ({ action: 'wait' }))),
    /最多 20 步/,
  )
  assert.throws(() => validateControlSteps([{ action: 'click', target: { name: '确定' } }]), /action 不支持/)
  assert.throws(() => validateControlSteps([{ action: 'invoke' }]), /缺少 target/)
  assert.throws(() => validateControlSteps([{ action: 'invoke', target: {} }]), /至少要写/)
  assert.throws(() => validateControlSteps([{ action: 'invoke', target: { name: '' } }]), /缺少 target\.name/)
  assert.throws(() => validateControlSteps([{ action: 'invoke', target: { name: '确定', nth: -1 } }]), /nth/)
  assert.throws(
    () => validateControlSteps([{ action: 'setValue', target: { name: '输入框' }, value: 123 }]),
    /字符串 value/,
  )
  assert.throws(() => validateControlSteps([{ action: 'wait', ms: 'later' }]), /ms 必须是数字/)
})

test('动作间隔默认值和边界', () => {
  assert.deepEqual(normalizeActionOptions({}), { stepDelayMs: DEFAULT_CONTROL_STEP_DELAY_MS })
  assert.deepEqual(normalizeActionOptions({ stepDelayMs: -5 }), { stepDelayMs: 0 })
  assert.deepEqual(normalizeActionOptions({ stepDelayMs: 9999 }), { stepDelayMs: 2000 })
  assert.deepEqual(normalizeActionOptions({ stepDelayMs: '80' }), { stepDelayMs: 80 })
})

test('动作成功只返回一行', () => {
  const out = formatControlActResult({
    ok: true,
    completed: 3,
    steps: 3,
    window: { title: 'Whale Eye WPF Test' },
  })
  assert.equal(out, '控件操作完成：3 步')
})

test('动作失败给出失败步骤、控件路径、聚焦节点和截图', () => {
  const out = formatControlActResult({
    ok: false,
    completed: 1,
    steps: 3,
    failedStep: 2,
    action: 'invoke',
    error: '找不到匹配的控件',
    errorCode: 'TARGET_NOT_FOUND',
    target: { name: '保存', type: 'Button', nth: 0 },
    window: { title: '记事本', process: 'notepad.exe', class: 'Notepad' },
    nodePath: [
      { type: 'Window', name: '记事本' },
      { type: 'Button', name: '保存', automationId: 'save' },
    ],
    focusPath: [{ type: 'Edit', name: '正文' }],
    screenshot: 'C:\\shots\\fail.png',
  })
  assert.match(out, /^控件操作失败（第 2 步 invoke）：找不到匹配的控件$/m)
  assert.ok(out.includes('目标: name=保存 type=Button nth=0'))
  assert.ok(out.includes('当前窗口: 记事本（notepad.exe / Notepad）'))
  assert.ok(out.includes('失败控件路径: Window "记事本" > Button "保存" id=save'))
  assert.ok(out.includes('当前聚焦: Edit "正文"'))
  assert.ok(out.includes('已完成 1 步'))
  assert.ok(out.includes('当前画面: C:\\shots\\fail.png'))
})

test('前台控件格式化显示 automationId', () => {
  const out = formatForegroundControls({
    ok: true,
    window: { title: '窗口' },
    controls: [{ name: '保存', type: 'Button', automationId: 'save', x: 1, y: 2, width: 3, height: 4, depth: 0 }],
  })
  assert.ok(out.includes('1. Button "保存" id=save  (x=1, y=2, w=3, h=4)'))
})
