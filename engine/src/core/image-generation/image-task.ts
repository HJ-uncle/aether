import type { ImageDelegationDiagnostic } from '../../shared/image-delegation.js'
import type { StoredRun } from '../../storage/root-runs/index.js'
import type { Message } from '../agent-context/types.js'
import type { RequestDispatchDiagnostic } from '../llm-adapter/types.js'
import { explicitCount } from './batch-plan.js'

export const IMAGE_TOOL_GUIDANCE = '本轮已挂载 generate_image。用户明确要实际生成、绘制、合成或修改图片时，直接调用，不要只给提示词或教程。用户指定画幅或清晰度（如 4:3、2K/2048x1536、4K/4096x3072）时直接通过 aspectRatio / size / quality 参数请求原生出图；未指定时文生图默认 4:3（按所选连接能力自动适配）。除非用户明确要求本地后期处理，否则不要用本地脚本裁切或插值放大来冒充原生比例/高分辨率；若网关不支持某规格，如实说明并改用支持的规格。多张独立图用 frames 每张一项，不拼图。只讨论、写提示词、明确不要出图时不调用。以已登记的原图为准，部分完成或失败要如实说明，已提交或状态不明不得重复购买。'

const unavailable: Record<NonNullable<ImageDelegationDiagnostic['reason']>, string> = {
  off: '本轮已关闭图像委派。请在输入框的模型菜单中启用图像模型。',
  missing: '本轮没有可用的图像连接。请在模型菜单选择可用的图像模型，或到模型设置添加连接。',
  disabled: '所选图像连接已停用。请在模型设置启用，或在模型菜单重新选择。',
  'credential-unavailable': '图像连接的凭据不可用。请在模型设置检查该连接的凭据。',
  'tool-calling-unsupported': '当前对话模型未启用工具调用。请切换到支持工具的对话模型，或直接选择图像模型。',
  'engine-unsupported': '当前引擎不支持图像委派。请更新引擎，或直接选择图像模型。',
  'probe-failed': '暂时无法确认图像连接状态。请检查引擎连接，稍后在模型菜单重新选择。',
  'agent-denied': '当前 Agent 未获准生成图片。请检查 Agent 的媒体工具权限，或切换到获授权的 Agent。',
  'request-denied': '本轮工具范围不允许生成图片。请检查本轮的工具权限。',
  'not-registered': '本轮未能启用图片生成工具。请检查图像连接与工具权限。',
}
export function imageUnavailableMessage(reason: ImageDelegationDiagnostic['reason']): string {
  return unavailable[reason ?? 'not-registered']
}

/** A narrow completion check, not a router or an authorization to generate. Do not infer
 * intent from history, attachments, quoted examples, a prefix of a long brief or runtime hints. */
