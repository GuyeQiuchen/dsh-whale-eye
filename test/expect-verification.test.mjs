import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { createWhaleEngine } from '../src/engine.js'
import { DEFAULT_CONFIG, normalizeConfig } from '../src/config.js'
import { createTools } from '../src/tools.js'

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

const mockCtx = { logger: { warn() {}, info() {} }, get() { return undefined } }
const mockConfig = {
  shotDir: '', activeObserveMs: 0, observeDelayMs: 0, mode: 'default', playbookDir: '',
}

test('whale 回执：expect 通过 / 验收状态未确认 / 验收失败 / 动作失败 都不带预测内容', async () => {
  const make = (ret) => createWhaleEngine({
    primitives: [{
      name: 'screen_click', description: 'click',
      parameters: { type: 'object', properties: {} },
      async execute() { return ret },
    }],
  })

  const passRes = await make({ text: '已点击\n[验收] expect 通过', image: { attachmentId: 'a' } })
    .execute({ action: 'click', args: { x: 1, y: 2, expect: { type: 'resultOk' } } }, {})
  assert.equal(passRes.text.split('\n')[0], '已执行，expect 通过')
  assert.match(passRes.text, /\[回执\]/)
  assert.ok(passRes.image)
  assert.doesNotMatch(passRes.text, /预测/)

  const unconfirmed = await make({ text: '已点击' })
    .execute({ action: 'click', args: { x: 1, y: 2, expect: { type: 'resultOk' } } }, {})
  assert.equal(unconfirmed.text.split('\n')[0], '已执行，验收状态未确认')
  assert.doesNotMatch(unconfirmed.text, /预测/)

  const failExpect = await make({ text: '已点击\n[验收] 当前动作的 expect 未通过：区域没有达到变化阈值' })
    .execute({ action: 'click', args: { x: 1, y: 2, expect: { type: 'regionChanged' } } }, {})
  assert.match(failExpect.text, /^\[click\] 结果: 失败/)
  assert.match(failExpect.text, /当前动作的 expect 未通过/)
  assert.doesNotMatch(failExpect.text, /预测/)

  const actionFail = await make({ text: '未找到目标文字' })
    .execute({ action: 'click', args: { x: 1, y: 2, expect: { type: 'resultOk' } } }, {})
  assert.match(actionFail.text, /^\[click\] 结果: 失败/)
  assert.doesNotMatch(actionFail.text, /预测/)

  const plain = await make({ text: '已点击' })
    .execute({ action: 'click', args: { x: 1, y: 2 } }, {})
  assert.equal(plain.text.split('\n')[0], '已执行')
})

test('whale 工具描述、help 与高级底层说明不再提及预测，且保留 expect 参数', async () => {
  const tool = createTools(mockCtx, mockConfig, {})[0]

  assert.doesNotMatch(tool.description, /预测|lookahead/i)
  assert.match(tool.description, /expect/)

  const helpAll = await tool.execute({ action: 'help', args: {} }, {})
  assert.doesNotMatch(helpAll.text, /异步预测|后台预测|lookahead/i)

  const helpClick = await tool.execute({ action: 'help', args: { name: 'click' } }, {})
  assert.match(helpClick.text, /expect/)
  assert.doesNotMatch(helpClick.text, /后台预测|自动执行低风险|lookahead/i)

  const helpScreenClick = await tool.execute({ action: 'help', args: { name: 'screen_click' } }, {})
  assert.match(helpScreenClick.text, /expect/)
  assert.doesNotMatch(helpScreenClick.text, /后台预测|自动执行低风险|lookahead/i)
})

test('非法 expect 在参数校验层拒绝时底层 execute 调用次数严格为 0', async () => {
  let calls = 0
  const engine = createWhaleEngine({
    primitives: [{
      name: 'screen_click', description: 'click',
      parameters: {
        type: 'object',
        properties: {
          x: { type: 'number', required: true },
          y: { type: 'number', required: true },
          expect: { type: 'object' },
        },
      },
      async execute() { calls++; return { text: '已点击' } },
    }],
  })
  for (const bad of ['bad-string', 123, true]) {
    const res = await engine.execute({ action: 'click', args: { x: 1, y: 2, expect: bad } }, {})
    assert.match(res.text, /参数不合法/)
    assert.doesNotMatch(res.text, /已执行/)
  }
  assert.equal(calls, 0)
})

test('对象形式的非法 expect 在动作包装预检拒绝，返回“未执行：expect 参数不合法”（不抓屏、不动鼠标）', async () => {
  const tool = createTools(mockCtx, mockConfig, {})[0]

  for (const badExpect of [
    { type: 'not-a-real-type' },
    { type: 'all', expectations: [] },
    { type: 'not', expectation: { type: 'unknown-inner' } },
  ]) {
    // screen_move 不走 click 映射、原样透传给底层带 withExpectVerification 的包装器；
    // 预检在 tryGrabFrameRgb 与 originalExecute 之前返回，因此绝不会移动鼠标。
    const res = await tool.execute({
      action: 'advanced',
      args: { name: 'screen_move', args: { x: -100, y: -100, expect: badExpect } },
    }, {})
    assert.match(res.text, /^未执行：expect 参数不合法/)
    assert.doesNotMatch(res.text, /已移动|已点击/)
  }
})

test('配置归一化不包含任何异步预测配置键，其余参数清洗不受影响', () => {
  for (const key of ['asyncLookahead', 'asyncLookaheadMaxSteps', 'asyncLookaheadTimeoutMs', 'asyncLookaheadNextSettleMs']) {
    assert.equal(key in DEFAULT_CONFIG, false, `DEFAULT_CONFIG 不应再有 ${key}`)
    assert.equal(key in normalizeConfig({}), false, `默认归一化结果不应再有 ${key}`)
  }
  const normalized = normalizeConfig({
    observeDelayMs: 500, activeObserveMs: 0, activeObservePollMs: 50, mode: 'continuous', playbookReminder: false,
  })
  assert.equal(normalized.observeDelayMs, 500)
  assert.equal(normalized.activeObserveMs, 0)
  assert.equal(normalized.activeObservePollMs, 100) // 钳制最小 100ms
  assert.equal(normalized.mode, 'continuous')
  assert.equal(normalized.playbookReminder, false)
})

test('异步预测源码文件已删除，src 下无任何文件 import 或引用预测实现', () => {
  for (const f of ['lookahead.js', 'predictor.js', 'lookahead-safety.js']) {
    assert.equal(existsSync(path.join(rootDir, 'src', f)), false, `${f} 应已删除`)
  }

  function walk(dir) {
    const out = []
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) out.push(...walk(full))
      else if (entry.name.endsWith('.js')) out.push(full)
    }
    return out
  }

  for (const file of walk(path.join(rootDir, 'src'))) {
    const code = readFileSync(file, 'utf8')
    const rel = path.relative(rootDir, file)
    assert.doesNotMatch(code, /from ['"][^'"]*(lookahead|predictor|lookahead-safety)/i, `${rel} 仍 import 预测模块`)
    assert.doesNotMatch(code, /runLookaheadPipeline|predictNextAction|assessPredictedAction|isPredictedActionAllowed|appendLookaheadNotes|withLookahead/, `${rel} 仍引用预测函数`)
    assert.doesNotMatch(code, /asyncLookahead|异步下一步预测|异步预测/, `${rel} 仍含异步预测配置或文案`)
  }
})
