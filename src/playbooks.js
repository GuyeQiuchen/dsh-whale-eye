/**
 * 程序性记忆：模型把重复成功的桌面操作压缩成 playbook，插件持久化并生成运行时 skill。
 * 这不是自动执行器；它先解决“下次还记得更短的做法”，验证通过后再考虑自动执行。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { normalizeTarget } from './targets.js'

export const FAST_SKILL_NAME = 'whale-eye-fast'
export const FAST_SKILL_DESCRIPTION = 'dsh-whale-eye 的快速操作协议和已经学会的 playbook：重复性桌面动作前加载，按需读取最短流程，成功后更新，失败时回退探索；可减少重复摸索和规划。'
export const PLAYBOOK_NAME_RE = /^[a-z][a-z0-9-]{2,49}$/
const MAX_PLAYBOOKS = 40

export function defaultPlaybookDir() {
  const base = process.env.DSH_HOME || join(homedir(), '.dsh')
  return join(base, 'whale-eye', 'playbooks')
}

function cleanText(value, field, { required = false, max = 400 } = {}) {
  const text = typeof value === 'string' ? value.trim() : ''
  if (!text) {
    if (required) throw new Error(`${field} 不能为空`)
    return ''
  }
  if (text.length > max) throw new Error(`${field} 太长（最多 ${max} 字）`)
  return text
}

function cleanList(value, field, { required = false, maxItems = 24, maxLength = 400 } = {}) {
  if (value === undefined || value === null) {
    if (required) throw new Error(`${field} 不能为空`)
    return []
  }
  if (!Array.isArray(value)) throw new Error(`${field} 必须是字符串数组`)
  const out = value.map((item) => cleanText(typeof item === 'string' ? item : JSON.stringify(item), field, { required: true, max: maxLength }))
  if (required && out.length === 0) throw new Error(`${field} 至少需要一项`)
  if (out.length > maxItems) throw new Error(`${field} 最多 ${maxItems} 项`)
  return out
}

function normalizeName(name) {
  const value = String(name ?? '').trim().toLowerCase()
  if (!PLAYBOOK_NAME_RE.test(value)) throw new Error('name 要用小写字母、数字和短横线，例如 save-image，长度 3–50')
  return value
}

function clampInt(value, fallback, min, max, field) {
  if (value === undefined || value === null) return fallback
  const n = Number(value)
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < min || n > max) {
    throw new Error(`${field} 必须是 ${min}–${max} 的整数`)
  }
  return n
}

function onlyKeys(raw, allowed, label) {
  for (const key of Object.keys(raw)) {
    if (!allowed.includes(key)) throw new Error(`${label} 不支持字段 ${key}`)
  }
}

function normalizeDirection(value, field) {
  const direction = value === undefined ? 'down' : String(value).trim().toLowerCase()
  if (direction !== 'down' && direction !== 'up') throw new Error(`${field} 只能是 down 或 up`)
  return direction
}

function normalizeHoverMs(value, field) {
  const n = value === undefined ? 120 : Number(value)
  if (!Number.isFinite(n) || n < 0 || n > 2000) throw new Error(`${field} 必须在 0–2000 毫秒之间`)
  return Math.round(n)
}

/**
 * playbook 的低风险准备动作。这里只接受滚动、移动和“找出来并摆好”，
 * 不保存点击、输入、按键、组合键或序列；决定动作仍由模型发出。
 */
function normalizePrep(value) {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) throw new Error('prep 必须是数组')
  if (value.length > 10) throw new Error('prep 最多 10 项')
  return value.map((raw, index) => {
    const label = `prep[${index}]`
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`${label} 必须是对象`)
    const action = String(raw.action ?? '').trim()
    if (action === 'scroll') {
      onlyKeys(raw, ['action', 'direction', 'notches'], label)
      return {
        action,
        direction: normalizeDirection(raw.direction, `${label}.direction`),
        notches: clampInt(raw.notches, 3, 1, 12, `${label}.notches`),
      }
    }
    if (action === 'reveal') {
      onlyKeys(raw, ['action', 'target', 'direction', 'maxScrolls', 'move', 'hoverMs'], label)
      if (raw.move !== undefined && typeof raw.move !== 'boolean') throw new Error(`${label}.move 必须是布尔值`)
      return {
        action,
        target: normalizeTarget(raw.target),
        direction: normalizeDirection(raw.direction, `${label}.direction`),
        maxScrolls: clampInt(raw.maxScrolls, 4, 0, 10, `${label}.maxScrolls`),
        move: raw.move ?? true,
        hoverMs: normalizeHoverMs(raw.hoverMs, `${label}.hoverMs`),
      }
    }
    if (action === 'move') {
      onlyKeys(raw, ['action', 'target', 'hoverMs'], label)
      return {
        action,
        target: normalizeTarget(raw.target),
        hoverMs: normalizeHoverMs(raw.hoverMs, `${label}.hoverMs`),
      }
    }
    throw new Error(`${label}.action 不支持：${action || '（空）'}；只能是 reveal / scroll / move`)
  })
}