export function requestedImages(content: Message['content']): number | undefined {
  const text = (typeof content === 'string' ? content : Array.isArray(content)
    ? content.flatMap(part => part.type === 'text' ? [part.text] : []).join('\n') : '')
    .replace(/<!--aether-delivery:v1-->[\s\S]*?<!--\/aether-delivery-->/g, '')
    .replace(/<!--aether-refs:[\s\S]*?-->/g, '').trim()
  if (!text || text.length > 1024 || /<reference\b|```|[“”「」『』"`?？]|(?:^|\n)\s*>/i.test(text)) return
  if (/不要|不必|不需要|先不|别(?:画|生成|出|做|调用)|暂不|取消|停止|不用|提示[词语]|咒语|教程|方法|怎么|如何|为什么|是否|能否|解释|分析|排查|举例|代码|脚本|流程图|架构图|图表|表格|图标|[条饼柱折]形?图|时序图|思维导图|分镜脚本|[音视]频|只(?:想|要|需)(?:听|看|文字|描述|方案)|不(?:允许|用再|准|想|会|要|能|可以|可)(?:画|生图|出图|生成|调用)|不出图|模型设置|图片(?:的)?(?:显示|加载|路径|链接|处理|格式|大小|参数|接口|组件|代码|教程|功能|按钮)|\b(?:css|html|svg|mermaid|api|ui|json|sql|settings)\b|\b(?:don['’]t|do not|never|without|how|why|explain|tutorial|prompts?|code|diagram|video)\b/i.test(text)) return
  const command = text.replace(/^(?:(?:请你?|麻烦你?|直接|帮我|给我|为我|现在|再|想要|我想要?|我要|please)\s*)+/i, '')
  const request = /^(?:画(?!面|质|布|幅|图软件|风)|绘制|重绘|生图|出图|文生图|图生图)/.test(command)
    || /^(?:生成|出|做|制作|来|设计|合成|修改|编辑|修复|把|将|用|基于|参考|[\d一二两三四五六七八九十]+张)[^\n]{0,220}?(?:图片|照片|插画|图像|海报|壁纸|头像|画面|幅画|参考图|底图|张图|个图|图(?:$|[，。！\s]))/.test(command)
    || /^(?:draw|paint|(?:make|generate|create|edit|combine)\b[^\n]{0,100}\b(?:images?|pictures?|photos?|illustrations?|posters?|wallpapers?))\b/i.test(command)
  if (!request || /^(?:把|将|用|基于|参考)/.test(command) && !/生成|合成|合并|融合|改成|换成|绘制|画出|编辑|重绘|出图|拼成/.test(command)) return
  return explicitCount(text) ?? 1
}

/** Keep the last ordinary physical request, including compatibility retries. Never mix
 * in compaction, memory or answer-only budget finalization requests. */
export function observeImageDispatch(decision: ImageDelegationDiagnostic, wire?: RequestDispatchDiagnostic): void {
  decision.wireIncluded = wire?.wireIncluded
  decision.adapter = wire?.adapter
  decision.toolChoice = wire?.toolChoice
}

export function imageRequestHint(count: number, correcting: boolean): string | undefined {
  const quantity = count > 1 ? `用户要求 ${count} 张图片，请用 frames 分别描述各张独立成品；连续画面遵循用户要求。` : ''
  if (!correcting) return quantity || undefined
  return '上次仅返回了文字，本轮尚未提交出图。若用户仍明确需要实际图片且符合安全要求，请直接调用 generate_image。不要声称已生成或再次要求用户手动操作。若确有阻碍，请说明具体原因。' + quantity
}

type Completion = { kind: 'correct' } | { kind: 'partial'; message: string } | { kind: 'failed'; code: string; message: string }
/** Evaluate only a freshly admitted root's own persisted receipts. A code path with
 * unknown dispatch state must never turn into a fresh (potentially billable) order. */
export function checkImageCompletion(decision: ImageDelegationDiagnostic, run: StoredRun | null, count: number,
  canCorrect: boolean, steered: boolean): Completion | undefined {
  if (!run || run.attemptId !== decision.attemptId || run.status !== 'running') {
    return { kind: 'failed', code: 'IMAGE_STATE_UNKNOWN', message: '无法确认本轮出图状态。请先核对已有图片和网关记录，未自动重试。' }
  }
  const frames = run.imageBatch?.frames ?? []
  const saved = frames.filter(f => f.state === 'succeeded' && f.assetId)
  const completed = saved.length
  const uncertain = frames.some(f => f.submission === 'unknown' || f.submission === undefined)
  if (completed) {
    const total = Math.max(frames.length, count)
    if (completed >= total) return
    const incomplete = frames.filter(f => f.state !== 'succeeded' || !f.assetId)
    const numbers = (list: typeof frames) => list.slice(0, 6).map(f => f.index).join('、')
    const kept = saved.length <= 6 ? `第 ${numbers(saved)} 张已保存。` : '已保留生成的原图。'
    const missing = !incomplete.length ? '' : incomplete.length <= 6 ? `第 ${numbers(incomplete)} 张未完成。`
      : `第 ${numbers(incomplete)} 张等共 ${incomplete.length} 张未完成。`
    const unplanned = count > frames.length ? `另有 ${count - frames.length} 张没有出图记录。` : ''
    return { kind: 'partial', message: `本轮仅完成 ${completed} / ${total} 张。` + kept + missing + unplanned +
      (uncertain ? '部分请求的提交状态不明，请先核对网关记录。' : '') + '没有自动补发。' }
  }
  if (uncertain || !frames.length && (run.delegatedImageClaimed || run.imageClaims?.length)) {
    return { kind: 'failed', code: 'IMAGE_SUBMISSION_UNKNOWN', message: '图片请求的提交状态不明，请先核对图像网关记录和已有图片，未自动重试。' }
  }
  if (frames.length || decision.executionStarted) {
    return { kind: 'failed', code: 'IMAGE_GENERATION_FAILED', message: frames.some(f => f.submission === 'submitted')
      ? '图片请求已提交，但未取得可交付的原图。请查看图片工具记录，未自动重试。'
      : '图片工具未能完成出图。请查看工具记录，检查参数、参考图和图像连接。' }
  }
  if (!decision.registered || !decision.offered || decision.wireIncluded === false || decision.toolChoice === 'none') {
    return { kind: 'failed', code: 'IMAGE_DELEGATION_UNAVAILABLE', message: imageUnavailableMessage(decision.reason)
      + (steered ? '运行中的补充消息不能更换连接，请在下一轮发送。' : '') }
  }
  if (canCorrect && !decision.correctionUsed && decision.callParsed === false) return { kind: 'correct' }
  return { kind: 'failed', code: 'IMAGE_NOT_GENERATED', message: decision.callParsed
    ? '图片调用未执行，未生成原图。请检查本轮工具记录。'
    : '对话模型没有发起有效的图片调用，未生成原图。可在模型菜单直接选择图像模型。' }
}
