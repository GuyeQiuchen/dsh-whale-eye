/**
 * 过程帧：把一批动作执行期间的连续帧，按步骤时间挑成一张「这一批停在了哪里」的网格。
 *
 * 不从每步各截一张图，而是复用流里的帧。每个已完成的步骤只在「动作结束到延时结束」
 * 之间取最后一帧；没让画面变化的步骤会被跳过。结束帧一定保留，
 * 失败时标成「停在第 N 步」，成功时标成「结束」。
 */
import { makeThumb, diffThumbs } from './grid.js'

export const DEFAULT_PROCESS_MAX_FRAMES = 9
// 过程图看的是界面级的小改动（按钮文字、输入框内容）。64×36 的缩略指纹会漏掉
// 小输入框里变一个字符，这里改用细一档的指纹，阈值约为两个指纹像素。
const PROCESS_THUMB_WIDTH = 256
const PROCESS_THUMB_HEIGHT = 144
export const DEFAULT_PROCESS_CHANGE_THRESHOLD = 0.00003

function validFrame(frame) {
  return frame
    && Number.isFinite(frame.at)
    && Number.isFinite(frame.width)
    && Number.isFinite(frame.height)
    && frame.width > 0
    && frame.height > 0
    && frame.data
}

function frameBefore(frames, at) {
  let chosen = null
  for (const frame of frames) {
    if (frame.at <= at) chosen = frame
    else break
  }
  return chosen ?? frames[0]
}

function frameDuring(frames, from, to) {
  let lastInWindow = null
  for (const frame of frames) {
    if (frame.at > to) break
    if (frame.at >= from) lastInWindow = frame
  }
  if (lastInWindow) return lastInWindow
  for (const frame of frames) {
    if (frame.at >= from) return frame
  }
  return frames[frames.length - 1]
}

function limitFrames(frames, maxFrames) {
  const limit = Math.max(2, Math.trunc(maxFrames))
  if (frames.length <= limit) return frames
  const keep = new Map()
  keep.set(0, frames[0])
  keep.set(frames.length - 1, frames[frames.length - 1])
  const slots = limit - 2
  for (let i = 1; i <= slots; i++) {
    const index = Math.round((i * (frames.length - 1)) / (slots + 1))
    keep.set(index, frames[index])
  }
  return [...keep.entries()].sort((a, b) => a[0] - b[0]).map(([, frame]) => frame)
}

/**
 * @param {Array<{at:number,width:number,height:number,data:any}>} frames
 * @param {object} [options]
 * @param {Array<{step:number,startedAt:number,actionDoneAt?:number|null,completedAt:number|null}>} [options.stepTimings]
 * @param {number} [options.failedStep]
 * @param {number} [options.failedAt]
 * @param {number} [options.endedAt]
 * @param {number} [options.actionStartedAt]
 * @param {number} [options.maxFrames]
 * @param {number} [options.threshold]
 * @returns {Array<{at:number,width:number,height:number,data:any,label:string}>}
 */
export function pickProcessFrames(frames, options = {}) {
  const all = (Array.isArray(frames) ? frames : [])
    .filter(validFrame)
    .slice()
    .sort((a, b) => a.at - b.at)
  if (!all.length) return []

  const {
    stepTimings = [],
    failedStep = 0,
    failedAt,
    endedAt,
    actionStartedAt,
    maxFrames = DEFAULT_PROCESS_MAX_FRAMES,
    threshold = DEFAULT_PROCESS_CHANGE_THRESHOLD,
  } = options

  const timings = (Array.isArray(stepTimings) ? stepTimings : [])
    .filter((timing) => timing && Number.isFinite(timing.step) && Number.isFinite(timing.startedAt))
    .slice()
    .sort((a, b) => a.step - b.step)

  const firstStart = timings.length ? timings[0].startedAt : actionStartedAt
  const anchors = []

  anchors.push({
    label: '起始',
    frame: Number.isFinite(firstStart) ? frameBefore(all, firstStart) : all[0],
  })

  for (const timing of timings) {
    if (!Number.isFinite(timing.completedAt)) continue
    if (Number(timing.step) === Number(failedStep)) continue
    const from = Number.isFinite(timing.actionDoneAt) ? timing.actionDoneAt : timing.startedAt
    anchors.push({
      label: `第${timing.step}步`,
      frame: frameDuring(all, from, timing.completedAt),
    })
  }

  const endLabel = failedStep ? `停在第${failedStep}步` : '结束'
  anchors.push({
    label: endLabel,
    frame: all[all.length - 1],
    force: true,
  })

  const picked = []
  let previousThumb = null
  for (let i = 0; i < anchors.length; i++) {
    const anchor = anchors[i]
    if (!anchor.frame) continue
    const thumb = makeThumb(anchor.frame, PROCESS_THUMB_WIDTH, PROCESS_THUMB_HEIGHT)
    const changed = i === 0 || anchor.force || diffThumbs(previousThumb, thumb) >= threshold
    if (!changed) continue
    picked.push({ ...anchor.frame, label: anchor.label })
    previousThumb = thumb
  }

  return limitFrames(picked, maxFrames)
}
