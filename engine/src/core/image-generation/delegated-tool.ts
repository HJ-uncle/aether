import type { AgentContext, Tool, ToolResult } from '../agent-context/types.js'
import type { ChatAttachmentInput } from '../attachment-input.js'
import type { WorkspaceBindingSnapshot } from '../../workspace/manager.js'
import { modelKindOf, type ImageEditBase } from '../model-kind.js'
import { imageParameterPresets, type ImageMediaConfig } from '../media-models.js'
import { ModelCredentialError } from '../../utils/encryption.js'
import { ModelGatewayStore, resolveModelGatewayCredential } from '../../storage/models/model-gateways.js'
import { ModelsStore } from '../../storage/sqlite/models.js'
import { executeImageBatch } from './turn.js'
import { delegatedPlan, parseRequestedImageModel } from './batch-plan.js'
import { imageDeliveryReceipt } from './interrupted-answer.js'
import { ImageGenerationError, MAX_IMAGE_REFERENCES, type ImageConnection } from './client.js'
import { isSupportedImageAttachment } from './references.js'
import { assertOwnedDispatch } from '../collaboration/execution-owner.js'
import { throwIfAborted } from '../utils/abort.js'

const trusted = new WeakSet<Tool>()
export const isDelegatedImageTool = (tool: Tool): boolean => trusted.has(tool)

/** A reference is a tenant-owned connection ID, never a model slug, default model, or credentials from the main request. */
export async function resolveDelegatedImageConnection(
  tenantId: string,
  ref: string
): Promise<{ state: 'ready'; connection: ImageConnection } | { state: 'missing' | 'disabled' | 'credential-unavailable' | 'probe-failed' }> {
  try {
    const gateways = new ModelGatewayStore()
    const gateway = await gateways.getModelById(ref, tenantId)
    const manual = gateway ? null : await new ModelsStore().getModelById(ref, tenantId)
    const model = gateway ?? manual
    if (!model || model.id !== ref || modelKindOf(model) !== 'image') return { state: 'missing' }
    if (!model.isEnabled) return { state: 'disabled' }
    const credential = gateway
      ? await resolveModelGatewayCredential(gateways.store, gateway)
      : { apiKey: model.apiKey, extraHeaders: manual?.extraHeaders }
    if (!credential.apiKey && !Object.keys(credential.extraHeaders ?? {}).length) return { state: 'credential-unavailable' }
    const connection: ImageConnection = {
      model: model.modelId,
      ...(model.displayName?.trim() ? { displayName: model.displayName.trim() } : {}),
      baseUrl: model.baseUrl,
      imageHostModel: model.imageHostModel,
      apiFormat: model.apiFormat,
      mediaConfig: (model.mediaConfig ?? undefined) as ImageMediaConfig | undefined,
      ...credential
    }
    return { state: 'ready', connection }
  } catch (err) {
    // An optional delegate is not a prerequisite for ordinary text chat. Do not expose storage errors.
    return { state: err instanceof ModelCredentialError ? 'credential-unavailable' : 'probe-failed' }
  }
}

type ImageCatalogCandidate = {
  id: string
  provider: string
  gatewayKey?: string
  modelId: string
  modelKind?: unknown
  displayName?: string
  isEnabled: boolean
}

function formatImageCandidate(model: ImageCatalogCandidate, includeProvider = false): string {
  const name = model.displayName?.trim()
  const base = name && name.toLowerCase() !== model.modelId.trim().toLowerCase()
    ? `${model.modelId}（${name}）`
    : model.modelId
  if (!includeProvider) return base
  const scope = model.gatewayKey?.trim() || model.provider.replace(/^gateway:/, '').trim()
  return scope ? `${scope}/${base}` : base
}