function normalizePlaybook(input) {
  return {
    name: normalizeName(input.name),
    description: cleanText(input.description, 'description', { required: true, max: 160 }),
    when: cleanText(input.when, 'when', { required: true, max: 300 }),
    steps: cleanList(input.steps, 'steps', { required: true, maxItems: 24, maxLength: 400 }),
    expect: cleanList(input.expect, 'expect', { required: false, maxItems: 12, maxLength: 400 }),
    notes: cleanText(input.notes, 'notes', { required: false, max: 1000 }),
    tags: cleanList(input.tags, 'tags', { required: false, maxItems: 12, maxLength: 40 }),
    prep: normalizePrep(input.prep),
  }
}

export function createPlaybookStore(dir = defaultPlaybookDir()) {
  const file = join(dir, 'playbooks.json')
  let cache = null

  const read = () => {
    if (cache) return cache
    if (!existsSync(file)) {
      cache = { version: 1, playbooks: {} }
      return cache
    }
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    const playbooks = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed.playbooks : undefined
    const validEntries = playbooks && typeof playbooks === 'object' && !Array.isArray(playbooks)
      && Object.values(playbooks).every((item) => item && typeof item === 'object' && !Array.isArray(item))
    if (!validEntries) {
      throw new Error('playbook 存储格式损坏，请检查 ' + file)
    }
    cache = { version: 1, playbooks }
    return cache
  }

  const write = (data) => {
    mkdirSync(dir, { recursive: true })
    const tmp = `${file}.${process.pid}.tmp`
    writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8')
    try { renameSync(tmp, file) } catch (error) {
      try { unlinkSync(tmp) } catch { /* ignore */ }
      throw error
    }
    cache = data
  }

  const sorted = () => Object.values(read().playbooks).sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))

  return {
    dir, file,
    list() { return sorted() },
    get(name) { return read().playbooks[normalizeName(name)] ?? null },
    save(input) {
      const data = read()
      const next = normalizePlaybook(input)
      const prev = data.playbooks[next.name]
      if (!prev && Object.keys(data.playbooks).length >= MAX_PLAYBOOKS) {
        throw new Error(`playbook 最多保存 ${MAX_PLAYBOOKS} 条，请先删除不需要的`)
      }
      const semanticChanged = !prev || JSON.stringify(prev.steps) !== JSON.stringify(next.steps)
        || JSON.stringify(prev.expect) !== JSON.stringify(next.expect) || prev.when !== next.when
        || JSON.stringify(prev.prep ?? []) !== JSON.stringify(next.prep)
      const now = new Date().toISOString()
      const nextItem = {
        ...next,
        revision: (prev?.revision ?? 0) + 1,
        successCount: semanticChanged ? 0 : (prev?.successCount ?? 0),
        failureCount: semanticChanged ? 0 : (prev?.failureCount ?? 0),
        createdAt: prev?.createdAt ?? now,
        updatedAt: now,
      }
      // 先写副本再替换缓存；写盘失败时内存里的旧数据保持原样
      write({ version: 1, playbooks: { ...data.playbooks, [next.name]: nextItem } })
      return nextItem
    },
    note(name, outcome) {
      const data = read()
      const key = normalizeName(name)
      const item = data.playbooks[key]
      if (!item) throw new Error(`没有 playbook ${key}`)
      if (outcome !== 'success' && outcome !== 'failure') throw new Error('outcome 只能是 success 或 failure')
      const nextItem = { ...item }
      if (outcome === 'success') nextItem.successCount = (item.successCount ?? 0) + 1
      else nextItem.failureCount = (item.failureCount ?? 0) + 1
      nextItem.updatedAt = new Date().toISOString()
      write({ version: 1, playbooks: { ...data.playbooks, [key]: nextItem } })
      return nextItem
    },
    remove(name) {
      const data = read()
      const key = normalizeName(name)
      if (!data.playbooks[key]) return false
      const playbooks = { ...data.playbooks }
      delete playbooks[key]
      write({ version: 1, playbooks })
      return true
    },
  }
}

