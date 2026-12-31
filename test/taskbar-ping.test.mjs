import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import {
  apply,
  createPinger,
  isUserQuestionCall,
  DEFAULTS,
} from '../src/taskbar-ping.js'

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function fakeCtx() {
  const handlers = new Map()
  return {
    handlers,
    on(name, fn) {
      assert.equal(handlers.has(name), false, `重复注册 ${name}`)
      handlers.set(name, fn)
      return () => handlers.delete(name)
    },
  }
}

test('只认真正带问题的 ask_user_question 调用，不误伤其它工具或取消的调用', () => {
  const base = {
    name: 'ask_user_question',
    agent: { id: 'root' },
    signal: { aborted: false },
    arguments: { questions: [{ id: 'q1', question: '选哪个？' }] },
  }
  assert.equal(isUserQuestionCall(base), true)
  assert.equal(isUserQuestionCall({ ...base, signal: undefined }), true)
  assert.equal(isUserQuestionCall({ ...base, name: 'bash' }), false)
  assert.equal(isUserQuestionCall({ ...base, agent: undefined }), false)
  assert.equal(isUserQuestionCall({ ...base, signal: { aborted: true } }), false)
  assert.equal(isUserQuestionCall({ ...base, arguments: { questions: [] } }), false)
  assert.equal(isUserQuestionCall({ ...base, arguments: {} }), false)
  assert.equal(isUserQuestionCall(null), false)
})

test('一次提问在工具即将执行时闪，仍继续执行 next 且不改变返回值', async () => {
  const ctx = fakeCtx()
  const launches = []
  let timestamp = 10000
  apply(ctx, { count: 2, minIntervalMs: 1500, processName: 'DSH' }, {
    now: () => timestamp, launch: (settings) => launches.push(settings),
  })
  assert.deepEqual([...ctx.handlers.keys()].sort(), ['agent/status', 'tools/execute'])

  const exec = {
    name: 'ask_user_question', agent: { id: 'root' }, signal: { aborted: false },
    arguments: { questions: [{ id: 'q', question: '继续吗？' }] },
  }
  const expected = { ok: true }
  let called = 0
  const result = await ctx.handlers.get('tools/execute')(exec, async () => {
    called++
    return expected
  })
  assert.equal(result, expected)
  assert.equal(called, 1)
  assert.equal(launches.length, 1)
  assert.equal(launches[0].count, 2)
  assert.equal(launches[0].processName, 'DSH')
})

test('普通工具、空问题、取消调用和关闭模块都不闪，但 next 仍被调用', async () => {
  const launches = []
  const options = { now: () => 5000, launch: (settings) => launches.push(settings) }
  const ctx = fakeCtx()
  apply(ctx, {}, options)
  const onTool = ctx.handlers.get('tools/execute')
  const next = async () => 'ok'
  for (const exec of [
    { name: 'bash', agent: {}, arguments: { command: 'echo hi' } },
    { name: 'ask_user_question', agent: {}, arguments: { questions: [] } },
    { name: 'ask_user_question', agent: {}, signal: { aborted: true }, arguments: { questions: [{ id: 'q' }] } },
    { name: 'ask_user_question', arguments: { questions: [{ id: 'q' }] } },
  ]) assert.equal(await onTool(exec, next), 'ok')
  assert.equal(launches.length, 0)

  const off = fakeCtx()
  apply(off, { enabled: false }, options)
  assert.equal(off.handlers.size, 0)
})

test('保留回合结束闪动：必须见过 running 后的 idle 才闪，单独 idle 不闪', () => {
  const ctx = fakeCtx()
  const launches = []
  apply(ctx, {}, { now: () => 2000, launch: (settings) => launches.push(settings.count) })
  const onStatus = ctx.handlers.get('agent/status')
  onStatus({ status: 'idle' })
  assert.equal(launches.length, 0)
  onStatus({ status: 'running' })
  onStatus({ status: 'idle' })
  assert.deepEqual(launches, [1])
  onStatus({ status: 'idle' })
  assert.equal(launches.length, 1)
})

test('回答完成与提问共用最小间隔：太近的第二次闪被节流，过了间隔再放行', () => {
  const clock = { value: 10000 }
  const launches = []
  const ping = createPinger({ minIntervalMs: 1500, count: 1 }, {
    now: () => clock.value, launch: (settings) => launches.push([clock.value, settings.count]),
  })
  assert.equal(ping(), true)
  clock.value = 10500
  assert.equal(ping(), false)
  clock.value = 11499
  assert.equal(ping(), false)
  clock.value = 11500
  assert.equal(ping(), true)
  assert.deepEqual(launches, [[10000, 1], [11500, 1]])
})