function formatAvailableImageModels(models: readonly ImageCatalogCandidate[]): string {
  if (!models.length) return ''
  const counts = new Map<string, number>()
  for (const model of models) {
    const key = model.modelId.trim().toLowerCase()
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  const shown = models.slice(0, 12).map((model) =>
    formatImageCandidate(model, (counts.get(model.modelId.trim().toLowerCase()) ?? 0) > 1)
  )
  const suffix = models.length > 12 ? ` 等共 ${models.length} 个` : ''
  return `当前可用的图像模型：${shown.join('、')}${suffix}。`
}

function matchesScopedModel(model: ImageCatalogCandidate, q: string): boolean {
  const id = model.modelId.trim().toLowerCase()
  const provider = model.provider.trim().toLowerCase()
  if (`${provider}/${id}` === q) return true
  const stripped = provider.replace(/^gateway:/, '')
  if (stripped && `${stripped}/${id}` === q) return true
  const gw = model.gatewayKey?.trim().toLowerCase()
  return Boolean(gw && `${gw}/${id}` === q)
}

/** Resolve a user-named image model within the same tenant without exposing credentials or dynamic schema enums. */
async function resolveRequestedDelegatedImageConnection(
  tenantId: string,
  defaultRef: string,
  defaultConnection: ImageConnection,
  requestedModel: string
): Promise<{ state: 'ready'; ref: string; connection: ImageConnection } | { state: 'error'; message: string }> {
  const query = requestedModel.trim()
  const q = query.toLowerCase()
  if (query === defaultRef) return { state: 'ready', ref: defaultRef, connection: defaultConnection }
  const gateways = new ModelGatewayStore()
  const manualStore = new ModelsStore()
  const [gatewayModels, manualModels] = await Promise.all([
    gateways.getModels(tenantId).catch(() => []),
    manualStore.getModelCatalog(tenantId).catch(() => [])
  ])
  const byId = new Map<string, ImageCatalogCandidate>()
  for (const model of gatewayModels) byId.set(model.id, model)
  for (const model of manualModels) if (!byId.has(model.id)) byId.set(model.id, model)
  const allModels = [...byId.values()]
  const imageModels = allModels.filter((model) => modelKindOf(model) === 'image')
  const enabledImages = imageModels.filter((model) => model.isEnabled)

  const tiers: Array<(model: ImageCatalogCandidate) => boolean> = [
    (m) => m.id === query,
    (m) => matchesScopedModel(m, q),
    (m) => m.modelId.trim().toLowerCase() === q,
    (m) => Boolean(m.displayName?.trim() && m.displayName.trim().toLowerCase() === q)
  ]
  for (const match of tiers) {
    const hits = imageModels.filter(match)
    if (!hits.length) continue
    const enabledHits = hits.filter((m) => m.isEnabled)
    if (enabledHits.length === 1) {
      const chosen = enabledHits[0]
      if (chosen.id === defaultRef) return { state: 'ready', ref: defaultRef, connection: defaultConnection }
      const resolved = await resolveDelegatedImageConnection(tenantId, chosen.id)
      if (resolved.state === 'ready') return { state: 'ready', ref: chosen.id, connection: resolved.connection }
      return {
        state: 'error',
        message: `图像模型「${chosen.modelId}」凭据不可用或暂时无法使用，未发送出图请求。${formatAvailableImageModels(enabledImages.filter((m) => m.id !== chosen.id))}`
      }
    }
    if (enabledHits.length > 1) {
      return {
        state: 'error',
        message: `找到多个同名的已启用图像模型「${query}」：${enabledHits.map((m) => formatImageCandidate(m, true)).join('、')}。请使用「提供方/模型ID」指明目标连接后再试，未发送出图请求。`
      }
    }
    return {
      state: 'error',
      message: `图像模型「${query}」已停用，未发送出图请求。${formatAvailableImageModels(enabledImages)}`
    }
  }
  if (
    defaultConnection.model.trim().toLowerCase() === q ||
    defaultConnection.displayName?.trim().toLowerCase() === q
  ) {
    return { state: 'ready', ref: defaultRef, connection: defaultConnection }
  }
  const nonImageHit = allModels.some(
    (m) =>
      modelKindOf(m) !== 'image' &&
      (m.id === query ||
        matchesScopedModel(m, q) ||
        m.modelId.trim().toLowerCase() === q ||
        m.displayName?.trim().toLowerCase() === q)
  )
  if (nonImageHit) {
    return {
      state: 'error',
      message: `「${query}」不是图像生成模型，未发送出图请求。${formatAvailableImageModels(enabledImages)}`
    }
  }
  return {
    state: 'error',
    message: `未找到已启用的图像模型「${query}」，未发送出图请求。${formatAvailableImageModels(enabledImages)}`
  }
}

const fail = (output: string, code: ImageGenerationError['code'] = 'IMAGE_GENERATION_FAILED'): ToolResult => ({ success: false, output, metadata: { code } })
const MAX_INLINE_PATHS = 16
const MAX_INLINE_ERRORS = 8
function summarizeFrameIndices(indices: readonly number[]): number[] {
  return indices.length <= MAX_INLINE_PATHS ? [...indices] : [...indices.slice(0, 6), ...indices.slice(-4)]
}
function summarizeBatchPaths(paths: readonly string[]) {
  if (paths.length <= MAX_INLINE_PATHS) {
    return {
      ...(paths.length === 1 ? { path: paths[0] } : {}),
      paths
    }
  }
  const head = paths.slice(0, 6)
  const tail = paths.slice(-4)
  return {
    savedCount: paths.length,
    paths: [...head, ...tail],
    omittedPaths: paths.length - head.length - tail.length
  }
}
function summarizeBatchErrors(errors: readonly string[]) {
  if (!errors.length) return {}
  if (errors.length <= MAX_INLINE_ERRORS) return { errors }
  return {
    errorCount: errors.length,
    errors: [...errors.slice(0, MAX_INLINE_ERRORS), `其余 ${errors.length - MAX_INLINE_ERRORS} 帧未完成。`]
  }
}
export function createDelegatedImageTool(
  tenantId: string,
  ref: string,
  connection: ImageConnection,
  binding: Readonly<WorkspaceBindingSnapshot>,
  attachments: readonly ChatAttachmentInput[] = [],
  imageEditBase?: ImageEditBase,
  onExecutionStart?: () => void
): Tool {
  const presets = imageParameterPresets(connection.model)
  const tool: Tool = {
    name: 'generate_image',
    displayName: '生成或编辑图片',
    executionMode: 'serial',
    description:
      '用户要求生成、修改或合成图片时调用。用户未指定张数或分镜范围时，默认只生成 1 张（用 prompt）。用户明确指定张数，或要求按剧情/分镜表生成全部或连续多帧时，将要生成的画面按顺序放入 frames 连续执行，没有 3 张上限；不要在未完成时停下要求用户再次点击或拆成多条消息（超长分镜如上百帧可一次放入 frames，也可在当前轮按顺序分批连续调用 generate_image 直到全部完成）。连贯动作从第二帧开始设 useLastImage:true，逐帧以上一张实际成品为底图；独立图省略。首帧只有用户要延续会话上一张图时才设 useLastImage:true；已附底图无需设置。省略 referencePaths 时默认附带本轮上传的图片附件；若跨轮次或连续多帧需要持续固定绑定工作区内的角色三视图/设定图/历史生成原图，请在 referencePaths 中传入对应工作区路径；分支继承的生成图可直接传历史出图回执中的完整原路径，无需读取或复制文件（单帧最多 4 张，可与 useLastImage:true 联用；若用户本轮已固定底图则底图自动保留在首位）。只讨论或写提示词不调用。原图会自动登记为卡片成果，无需再加载或调用 deliver_files，也不要重复购买。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        prompt: {
          type: 'string',
          minLength: 1,
          maxLength: 32000,
          description: '单张图片的完整画面描述。与 frames 二选一。'
        },
        useLastImage: { type: 'boolean', description: '单张模式：以上一张实际生成的原图作为底图。' },
        referencePaths: {
          type: 'array',
          maxItems: MAX_IMAGE_REFERENCES,
          description: '单张模式可选：按顺序绑定工作区原图路径或分支继承的完整出图回执路径（如三视图或历史生成图，最多 4 张 PNG/JPEG/WebP）。省略时默认使用本轮图片附件。',
          items: { type: 'string', minLength: 1, maxLength: 4096 }
        },
        frames: {
          type: 'array',
          minItems: 1,
          description: '按交付张数列出每幅的完整描述，例如两张独立图片用 [{"prompt":"画面一"},{"prompt":"画面二"}]，不拼图。人物、参考图数量不等于张数。',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['prompt'],
            properties: {
              prompt: { type: 'string', minLength: 1, maxLength: 32000 },
              useLastImage: { type: 'boolean', description: '引用紧邻上一张生成结果，连贯动作后续帧为 true。' },
              referencePaths: {
                type: 'array',
                maxItems: MAX_IMAGE_REFERENCES,
                description: '本帧可选：按顺序绑定工作区原图路径或分支继承的完整出图回执路径（如角色三视图，最多 4 张，可与 useLastImage:true 联用）。',
                items: { type: 'string', minLength: 1, maxLength: 4096 }
              }
            }
          }
        },
        ...(presets.imageAspectRatios ? { aspectRatio: {
          type: 'string',
          ...(presets.imageSizes ? { enum: ['auto', ...presets.imageAspectRatios] } : {}),
          description: presets.imageSizes
            ? '画面比例（如 4:3、1:1）。当前模型仅支持固定尺寸，省略时默认按 4:3 适配最接近的横屏尺寸。'
            : '本次全部画面的比例（例如 4:3、16:9、9:16、1:1、3:4、3:2、2:3、21:9 或 auto）。文生图省略时默认 4:3；请直接通过参数生成目标比例，不要用本地脚本裁切冒充原生比例。'
        } } : {}),
        ...(presets.imageSizes ? { size: {
          type: 'string', enum: presets.imageSizes,
          description: '本次全部画面的像素宽×高（固定枚举）。省略时默认按 4:3 适配该模型最接近的横屏尺寸；不支持更高分辨率或精确比例时勿承诺，也不要用本地插值放大冒充原生清晰度。'
        } } : { size: {
          type: 'string',
          description: '本次全部画面的像素宽×高（例如 4:3 1K 用 1024x768、2K 用 2048x1536、3K 用 3072x2304、4K 用 4096x3072；16:9 2K 用 2048x1152；或 auto）。省略时默认 4:3 并沿用连接默认；实际支持上限以网关为准，若网关拒收请如实告知并回退到支持的尺寸，不要用本地脚本插值放大冒充原生高分辨率。'
        } }),
        ...(presets.imageQualities ? { quality: {
          type: 'string', enum: presets.imageQualities,
          description: '本次全部画面的画质。按用户需要选择；未要求时沿用默认，不擅自提高成本。'
        } } : {}),
        model: {
          type: 'string',
          minLength: 1,
          maxLength: 256,
          description: '可选：仅当用户明确点名使用某个已配置的图像模型（模型 ID、显示名称或 提供方/模型ID）时传入；未指定时省略，沿用当前默认图像连接。'
        },
        onlyRequestedDeliverable: {
          type: 'boolean',
          description: '本轮只需要这些图时设 true；还有正文或其他任务时省略。'
        }
      }
    },
    async execute(input: unknown, ctx: AgentContext) {
      onExecutionStart?.()
      let requestedModel: string | undefined
      try {
        requestedModel = parseRequestedImageModel(input)
      } catch (error) {
        return fail(error instanceof Error ? error.message : '请提供有效的图像模型名称。')
      }
      let parsed: ReturnType<typeof delegatedPlan> | undefined
      if (!requestedModel) {
        try {
          parsed = delegatedPlan(input, presets)
        } catch (error) {
          return fail(error instanceof Error ? error.message : '请提供画面描述。')
        }
      }
      if (
        ctx.tenantId !== tenantId ||
        !ctx.executionOwner ||
        ctx.parentSessionId ||
        !ctx.rootRunId ||
        !ctx.assistantMessageId
      )
        return fail('没有可交付图片的主会话。')
      try {
        throwIfAborted(ctx.signal)
        assertOwnedDispatch(ctx.executionOwner)
        if (!ctx.currentToolCallId) return fail('缺少可核对的本轮出图请求编号，未发送出图请求。')
        let targetRef = ref
        let targetConnection = connection
        if (requestedModel) {
          const picked = await resolveRequestedDelegatedImageConnection(tenantId, ref, connection, requestedModel)
          if (picked.state !== 'ready') return fail(picked.message, 'IMAGE_PREFLIGHT_FAILED')
          targetRef = picked.ref
          targetConnection = picked.connection
          try {
            parsed = delegatedPlan(input, imageParameterPresets(targetConnection.model))
          } catch (error) {
            return fail(error instanceof Error ? error.message : '请提供画面描述。')
          }
        }
        const plan = parsed!
        const verify = async () => {
          const resolution = await resolveDelegatedImageConnection(tenantId, targetRef)
          const latest = resolution.state === 'ready' ? resolution.connection : undefined
          if (
            !latest ||
            latest.model !== targetConnection.model ||
            latest.baseUrl !== targetConnection.baseUrl ||
            latest.imageHostModel !== targetConnection.imageHostModel ||
            latest.apiFormat !== targetConnection.apiFormat
          )
            throw new ImageGenerationError('当前出图连接已停用或发生变更，未发送出图请求。')
          if (!plan.aspectRatio && !plan.size && !plan.quality) return latest
          // Apply only to this plan, after rechecking identity. Never mutate the saved defaults.
          const mediaConfig = { ...latest.mediaConfig }
          if (plan.size) {
            mediaConfig.size = plan.size
            if (plan.aspectRatio) mediaConfig.aspectRatio = plan.aspectRatio
            else delete mediaConfig.aspectRatio
          } else if (plan.aspectRatio) {
            mediaConfig.aspectRatio = plan.aspectRatio
            delete mediaConfig.size
          }
          if (plan.quality) mediaConfig.quality = plan.quality
          return { ...latest, mediaConfig }
        }
        const out = await executeImageBatch(
          ctx,
          ctx.currentToolCallId,
          plan.frames,
          targetConnection,
          binding,
          attachments.filter((file) => isSupportedImageAttachment(file) || /^image\//i.test(file.type ?? '')),
          verify,
          false,
          imageEditBase
        )
        const paths =
          out.result?.items
            .filter((item) => item.imageFrame && item.imageFrame.index >= out.first)
            .map((item) => item.path) ?? []
        if (!out.completed) return fail(out.errors.slice(0, MAX_INLINE_ERRORS).join('；') || '未生成图片。')
        const partialDetail = out.errors.length && out.completedFrames.length <= 6 && out.failedFrames.length <= 6
          ? `（已完成第 ${out.completedFrames.join('、')} 帧；未完成第 ${out.failedFrames.join('、')} 帧）`
          : ''
        const message = out.errors.length
          ? `部分图片已生成${partialDetail}；请严格按 completedFrames / failedFrames 如实说明已完成和未完成的帧号，无需读取原图核对哪张成功，不要自动重试。`
          : '已保存本次请求的原图并自动登记为本轮卡片成果（无需再加载或调用 deliver_files）。若用户要求的画面已全部完成则直接答复；若还有明确要求的后续分镜或画面，请在当前轮继续调用 generate_image 按顺序完成。'
        return {
          success: !out.errors.length,
          output: JSON.stringify({
            model: targetConnection.model,
            completed: out.completed,
            requested: plan.frames.length,
            ...(out.completedFrames.length ? { completedFrames: summarizeFrameIndices(out.completedFrames) } : {}),
            ...(out.failedFrames.length ? { failedFrames: summarizeFrameIndices(out.failedFrames) } : {}),
            ...(paths.length > MAX_INLINE_PATHS ? { firstFrame: out.first, lastFrame: out.first + plan.frames.length - 1 } : {}),
            message,
            ...summarizeBatchPaths(paths),
            ...(out.dimensions.length && out.dimensions.length <= MAX_INLINE_PATHS ? { dimensions: out.dimensions } : {}),
            ...summarizeBatchErrors(out.errors)
          }),
          ...(out.changes.length === 1 ? { change: out.changes[0] } : { changes: out.changes }),
          metadata: imageDeliveryReceipt(plan.only && !out.errors.length)
        }
      } catch (err) {
        throwIfAborted(ctx.signal)
        return err instanceof ImageGenerationError
          ? fail(err.message, err.code)
          : fail('未能完成出图或保存到当前工作区。没有自动重试，请检查图像模型及工作区。')
      }
    }
  }
  trusted.add(tool)
  return tool
}
