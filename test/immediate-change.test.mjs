import { test } from 'node:test'
import assert from 'node:assert/strict'
import { deliverChangeMessage, createPendingChangeSender } from '../src/active-observe.js'

test('画面变化优先走 steer 立刻唤醒，不走只排队的 inject', () => {
  const calls = []
  const message = { id: 'change-1', role: 'user', content: [{ type: 'text', text: '屏幕变化' }] }
  const agent = {
    steer(input) { calls.push(['steer', input]) },
    inject(input) { calls.push(['inject', input]) },
  }
  assert.equal(deliverChangeMessage(agent, message), 'steer')
  assert.deepEqual(calls, [['steer', message]])
})

test('旧宿主没有 steer 时才退回 inject', () => {
  const calls = []
  const message = { id: 'change-2' }
  const agent = { inject(input) { calls.push(input) } }
  assert.equal(deliverChangeMessage(agent, message), 'inject')
  assert.deepEqual(calls, [message])
})

test('宿主两种接口都没有时明确返回 null', () => {
  assert.equal(deliverChangeMessage({}, { id: 'change-3' }), null)
  assert.equal(deliverChangeMessage(null, { id: 'change-4' }), null)
})

function inboxAgent() {
  const pending = new Map()
  return {
    pending,
    steer(message) { pending.set(message.id, message) },
    inbox: { remove(id) { return pending.delete(id) } },
  }
}

test('新变化进入同一收件箱前先撤回本窗口的旧瓦片', () => {
  const agent = inboxAgent()
  const sender = createPendingChangeSender(agent)
  const first = { id: 'change-old' }
  const latest = { id: 'change-latest' }
  assert.equal(sender.send(first), 'steer')
  assert.equal(sender.send(latest), 'steer')
  assert.deepEqual([...agent.pending.keys()], ['change-latest'])
  assert.equal(sender.pendingId, 'change-latest')
})

test('新观察撤回尚未送达的旧瓦片，且不碰之后的新瓦片', () => {
  const agent = inboxAgent()
  const oldSender = createPendingChangeSender(agent)
  oldSender.send({ id: 'change-old' })
  assert.equal(oldSender.withdraw(), true)
  assert.equal(agent.pending.size, 0)

  const newSender = createPendingChangeSender(agent)
  newSender.send({ id: 'change-new' })
  assert.equal(oldSender.withdraw(), false)
  assert.deepEqual([...agent.pending.keys()], ['change-new'])
})

test('已被模型取走的瓦片无法撤回，撤回操作不报错', () => {
  const agent = inboxAgent()
  const sender = createPendingChangeSender(agent)
  sender.send({ id: 'change-claimed' })
  agent.pending.clear()
  assert.equal(sender.withdraw(), false)
  assert.equal(sender.pendingId, null)
})
