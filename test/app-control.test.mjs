import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  enrichAppWindows,
  appWindowRows,
  selectAppWindows,
  formatAppWindows,
  formatAmbiguousSelection,
  buildLauncherScript,
  terminateProcessByPid,
} from '../src/app-control.js'
import { findLaunchCandidate } from '../src/desktop.js'
import { createWhaleEngine } from '../src/engine.js'

const raw = [
  { handle: 1, pid: 100, title: '周杰伦 - 告白气球 - QQ音乐', class: 'TXGuiFoundation', minimized: false },
  { handle: 2, pid: 200, title: '记事本', class: 'Notepad', minimized: false },
  { handle: 3, pid: 100, title: 'QQMusic Update', class: 'Other', minimized: true },
  { handle: 4, pid: 300, title: '文件资源管理器 - 下载', class: 'CabinetWClass', minimized: false },
  { handle: 5, pid: 300, title: '   ', class: 'Helper', minimized: false },
  { handle: 6, pid: 300, title: '', class: 'Shell_TrayWnd', minimized: false },
]

function enriched() {
  const paths = { 100: 'C:\\Program Files\\Tencent\\QQMusic\\QQMusic.exe', 200: 'C:\\Windows\\System32\\notepad.exe', 300: 'C:\\Windows\\explorer.exe' }
  let lookups = 0
  const rows = enrichAppWindows(raw, (pid) => { lookups++; return paths[pid] || '' })
  assert.equal(lookups, 3, '每个 PID 只查询一次进程名')
  return rows
}

test('应用窗口按进程名补全，Shell 和空白标题行不进入候选', () => {
  const rows = enriched()
  assert.equal(rows[0].process, 'QQMusic.exe')
  assert.equal(rows[1].process, 'notepad.exe')
  assert.deepEqual(appWindowRows(rows).map((w) => w.handle), [1, 2, 3, 4])
  assert.equal(enrichAppWindows(raw.slice(0, 1), () => { throw new Error('access denied') })[0].process, '')
})

test('按进程名、标题子串或精确 PID 选唯一窗口；多个同分结果必须交回列表', () => {
  const rows = enriched()
  assert.equal(selectAppWindows(rows, { name: 'qqmusic' }).windows[0].handle, 1)
  assert.equal(selectAppWindows(rows, { name: '气球' }).windows[0].handle, 1)
  assert.equal(selectAppWindows(rows, { name: '记事本' }).windows[0].pid, 200)
  assert.equal(selectAppWindows(rows, { pid: 100, name: '气球' }).ok, true)
  assert.equal(selectAppWindows(rows, { pid: 100 }).ok, false, '同进程两个窗口不能擅自选第一个')
  assert.equal(selectAppWindows(rows, { name: 'QQMusic' }).ok, false, '进程名和标题同时命中两个窗口时要消歧')
  const mismatch = selectAppWindows(rows, { pid: 200, name: 'QQ音乐' })
  assert.equal(mismatch.ok, false)
  assert.equal(mismatch.candidates.length, 0)
  assert.match(selectAppWindows(rows, {}).error, /需要 name/)
  assert.match(selectAppWindows(rows, { pid: 0 }).error, /pid 不合法/)
  const ambiguity = selectAppWindows(rows, { pid: 100 })
  assert.match(formatAmbiguousSelection(ambiguity, '关闭'), /PID 100.*QQMusic\.exe/)
  assert.match(formatAppWindows(rows), /可见应用窗口 4 个[\s\S]*PID 100 · QQMusic\.exe/)
})

test('启动脚本把应用名作为数据编码传给 PowerShell，不拼命令', () => {
  const name = "测试'应用; Remove-Item C:\\temp\\x"
  const script = buildLauncherScript(name)
  const encoded = /FromBase64String\('([^']+)'\)/.exec(script)[1]
  assert.equal(JSON.parse(Buffer.from(encoded, 'base64').toString('utf8')).name, name)
  assert.equal(script.includes(name), false)
  assert.match(script, /Get-StartApps/)
  assert.match(script, /Start-Process -FilePath \$command\.Source/)
  assert.match(script, /Get-Command -Name \$name -CommandType Application/)
})

test('force 结束只报告确认结果；超时仍活着不能假装成功', async () => {
  const killed = []
  const result = await terminateProcessByPid(42, { kill: (pid, sig) => { killed.push([pid, sig]) }, alive: () => false, timeoutMs: 20 })
  assert.deepEqual(result, { ok: true })
  assert.deepEqual(killed, [[42, 'SIGKILL']])
  const never = await terminateProcessByPid(43, { kill: () => true, alive: () => true, sleep: async () => {}, timeoutMs: 0 })
  assert.equal(never.ok, false)
  assert.match(never.error, /仍存在/)
  const denied = await terminateProcessByPid(44, { kill: () => { const e = new Error('拒绝访问'); e.code = 'EPERM'; throw e } })
  assert.equal(denied.ok, false)
  assert.match(denied.error, /失败/)
  const gone = await terminateProcessByPid(45, { kill: () => { const e = new Error('not found'); e.code = 'ESRCH'; throw e } })
  assert.equal(gone.ok, true)
  assert.equal(gone.alreadyGone, true)
})

test('API 启动确认不把动作前就留在前台的旧窗口当成刚激活', () => {
  const unchanged = { handle: 100, class: 'Chrome_WidgetWin_1', title: '原来就在前台', pid: 5 }
  const before = { foregroundHandle: 100, windows: [unchanged] }
  assert.equal(findLaunchCandidate(before, unchanged, before.windows), null)
  const existingOther = { handle: 200, class: 'Notepad', title: '已有记事本', pid: 7 }
  const beforeWithOther = { foregroundHandle: 100, windows: [...before.windows, existingOther] }
  assert.equal(findLaunchCandidate(beforeWithOther, existingOther, beforeWithOther.windows).kind, 'activated')
})

test('whale 的 app 意图仍只有现有工具入口，参数送内部执行器且保留详细回执和图片', async () => {
  const calls = []
  const engine = createWhaleEngine({
    primitives: [{
      name: 'whale_app',
      parameters: { op: { type: 'string', required: true }, name: { type: 'string' }, pid: { type: 'number' }, force: { type: 'boolean' }, observe: { type: 'boolean' } },
      timeoutMs: 1000,
      execute: async (args) => {
        calls.push(args)
        return { text: '已请求启动「QQ音乐」，250ms 内未确认到新窗口或前台切换', appReceipt: true, image: 'fake-image' }
      },
    }],
  })
  const result = await engine.execute({ action: 'app', args: { op: 'open', name: 'QQ音乐' } }, {})
  assert.deepEqual(calls, [{ op: 'open', name: 'QQ音乐' }])
  assert.match(result.text, /已请求启动/)
  assert.equal(result.image, 'fake-image')
})
