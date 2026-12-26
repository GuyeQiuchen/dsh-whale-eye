import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  normalizeDesktopIcons,
  formatDesktopIcons,
  findDesktopIcon,
  isDesktopWindow,
  isShellSurface,
  findLaunchCandidate,
  controlsWithinDeadline,
} from '../src/desktop.js'
import { createWhaleEngine } from '../src/engine.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('桌面图标按行、从左到右排列，保留系统名称和图标本体中心', () => {
  const raw = [
    { name: '回收站', x: 38, y: 334, width: 76, height: 52, centerX: 76, centerY: 360 },
    { name: '  此电脑  ', x: 38, y: 31, width: 76, height: 52, centerX: 76, centerY: 57 },
    { name: 'Steam', x: 114, y: 31, width: 76, height: 52, centerX: 152, centerY: 57 },
    { name: '', x: 0, y: 0, width: 10, height: 10, centerX: 5, centerY: 5 },
  ]
  const icons = normalizeDesktopIcons(raw)
  assert.deepEqual(icons.map((icon) => icon.name), ['此电脑', 'Steam', '回收站'])
  const text = formatDesktopIcons(icons)
  assert.match(text, /桌面图标 3 个/)
  assert.match(text, /D1 此电脑\s+中心\(76, 57\)\s+矩形\(38, 31, 76, 52\)/)
  assert.match(text, /D3 回收站/)
})

test('桌面按名打开只接受准确且唯一的名称；没有名称时不猜坐标', () => {
  const icons = normalizeDesktopIcons([
    { name: '微信', x: 38, y: 132, width: 76, height: 52, centerX: 76, centerY: 158 },
    { name: '文件', x: 114, y: 132, width: 76, height: 52, centerX: 152, centerY: 158 },
  ])
  assert.equal(findDesktopIcon(icons, '微信').icon.centerX, 76)
  assert.equal(findDesktopIcon(icons, '微').ok, false)
  assert.equal(findDesktopIcon(icons, '文件管理').ok, false)
  const duplicate = compactDuplicate(icons)
  assert.equal(findDesktopIcon(duplicate, '微信').ok, false)
  assert.match(findDesktopIcon(duplicate, '微信').error, /2 个/)
})

function compactDuplicate(icons) {
  return [...icons, { ...icons[0], x: 190, centerX: 228 }]
}

test('只有新窗口或新激活的非 Shell 窗口才算打开候选；任务栏桌面不算', () => {
  const before = {
    foregroundHandle: 100,
    windows: [{ handle: 100, class: 'Progman', title: 'Program Manager' }, { handle: 200, class: 'Notepad', title: '已有窗口' }],
  }
  assert.equal(isDesktopWindow({ class: 'Progman', title: 'Program Manager' }), true)
  assert.equal(isDesktopWindow({ class: 'Chrome_WidgetWin_1', title: '浏览器' }), false)
  assert.equal(isShellSurface({ class: 'Shell_TrayWnd', title: '' }), true)
  assert.equal(findLaunchCandidate(before, { handle: 100, class: 'Progman', title: 'Program Manager' }, before.windows), null)
  assert.equal(findLaunchCandidate(before, { handle: 300, class: 'Shell_TrayWnd', title: '' }, []), null)
  const fresh = { handle: 400, class: 'WeChatMainWndForPC', title: '微信', pid: 99 }
  assert.equal(findLaunchCandidate(before, fresh, [...before.windows, fresh]).kind, 'foreground')
  assert.equal(findLaunchCandidate(before, fresh, before.windows).kind, 'foreground')
  // 原本就在运行但被激活的应用也能识别；最小化的窗口不算就绪。
  assert.equal(findLaunchCandidate(before, { ...before.windows[1], pid: 5 }, before.windows).kind, 'activated')
  assert.equal(findLaunchCandidate(before, { ...fresh, minimized: true }, [...before.windows, { ...fresh, minimized: true }]), null)
})

test('250ms 预算内返回的窗口控件才可用；迟到结果被丢弃', async () => {
  let calls = 0
  const lateWorker = {
    controls: async () => {
      calls++
      await sleep(45)
      return { ok: true, controls: [{ name: '迟到的按钮' }] }
    },
  }
  const started = performance.now()
  const result = await controlsWithinDeadline({ worker: lateWorker, handle: 8, deadline: started + 20, now: () => performance.now() })
  assert.equal(result, null)
  assert.equal(calls, 1)
  await sleep(50)
  const expired = await controlsWithinDeadline({ worker: lateWorker, handle: 8, deadline: performance.now() - 1, now: () => performance.now() })
  assert.equal(expired, null)
  assert.equal(calls, 1, '预算已过时不再向助手发控件读取')

  const fast = { controls: async () => ({ ok: true, controls: [{ name: '现在可用的按钮' }], truncated: false }) }
  const ok = await controlsWithinDeadline({ worker: fast, handle: 9, deadline: performance.now() + 250, now: () => performance.now() })
  assert.equal(ok.controls[0].name, '现在可用的按钮')
})

function fakeEngine() {
  const calls = []
  const engine = createWhaleEngine({
    primitives: [
      {
        name: 'screen_shot', parameters: {}, timeoutMs: 1000, execute: async () => ({ text: '截屏完成', image: 'fake-image' }),
      },
      {
        name: 'screen_controls', parameters: { desktopIcons: { type: 'boolean' } }, timeoutMs: 1000,
        execute: async (args) => {
          calls.push(['controls', args])
          return { text: args.desktopIcons ? '桌面图标 1 个\nD1 微信 中心(76, 158)' : '控件 1 个\nU1 确定' }
        },
      },
      {
        name: 'screen_click', parameters: { desktopIcon: { type: 'string' }, count: { type: 'number' }, observe: { type: 'boolean' } }, timeoutMs: 1000,
        execute: async (args) => {
          calls.push(['click', args])
          return { desktopReceipt: true, text: '已点击桌面图标「微信」（双击）\n[快速回执] 32ms 内读取到窗口与 5 条控件\n前台窗口: 微信' }
        },
      },
    ],
    meta: { observe: { group: '看', risk: '只读', summary: '看' }, click: { group: '操作', risk: '操作', summary: '点' } },
    groups: ['看', '操作'],
  })
  return { engine, calls }
}

test('观察入口能同时带桌面图标；仍然只调用原有底层动作', async () => {
  const { engine, calls } = fakeEngine()
  const result = await engine.execute({ action: 'observe', args: { desktopIcons: true } }, {})
  assert.match(result.text, /截屏完成/)
  assert.match(result.text, /--- 桌面图标 ---/)
  assert.match(result.text, /D1 微信/)
  assert.deepEqual(calls, [['controls', { desktopIcons: true }]])
})

test('按名打开沿用现有 click，快速回执不被压成一行“已执行”', async () => {
  const { engine, calls } = fakeEngine()
  const result = await engine.execute({ action: 'click', args: { desktopIcon: '微信' } }, {})
  assert.match(result.text, /已点击桌面图标「微信」/)
  assert.match(result.text, /快速回执.*5 条控件/)
  assert.equal(calls[0][0], 'click')
  assert.equal(calls[0][1].desktopIcon, '微信')
})