test('提问闪动和回合结束闪动共用同一个节流器', () => {
  const ctx = fakeCtx()
  const clock = { value: 10000 }
  const launches = []
  apply(ctx, { minIntervalMs: 1500 }, { now: () => clock.value, launch: (settings) => launches.push(clock.value) })
  const onStatus = ctx.handlers.get('agent/status')
  const onTool = ctx.handlers.get('tools/execute')
  const ask = {
    name: 'ask_user_question', agent: {}, signal: { aborted: false },
    arguments: { questions: [{ id: 'q', question: '确认？' }] },
  }
  onStatus({ status: 'running' })
  onStatus({ status: 'idle' })
  clock.value = 10500
  onTool(ask, async () => 'ok')
  assert.deepEqual(launches, [10000])
  clock.value = 12000
  onTool(ask, async () => 'ok')
  assert.deepEqual(launches, [10000, 12000])
})

test('卸载清理函数移除全部监听，停用后不再响应事件', () => {
  const ctx = fakeCtx()
  const launches = []
  const dispose = apply(ctx, {}, { now: () => 10000, launch: () => launches.push(1) })
  assert.equal(ctx.handlers.size, 2)
  assert.equal(typeof dispose, 'function')
  dispose()
  assert.equal(ctx.handlers.size, 0)
  assert.equal(launches.length, 0)
})

test('非法 minIntervalMs 回落默认值，不会导致永远不闪或 NaN', () => {
  assert.deepEqual(DEFAULTS, {
    enabled: true, count: 1, minIntervalMs: 1500, processName: 'DeepSeek Harness',
  })
  const clock = { value: 10000 }
  const launches = []
  const ping = createPinger({ minIntervalMs: NaN, count: 1 }, { now: () => clock.value, launch: () => launches.push(1) })
  // createPinger 本身原样使用传入值；apply 层负责清洗 NaN
  const ctx = fakeCtx()
  apply(ctx, { minIntervalMs: 'bad' }, { now: () => clock.value, launch: () => launches.push(1) })
  const onStatus = ctx.handlers.get('agent/status')
  onStatus({ status: 'running' })
  onStatus({ status: 'idle' })
  clock.value += 1000 // 小于默认 1500
  onStatus({ status: 'running' })
  onStatus({ status: 'idle' })
  assert.equal(launches.length, 1)
  clock.value += 600 // 累计 1600 > 1500
  onStatus({ status: 'running' })
  onStatus({ status: 'idle' })
  assert.equal(launches.length, 2)
  assert.equal(typeof ping, 'function')
})

test('合并接线完整：子入口导出、PowerShell 脚本、cordis.patch.yml 组件声明都在', () => {
  const pkg = JSON.parse(readFileSync(path.join(rootDir, 'package.json'), 'utf8'))
  assert.equal(pkg.version, '0.7.2-OC')
  assert.equal(pkg.exports['./taskbar-ping'], './src/taskbar-ping.js')
  assert.ok(existsSync(path.join(rootDir, 'src', 'taskbar-ping.js')))
  assert.ok(existsSync(path.join(rootDir, 'src', 'taskbar-ping-flash.ps1')))

  const patch = readFileSync(path.join(rootDir, 'cordis.patch.yml'), 'utf8')
  assert.match(patch, /id: taskbar-ping/)
  assert.match(patch, /name: 'dsh-whale-eye\/taskbar-ping'/)
  assert.match(patch, /id: dsh-whale-eye/)
})

test('子组件中文显示名、中文描述和原图标已按官方 locale/icon 约定导出', () => {
  const pkg = JSON.parse(readFileSync(path.join(rootDir, 'package.json'), 'utf8'))
  assert.equal(pkg.exports['./taskbar-ping/locale/*.json'], './locale/taskbar-ping/*.json')
  assert.equal(pkg.exports['./taskbar-ping/icon'], './src/taskbar-ping-icon.svg')
  assert.ok(pkg.files.includes('locale'))

  const zh = JSON.parse(readFileSync(path.join(rootDir, 'locale', 'taskbar-ping', 'zh.json'), 'utf8'))
  const en = JSON.parse(readFileSync(path.join(rootDir, 'locale', 'taskbar-ping', 'en.json'), 'utf8'))
  assert.equal(zh.meta.title, '任务栏闪动')
  assert.equal(typeof zh.meta.description, 'string')
  assert.ok(zh.meta.description.length > 0)
  assert.equal(en.meta.title, 'Taskbar ping')
  assert.ok(existsSync(path.join(rootDir, 'src', 'taskbar-ping-icon.svg')))
  assert.ok(existsSync(path.join(rootDir, 'src', 'taskbar-ping-flash.ps1')))
})
