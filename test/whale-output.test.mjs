import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createWhaleTool } from '../src/dispatch.js'
import { receiptOutput } from '../src/receipt.js'

const meta = { fake: { group: '看', risk: '只读', summary: '测试动作' } }

function makeTool(execute) {
  return createWhaleTool({
    commands: [{ name: 'fake', description: '测试动作', parameters: {}, execute }],
    meta,
    groups: ['看'],
  })
}

test('whale 把底层返回的字符串包成输出对象', async () => {
  const tool = makeTool(async () => '已记录 playbook')
  assert.deepEqual(await tool.execute({ action: 'fake', args: {} }, {}), {
    text: '已记录 playbook',
  })
})

test('whale 的文本动作不需要带图片', async () => {
  const tool = makeTool(async () => ({ text: '只有文字' }))
  assert.deepEqual(await tool.execute({ action: 'fake', args: {} }, {}), {
    text: '只有文字',
  })
  assert.equal(tool.output.schema.properties.image.required, undefined)
  assert.equal(receiptOutput.schema.properties.image.required, undefined)
})

test('whale 的 help 返回可读文本', async () => {
  const tool = makeTool(async () => ({ text: 'noop' }))
  const result = await tool.execute({ action: 'help', args: {} }, {})
  assert.equal(typeof result.text, 'string')
  assert.match(result.text, /whale 内置动作/)
})