export function renderFastSkill(playbooks = []) {
  const lines = [
    '# whale-eye 快速操作协议',
    '',
    '这份 skill 配合 dsh-whale-eye 用，目标是让重复性桌面动作逐步变短，而不是让模型少观察。',
    '统一入口是 `whale`：`whale({action:"playbook", args:{op:"get", name:"..."}})`。这里说的 playbook 操作都走 `action:"playbook"` 的 `op`；底层 `screen_*` 只通过 `action:"advanced"` 应急调用。',
    '',
    '## 执行协议',
    '',
    '- 重复性动作开始前，先看下面已有的 playbook；它匹配当前窗口和任务时才复用。',
    '- 动作回执默认附动作结束后的结果图；那张图就是最终画面；直接看它判断，不要仅为确认再截屏。不需要图时才在当次调用传 observe:false。只有 expect 失败或未确认、画面看不清，或需要 OCR/控件/放大细节时才 observe。',
    '- 用 `whale({action:"playbook", args:{op:"get", name:"名称"}})` 读取具体步骤。不要只看摘要就执行。',
    '- 需要插件帮忙滚动露出目标或移动鼠标时，先确认 `when` 匹配，再用 `whale({action:"playbook", args:{op:"apply", name:"名称"}})`；它只执行 prep 里的低风险准备动作，不点击、不输入，点击仍由你决定。',
    '- 每次只做一个最小必要动作；成功后直接前进，不要重述已完成步骤。失败时只做一次修复，再失败就重新观察。',
    '- 第一次做某个流程时正常探索；成功后，如果流程可能复用，用 `whale({action:"playbook", args:{op:"save", ...}})` 把它压成更短、带前置条件和预期结果的步骤。',
    '- 找到了更短的做法（例如 5 步变 2 步）就更新同一条 playbook；写清 `when`，不要把绝对坐标当条件。',
    '- 每次实际使用后，用 `whale({action:"playbook", args:{op:"note", name:"名称", outcome:"success"}})` 记成功或失败。失败多、界面变化时要降低依赖并重新探索。',
    '- 新保存后如果当前对话需要最新版本，重新加载本 skill 或调用 `whale({action:"playbook", args:{op:"get", name:"名称"}})`。',
    '',
    '## 已记住的 playbook',
    '',
  ]
  if (playbooks.length === 0) {
    lines.push('（还没有。先完成任务，成功后再保存。不要为了填满而编造流程。）')
  } else {
    for (const item of playbooks.slice(0, MAX_PLAYBOOKS)) {
      const ok = item.successCount ?? 0
      const fail = item.failureCount ?? 0
      lines.push('- `' + item.name + '`（成功 ' + ok + ' / 失败 ' + fail + '）：' + item.description + ' 适用：' + item.when)
    }
  }
  return lines.join('\n')
}

/** 新用户回合开始前注入的短提醒，不依赖模型自己加载 skill。 */
export function renderPlaybookReminder(playbooks = []) {
  const lines = [
    '[dsh-whale-eye] 本轮如果涉及桌面操作：先用 whale({action:"playbook", args:{op:"list"}}) 看有没有已学会的流程；匹配时用 whale({action:"playbook", args:{op:"get", name:"名称"}}) 读完整步骤，并核对 when。',
    '把绝对坐标当流程条件不可靠；应记录窗口、标题、文本、文件等可核对条件。成功后用 whale({action:"playbook", args:{op:"save", ...}}) 保存更短流程，用 whale({action:"playbook", args:{op:"note", name:"名称", outcome:"success"}}) 记成功/失败。',
  ]
  if (playbooks.length === 0) {
    lines.push('还没有 playbook；第一次成功后记得保存。')
  } else {
    lines.push('已有 playbook:')
    for (const item of playbooks.slice(0, 8)) {
      lines.push(`- ${item.name}: ${item.description}（适用：${item.when}；成功 ${item.successCount ?? 0} / 失败 ${item.failureCount ?? 0}）`)
    }
    if (playbooks.length > 8) lines.push(`- …另有 ${playbooks.length - 8} 条，用 whale({action:"playbook", args:{op:"list"}}) 查看`)
  }
  return lines.join('\n')
}

/** 屏幕结果里附带的极短提醒；只在有截图/瓦片/变化注入时出现。 */
export function renderPlaybookHint(playbooks = []) {
  if (playbooks.length === 0) {
    return '提示: 如果这是会重复的桌面流程，成功后用 whale({action:"playbook", args:{op:"save", ...}}) 记录最短步骤。'
  }
  const names = playbooks.slice(0, 3).map((item) => item.name).join('、')
  const more = playbooks.length > 3 ? ` 等 ${playbooks.length} 条` : ''
  return `提示: 重复动作先查 whale({action:"playbook", args:{op:"list"}})；已有 ${names}${more}。`
}
