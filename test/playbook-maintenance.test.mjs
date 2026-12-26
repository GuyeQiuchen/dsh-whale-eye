import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createWhaleTool } from '../src/dispatch.js'
import {
  createPlaybookMaintenanceTracker,
  isMutatingWhaleCall,
  maintenanceReminderText,
} from '../src/playbook-maintenance.js'

function fakeAgent() {
  return {
    steered: [],
    steer(message) { this.steered.push(message) },
  }
}

const execFor = (agent) => ({ agent })

test('只有实际桌面操作会武装收尾提醒，只读、滚动和准备动作不触发', () => {
  for (const [action, args] of [
    ['click', {}], ['type', {}], ['key', {}], ['drag', {}],
    ['app', { op: 'open' }], ['app', { op: 'focus' }], ['app', { op: 'close' }],
    ['advanced', { name: 'screen_click' }], ['advanced', { name: 'screen_act' }],
    ['advanced', { name: 'screen_drag' }], ['advanced', { name: 'screen_type' }],
    ['advanced', { name: 'screen_key' }], ['advanced', { name: 'screen_hotkey' }],
    ['advanced', { name: 'screen_sequence' }], ['advanced', { name: 'whale_app', args: { op: 'open' } }],
  ]) assert.equal(isMutatingWhaleCall(action, args), true, `${action} ${JSON.stringify(args)}`)

  for (const [action, args] of [
    ['observe', {}], ['scroll', {}], ['playbook', { op: 'save' }], ['app', { op: 'list' }],
    ['advanced', { name: 'screen_shot' }], ['advanced', { name: 'screen_scroll' }],
    ['advanced', { name: 'screen_prepare' }], ['advanced', { name: 'whale_app', args: { op: 'list' } }],
    ['advanced', { name: 'screen_stream_start' }], ['stream', { op: 'mode' }], ['help', {}],
  ]) assert.equal(isMutatingWhaleCall(action, args), false, `${action} ${JSON.stringify(args)}`)
})

test('自然停下时发独立一条消息，内容要求判断是否 save 或 note', async () => {
  const tracker = createPlaybookMaintenanceTracker()
  const agent = fakeAgent()
  tracker.observeWhaleCall({ action: 'click', args: {}, exec: execFor(agent) })
  assert.equal(await tracker.onTurnStopping({ agent, turn: 7 }), true)
  assert.equal(agent.steered.length, 1)
  const message = agent.steered[0]
  assert.equal(message.role, 'user')
  assert.equal(message.source.kind, 'dsh-whale-eye')
  assert.equal(message.source.form, 'snapshot')
  assert.equal(message.source.sections[0].name, 'whale-eye-playbook-reminder')
  assert.match(message.content[0].text, /<system-reminder>/)
  assert.match(message.content[0].text, /op:"save"/)
  assert.match(message.content[0].text, /op:"note"/)
  assert.match(message.content[0].text, /直接结束/)
})

test('同一轮只提醒一次；模型忽略后新动作也不会再次追发，下一轮才重新武装', async () => {
  const tracker = createPlaybookMaintenanceTracker()
  const agent = fakeAgent()
  tracker.observeWhaleCall({ action: 'type', args: {}, exec: execFor(agent) })
  assert.equal(await tracker.onTurnStopping({ agent, turn: 10 }), true)
  assert.equal(await tracker.onTurnStopping({ agent, turn: 10 }), false)

  tracker.observeWhaleCall({ action: 'click', args: {}, exec: execFor(agent) })
  assert.equal(await tracker.onTurnStopping({ agent, turn: 10 }), false)
  assert.equal(agent.steered.length, 1)

  tracker.observeWhaleCall({ action: 'key', args: {}, exec: execFor(agent) })
  assert.equal(await tracker.onTurnStopping({ agent, turn: 11 }), true)
  assert.equal(agent.steered.length, 2)
})

