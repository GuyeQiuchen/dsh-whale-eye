import { test } from 'node:test'
import assert from 'node:assert/strict'
import { deliverChangeMessage } from '../src/active-observe.js'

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
