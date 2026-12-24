// 动作回执：把截图帧/过程图存成 DSH 附件，让工具结果能直接携带图片。
import { readFileSync } from 'node:fs'
import { makeThumb, diffThumbs } from './grid.js'

// 判断「这一步有没有让画面变化」时用的细指纹。工具回执看的是界面级的小改动
// （按钮、输入框里的一个字符），64×36 的指纹会漏掉；阈值约为两个指纹像素。
export const RECEIPT_THUMB_WIDTH = 256
export const RECEIPT_THUMB_HEIGHT = 144
export const RECEIPT_CHANGE_THRESHOLD = 0.00003

/** 工具输出 schema 里的可选项：一张透明引用，不是文件路径。 */
export const screenshotImageSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    attachmentId: { type: 'string', required: true },
    mediaType: {
      type: 'string',
      enum: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'],
      required: true,
    },
    bytes: { type: 'integer', required: true },
    width: { type: 'integer', required: true },
    height: { type: 'integer', required: true },
    name: { type: 'string' },
  },
}

/** 输出是「文本 + 可选图片」；render 把图片以原生 image block 送回模型。 */
export const receiptOutput = {
  schema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      text: { type: 'string', required: true },
      image: screenshotImageSchema,
    },
  },
  render: (_args, value) => {
    const blocks = [{ type: 'text', text: value?.text ?? '' }]
    if (value?.image) blocks.push({ type: 'image', attachment: value.image })
    return blocks
  },
}

/** 从 DSH 附件服务的返回值里挑出 ImageBlock 所需的字段。 */
export function imageRefFromSaved(saved) {
  if (!saved || !saved.attachmentId) return null
  return {
    attachmentId: saved.attachmentId,
    mediaType: saved.mediaType,
    bytes: saved.bytes,
    width: saved.width,
    height: saved.height,
    ...saved.name === undefined ? {} : { name: saved.name },
  }
}

/** 比较动作前后的两帧；尺寸变了或取不到帧时按「变了」处理。 */
export function framesChanged(before, after) {
  if (!before || !after) return true
  if (!before.data || !after.data) return true
  if (before.width !== after.width || before.height !== after.height) return true
  const a = makeThumb(before, RECEIPT_THUMB_WIDTH, RECEIPT_THUMB_HEIGHT)
  const b = makeThumb(after, RECEIPT_THUMB_WIDTH, RECEIPT_THUMB_HEIGHT)
  return diffThumbs(a, b) >= RECEIPT_CHANGE_THRESHOLD
}

/**
 * 当前模型路由是否声明支持图片输入。取不到路由或 llm 服务时返回 false，
 * 由调用方退回只返回文件路径，避免把图片塞给纯文本模型。
 */
export async function routeAcceptsImages(ctx, exec) {
  try {
    const agent = exec?.agent
    const routed = agent?.session?.requestHeader?.()?.config
    const current = agent?.model?.current?.()
    const provider = current?.provider ?? routed?.provider ?? agent?.options?.provider
    const model = current?.model ?? routed?.model ?? agent?.options?.model
    const llm = typeof ctx?.get === 'function' ? ctx.get('llm') : undefined
    if (!provider || !model || !llm) return false
    const info = await llm.resolveModelInfo(provider, model, exec?.signal)
    return Array.isArray(info?.inputModalities) && info.inputModalities.includes('image')
  } catch {
    return false
  }
}

/**
 * 把已经落盘的 PNG 读出来，交给宿主附件服务。图片输入不支持或附件服务不可用时
 * 返回 null；这里不吞掉真正的保存错误，让上层决定是否退回路径。
 */
export async function saveImageFromPng(ctx, exec, filePath, name) {
  if (!(await routeAcceptsImages(ctx, exec))) return null
  const attachments = ctx?.attachments
  if (!attachments?.saveImage) return null
  const data = readFileSync(filePath)
  const saved = await attachments.saveImage({ data, mediaType: 'image/png', name })
  return imageRefFromSaved(saved)
}