test('成功后已经 save / note / delete 会清除待维护标记，不再追加提醒', async () => {
  const tracker = createPlaybookMaintenanceTracker()
  const agent = fakeAgent()
  tracker.observeWhaleCall({ action: 'click', args: {}, exec: execFor(agent) })
  assert.equal(tracker.markPlaybookMaintained(execFor(agent)), true)
  assert.equal(await tracker.onTurnStopping({ agent, turn: 3 }), false)
  assert.equal(agent.steered.length, 0)
})

test('只读观察、没有 steer 或轮次已取消时都不发送提醒', async () => {
  const tracker = createPlaybookMaintenanceTracker()
  const agent = fakeAgent()
  tracker.observeWhaleCall({ action: 'observe', args: {}, exec: execFor(agent) })
  assert.equal(await tracker.onTurnStopping({ agent, turn: 1 }), false)

  tracker.observeWhaleCall({ action: 'click', args: {}, exec: execFor(agent) })
  assert.equal(await tracker.onTurnStopping({ agent, turn: 1, signal: { aborted: true } }), false)
  assert.equal(agent.steered.length, 0)

  const noSteer = {}
  tracker.observeWhaleCall({ action: 'click', args: {}, exec: execFor(noSteer) })
  assert.equal(await tracker.onTurnStopping({ agent: noSteer, turn: 1 }), false)
})

test('steer 抛错只记警告且同一轮不重试；不同 agent 状态互不影响', async () => {
  const warnings = []
  const tracker = createPlaybookMaintenanceTracker({ logger: { warn: (s) => warnings.push(s) } })
  const broken = { steer() { throw new Error('boom') } }
  tracker.observeWhaleCall({ action: 'click', args: {}, exec: execFor(broken) })
  assert.equal(await tracker.onTurnStopping({ agent: broken, turn: 4 }), false)
  assert.match(warnings[0], /boom/)

  tracker.observeWhaleCall({ action: 'click', args: {}, exec: execFor(broken) })
  assert.equal(await tracker.onTurnStopping({ agent: broken, turn: 4 }), false)
  assert.equal(warnings.length, 1)

  const healthy = fakeAgent()
  tracker.observeWhaleCall({ action: 'click', args: {}, exec: execFor(healthy) })
  assert.equal(await tracker.onTurnStopping({ agent: healthy, turn: 4 }), true)
  assert.equal(healthy.steered.length, 1)
  assert.match(maintenanceReminderText(), /不是主人在催你/)
})

test('关闭配置开关后既不记动作也不提醒', async () => {
  const tracker = createPlaybookMaintenanceTracker({ enabled: false })
  const agent = fakeAgent()
  assert.equal(tracker.observeWhaleCall({ action: 'click', args: {}, exec: execFor(agent) }), false)
  assert.equal(await tracker.onTurnStopping({ agent, turn: 1 }), false)
  assert.equal(agent.steered.length, 0)
})

test('whale 正常执行后把规范化 action、args、结果和 exec 交给旁路，校验失败不调用', async () => {
  const seen = []
  const exec = { marker: 'same-exec' }
  const tool = createWhaleTool({
    commands: [{
      name: 'fake', description: '测试动作', parameters: { value: { type: 'string' } },
      async execute(args, gotExec) { return { text: `done:${args.value}`, image: gotExec.marker } },
    }],
    meta: { fake: { group: '看', risk: '操作', summary: '测试动作' } },
    groups: ['看'],
    onExecuted: (info) => seen.push(info),
  })
  const result = await tool.execute({ action: 'fake', args: { value: 'x' } }, exec)
  assert.equal(result.text, 'done:x')
  assert.equal(seen.length, 1)
  assert.equal(seen[0].action, 'fake')
  assert.deepEqual(seen[0].args, { value: 'x' })
  assert.equal(seen[0].result.text, 'done:x')
  assert.equal(seen[0].exec, exec)

  const invalid = await tool.execute({ action: 'fake', args: { value: 123 } }, exec)
  assert.match(invalid.text, /参数不合法|参数不合法|类型|string/i)
  assert.equal(seen.length, 1)
})
