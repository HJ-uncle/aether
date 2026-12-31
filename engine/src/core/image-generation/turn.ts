import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import type { AgentContext, Message } from '../agent-context/index.js'
import { appendRunHistory } from '../agent-loop/append-run-history.js'
import { assertOwnedDispatch } from '../collaboration/execution-owner.js'
import { throwIfAborted } from '../utils/abort.js'
import { workspaceManager } from '../../workspace/index.js'
import { type WorkspaceBindingSnapshot } from '../../workspace/manager.js'
import { finalResults } from '../../storage/results/index.js'
import type { FinalResult } from '../final-result.js'
import {
  DEFAULT_IMAGE_BATCH_CONCURRENCY,
  MAX_IMAGE_BATCH_CONCURRENCY,
  directPlan,
  partitionImageExecutionWaves,
  type ConfirmedImageInput,
  type DirectImageBatch,
  type ImageFramePlan
} from './batch-plan.js'
import { rootRunStore } from '../../storage/root-runs/index.js'
import { withFileLocks } from '../../shared/file-version.js'
import { readOldSnapshot, commitWriteChangeWithReceipt } from '../../tools/file/change-recorder.js'
import { generateImage, type ImageConnection, type ImageReference, ImageGenerationError, MAX_IMAGE_REFERENCES, MAX_IMAGE_REFERENCE_BYTES } from './client.js'
import { resolveImageInputs } from './references.js'
import type { ChatAttachmentInput } from '../attachment-input.js'
import type { ImageEditBase } from '../model-kind.js'

/** Generated names belong to the engine. No prompt, provider path or redirect may select a file. */
function imageDirectory(ctx: AgentContext, binding: Readonly<WorkspaceBindingSnapshot>): string {
  const target = workspaceManager.resolveSafePathForSnapshot(ctx, binding, '生成图片')
  const root = path.resolve(binding.root)
  if (path.dirname(target) !== root || path.basename(target) !== '生成图片') throw new Error('无法在此工作区安全地保存图片。')
  try { const item = fs.lstatSync(target); if (item.isSymbolicLink() || !item.isDirectory()) throw new Error('工作区内的「生成图片」必须是普通目录，请改名或移除其占用后重试。') }
  catch (err) { if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err }
  return target
}

/** Both direct turns and tool calls use the same validated provider response, workspace binding, file ledger and rollback rules. */
export async function generateWorkspaceImage(
  ctx: AgentContext, prompt: string, connection: ImageConnection, binding: Readonly<WorkspaceBindingSnapshot>,
  references: readonly ImageReference[], enqueueCommit: <T>(commit: () => Promise<T>) => Promise<T> = commit => commit()
) {
  const check = () => { throwIfAborted(ctx.signal); assertOwnedDispatch(ctx.executionOwner) }
  const guard = workspaceManager.bindingReadGuard(ctx, binding)
  imageDirectory(ctx, guard.snapshot); check()
  const image = await generateImage({ ...connection, beforeSubmit: async () => {
    await connection.beforeSubmit?.()
    check(); guard.assertCurrent()
  } }, prompt, ctx.signal, references)
  check(); guard.assertCurrent()
  const commit = () => workspaceManager.withBindingCommit(ctx, guard.snapshot, async lease => {
    lease.assertCurrent(); check()
    const directory = imageDirectory(ctx, lease.snapshot)
    // An empty session may not have materialized its scratch root yet. It belongs to the session, not this file's rollback.
    fs.mkdirSync(lease.snapshot.root, { recursive: true })
    const name = `图片-${new Date().toISOString().slice(0, 10)}-${randomUUID()}.${image.extension}`
    const relative = path.join('生成图片', name), file = path.join(directory, name)
    return withFileLocks([file], async () => {
      const snapshot = await readOldSnapshot(file)
      if (snapshot.exists) throw new Error('生成图片的文件名发生冲突，请再试一次。')
      check(); lease.assertCurrent(); imageDirectory(ctx, lease.snapshot)
      const created = fs.mkdirSync(directory, { recursive: true }); imageDirectory(ctx, lease.snapshot)
      fs.writeFileSync(file, image.bytes, { flag: 'wx' })
      const identity = fs.lstatSync(file, { bigint: true })
      try { return { ...await commitWriteChangeWithReceipt(ctx, relative, file, snapshot), identity } }
      catch (error) {
        // Only roll back our unchanged bytes; never remove a path replaced by an external editor.
        try { const current = fs.lstatSync(file, { bigint: true }); if (current.dev === identity.dev && current.ino === identity.ino && !current.isSymbolicLink() && fs.readFileSync(file).equals(image.bytes)) fs.unlinkSync(file) } catch { /* retain the original failure */ }
        if (created && path.resolve(created) === directory) {
          try { if (!fs.lstatSync(directory).isSymbolicLink()) fs.rmdirSync(directory) } catch { /* preserve directories now in use */ }
        }
        throw error
      }
    })
  }, { signal: ctx.signal })
  const { change, receipt } = await enqueueCommit(commit)
  return { guard, change, receipt, width: image.width, height: image.height }
}

const guardMessages: Record<string, string> = {
  DUPLICATE_IMAGE_PLAN: '这一出图请求已经处理或提交过，不会重复收费。请使用已有成果，勿重试。',
  IMAGE_PLAN_CLOSED: '本批已有未完成的图片，不会自动重复购买。已成功的图片仍然可用。',
  IMAGE_PLAN_IN_FLIGHT: '本批还有正在生成的图片，未重复提交。'
}
function summarizeErrors(errors: readonly string[]): string {
  if (errors.length <= 6) return errors.join('；')
  return errors.slice(0, 5).join('；') + `；其余 ${errors.length - 5} 帧未完成。`
}
interface ImageBatchExecution {
  result?: FinalResult
  changes: Record<string, unknown>[]
  dimensions: Array<{ frameIndex: number; path: string; width: number; height: number }>
  errors: string[]
  completed: number
  completedFrames: number[]
  failedFrames: number[]
  first: number
}
export async function executeImageBatch(
  ctx: AgentContext,
  callId: string,
  plan: readonly ImageFramePlan[],
  connection: ImageConnection,
  binding: Readonly<WorkspaceBindingSnapshot>,
  attachments: readonly ChatAttachmentInput[] = [],
  checkConnection?: () => Promise<ImageConnection>,
  shareOriginal = false,
  imageEditBase?: ImageEditBase,
  concurrency = DEFAULT_IMAGE_BATCH_CONCURRENCY
): Promise<ImageBatchExecution> {
  const frameDurations: Record<number, number> = {}
  const onFrameDuration = (index: number, durationMs: number) => { frameDurations[index] = durationMs }
  const owner = ctx.executionOwner
  if (!owner || !ctx.assistantMessageId || !ctx.rootRunId) throw new ImageGenerationError('没有可交付图片的主会话。')
  const check = () => {
    throwIfAborted(ctx.signal)
    assertOwnedDispatch(owner)
  }
  check()
  const prior = (await rootRunStore.get(ctx.tenantId, ctx.rootRunId))?.imageBatch?.frames ?? []
  if (prior.some(frame => frame.state === 'running' || frame.state === 'queued')) throw new ImageGenerationError(guardMessages.IMAGE_PLAN_IN_FLIGHT)
  if (prior.some(frame => frame.state !== 'succeeded')) throw new ImageGenerationError(guardMessages.IMAGE_PLAN_CLOSED)
  const first = prior.length + 1
  const resolveInputs = (frame: ImageFramePlan, index: number, preflight = false) => {
    const chained = index > 1 && frame.useLastImage === true
    const base = chained ? undefined : imageEditBase
    const previous = !base && (frame.useLastImage === true || shareOriginal)
    return resolveImageInputs(ctx, binding, chained ? [] : attachments, previous && !preflight, base, frame.referencePaths)
  }
  // Check all distinct fixed inputs before buying frame one. Keep only the first frame's bytes:
  // subsequent frames must revalidate mutable sources and resolve the actual preceding output.
  let firstInputs: ImageReference[] = []
  const checked = new Set<string>()
  let offsetToCheck = 0
  try {
    for (const [offset, frame] of plan.entries()) {
      const deferred = offset > 0 && !!frame.useLastImage
      if (deferred && !frame.referencePaths?.length) continue
      const key = JSON.stringify([deferred, !!frame.useLastImage || shareOriginal, frame.referencePaths])
      if (checked.has(key)) continue
      checked.add(key)
      offsetToCheck = offset
      check()
      const inputs = await resolveInputs(frame, first + offset, deferred)
      if (!offset) firstInputs = inputs
      const bytes = inputs.reduce((n, input) => n + input.bytes.length, 0)
      if (bytes > MAX_IMAGE_REFERENCE_BYTES || (deferred && (inputs.length >= MAX_IMAGE_REFERENCES || bytes === MAX_IMAGE_REFERENCE_BYTES)))
        throw new ImageGenerationError('包括上一张图在内，最多使用 4 张参考图，合计不能超过 32 MiB。', 'IMAGE_REFERENCE_LIMIT')
    }
  } catch (error) {
    check()
    const reason = error instanceof ImageGenerationError ? error.message : '无法准备参考图。'
    const code = error instanceof ImageGenerationError && error.code !== 'IMAGE_GENERATION_FAILED' ? error.code : 'IMAGE_PREFLIGHT_FAILED'
    throw new ImageGenerationError(`第${first + offsetToCheck}帧：${reason} 本次调用未提交出图，修正后可在本轮继续。`, code)
  }
  let reserved = false
  let resolveReserved!: () => void
  let rejectReserved!: (error: unknown) => void
  const reservedReady = new Promise<void>((resolve, reject) => {
    resolveReserved = resolve
    rejectReserved = reject
  })
  reservedReady.catch(() => {})

  // Serialize same-session file commits and ledger mutations in completion order,
  // while keeping upstream HTTP image requests and decoding running in parallel.
  let stateChain: Promise<unknown> = Promise.resolve()
  const enqueueRunState = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = stateChain.then(fn, fn)
    stateChain = next.then(() => undefined, () => undefined)
    return next
  }

  const update = (
    index: number,
    state: 'running' | 'succeeded' | 'failed' | 'skipped',
    asset?: string,
    error?: string,
    receivedResponse = false
  ) =>
    enqueueRunState(async () => {
      const updated = await rootRunStore.setImageFrame(owner, index, state, asset, error, undefined, receivedResponse)
      await ctx.emitRootActivity?.(updated)
    })

  const confirmInputs = (index: number, inputs: readonly ImageReference[], optionsKey?: string): Promise<void> =>
    enqueueRunState(async () => {
      check()
      const confirmedInputs: ConfirmedImageInput[] = []
      for (const input of inputs) {
        if (input.sourceImage) confirmedInputs.push({ sourceImage: { ...input.sourceImage } })
        else if (input.sourceAttachment) confirmedInputs.push({ sourceAttachment: { ...input.sourceAttachment } })
      }
      try {
        const updated = index === first
          ? await rootRunStore.reserveImageFrames(owner, callId, plan, first, confirmedInputs, optionsKey)
          : await rootRunStore.setImageFrame(owner, index, 'running', undefined, undefined, confirmedInputs)
        if (!reserved) {
          reserved = true
          resolveReserved()
        }
        await ctx.emitRootActivity?.(updated)
      } catch (error) {
        if (!reserved) rejectReserved(error)
        throw new ImageGenerationError(guardMessages[error instanceof Error ? error.message : ''] ?? '本轮出图状态无法确认，没有重新提交。')
      }
    })

  const maxConcurrency = Math.max(1, Math.min(MAX_IMAGE_BATCH_CONCURRENCY, Math.floor(concurrency) || DEFAULT_IMAGE_BATCH_CONCURRENCY))
  let effectiveConcurrency = maxConcurrency
  let result: FinalResult | undefined
  let completed = 0
  const frameSucceeded = new Map<number, boolean>()
  const changeByIndex = new Map<number, Record<string, unknown>>()
  const dimensionByIndex = new Map<number, { frameIndex: number; path: string; width: number; height: number }>()
  const errorByIndex = new Map<number, string>()

  const isRateLimitFailure = (message: string): boolean => /429|限流|请求过于频繁|rate\s*limit/i.test(message)

  const runSingleFrame = async (offset: number): Promise<void> => {
    const frame = plan[offset]
    const index = first + offset
    let frameReceivedResponse = false
    check()
    if (offset > 0) {
      // Wait for frame 0 to atomically reserve the entire plan before any sibling dispatches.
      await reservedReady
      check()
    }
    if (offset > 0 && frame.useLastImage && frameSucceeded.get(index - 1) === false) {
      const reason = '前一帧未生成，已跳过，未提交出图。'
      await update(index, 'skipped', undefined, reason, false)
      errorByIndex.set(index, '第' + index + '帧：' + reason)
      frameSucceeded.set(index, false)
      return
    }
    if (offset > 0) await update(index, 'running', undefined, undefined, false)
    let width: number | undefined
    let height: number | undefined
    let savedPath: string
    try {
      const inputs = !offset || shareOriginal ? firstInputs : await resolveInputs(frame, index)
      if (!offset && !shareOriginal) firstInputs = []
      const verifiedConnection = checkConnection ? await checkConnection() : connection
      check()
      const cfg = verifiedConnection.mediaConfig
      const optionsKey = cfg && (cfg.aspectRatio || cfg.size || cfg.quality)
        ? JSON.stringify([cfg.aspectRatio ?? '', cfg.size ?? '', cfg.quality ?? ''])
        : undefined
      let lastPartialEmittedAt = 0
      const currentConnection: ImageConnection = {
        ...verifiedConnection,
        frameIndex: index,
        onFrameDuration,
        beforeSubmit: () => confirmInputs(index, inputs, optionsKey),
        onResponse: () => { frameReceivedResponse = true },
        onPartialImage: (preview) => {
          const now = Date.now()
          if (preview.phase === 'partial_image' && lastPartialEmittedAt > 0 && now - lastPartialEmittedAt < 200) return
          if (preview.phase === 'partial_image') lastPartialEmittedAt = now
          ctx.emitImagePartialPreview?.({
            runId: ctx.rootRunId,
            frameIndex: index,
            partialIndex: preview.partialIndex,
            phase: preview.phase,
            ...(preview.dataUrl ? { dataUrl: preview.dataUrl } : {})
          })
        }
      }
      const generated = await generateWorkspaceImage(ctx, frame.prompt, currentConnection, binding, inputs, enqueueRunState)
      generated.guard.assertCurrent()
      check()
      const cleanModelId = currentConnection.model.trim()
      const cleanDisplayName = currentConnection.displayName?.trim()
      const cleanHostModel = currentConnection.imageHostModel?.trim()
      const imageModel = cleanModelId
        ? {
            modelId: cleanModelId,
            ...(cleanDisplayName && cleanDisplayName !== cleanModelId ? { displayName: cleanDisplayName } : {}),
            ...(cleanHostModel ? { imageHostModel: cleanHostModel } : {})
          }
        : undefined
      changeByIndex.set(index, generated.change)
      let publishedPath: string | undefined
      await enqueueRunState(async () => {
        check()
        generated.guard.assertCurrent()
        const appended = await finalResults.appendGeneratedImage(
          ctx,
          { path: generated.receipt.path, expectedHash: generated.receipt.expectedHash },
          { index, prompt: frame.prompt, ...(frameDurations[index] !== undefined ? { durationMs: frameDurations[index] } : {}) },
          inputs,
          imageModel
        )
        const asset = appended.items.find((item) => item.imageFrame?.index === index)
        if (!asset) throw new Error('已保存的图片缺少帧凭据。')
        result = appended
        publishedPath = asset.path
        const updated = await rootRunStore.setImageFrame(owner, index, 'succeeded', asset.assetId, undefined, undefined, true)
        await ctx.emitRootActivity?.(updated)
        await ctx.emitImageResult?.(appended)
      })
      width = generated.width
      height = generated.height
      savedPath = publishedPath ?? generated.receipt.path
    } catch (error) {
      check()
      const reason = error instanceof ImageGenerationError ? error.message
        : changeByIndex.has(index) ? '原图已保存到工作区的「生成图片」目录，但未能确认成果登记。请先核对原图，未自动重试。'
        : (error as NodeJS.ErrnoException)?.code === 'WORKSPACE_LEASE_BUSY' ? '工作区正忙，未能保存返回的图片。没有自动重试。'
        : frameReceivedResponse ? '已收到出图服务响应，但无法确认原图是否保存。请检查工作区，未自动重试。'
        : '未能完成出图。没有自动重试。'
      if (isRateLimitFailure(reason)) effectiveConcurrency = 1
      if (!reserved) {
        rejectReserved(error)
        throw error
      }
      await update(index, 'failed', undefined, reason, frameReceivedResponse)
      errorByIndex.set(index, '第' + index + '帧：' + reason)
      frameSucceeded.set(index, false)
      return
    }
    if (typeof width === 'number' && typeof height === 'number') {
      dimensionByIndex.set(index, { frameIndex: index, path: savedPath, width, height })
    }
    completed++
    frameSucceeded.set(index, true)
  }

  const waves = partitionImageExecutionWaves(plan, shareOriginal)
  for (const wave of waves) {
    if (!wave.parallel || effectiveConcurrency <= 1) {
      for (const offset of wave.offsets) {
        await runSingleFrame(offset)
      }
      continue
    }
    let cursor = 0
    const waveError: { value?: unknown } = {}
    const workerCount = Math.min(effectiveConcurrency, wave.offsets.length)
    const runWorker = async (workerId: number): Promise<void> => {
      while (true) {
        if (waveError.value !== undefined) return
        // If rate-limited mid-wave, extra workers yield immediately so remaining frames finish serially.
        if (workerId >= effectiveConcurrency) return
        if (cursor >= wave.offsets.length) return
        const offset = wave.offsets[cursor++]
        try {
          await runSingleFrame(offset)
        } catch (err) {
          if (waveError.value === undefined) waveError.value = err
          return
        }
      }
    }
    await Promise.all(Array.from({ length: workerCount }, (_, workerId) => runWorker(workerId)))
    if (waveError.value !== undefined) throw waveError.value
  }

  const orderedIndices = plan.map((_, offset) => first + offset)
  const changes: Record<string, unknown>[] = []
  const dimensions: Array<{ frameIndex: number; path: string; width: number; height: number }> = []
  const errors: string[] = []
  const completedFrames: number[] = []
  const failedFrames: number[] = []
  for (const index of orderedIndices) {
    const ch = changeByIndex.get(index)
    if (ch) changes.push(ch)
    const dim = dimensionByIndex.get(index)
    if (dim) dimensions.push(dim)
    const err = errorByIndex.get(index)
    if (err) errors.push(err)
    if (frameSucceeded.get(index) === true) completedFrames.push(index)
    else failedFrames.push(index)
  }
  return { result, changes, dimensions, errors, completed, completedFrames, failedFrames, first }
}

export async function* runImageTurn(
  ctx: AgentContext,
  prompt: string,
  connection: ImageConnection,
  displayContent: Message['content'],
  metadata: Record<string, unknown> | undefined,
  binding: Readonly<WorkspaceBindingSnapshot>,
  attachments?: readonly ChatAttachmentInput[],
  batch?: DirectImageBatch,
  imageEditBase?: ImageEditBase
): AsyncGenerator<string> {
  if (!ctx.executionOwner || !ctx.rootRunId || !ctx.turnId || !ctx.userMessageId || !ctx.assistantMessageId)
    throw new ImageGenerationError('没有可交付图片的会话，请开启新的 Work 对话。')
  const check = () => {
    throwIfAborted(ctx.signal)
    assertOwnedDispatch(ctx.executionOwner)
  }
  check()
  const base = { rootRunId: ctx.rootRunId, turnId: ctx.turnId },
    conversationId = ctx.turnId
  const user: Message & { conversationId: string } = {
    id: ctx.userMessageId,
    role: 'user',
    content: displayContent,
    conversationId,
    createdAt: Date.now(),
    metadata: { ...metadata, ...base }
  }
  const savedUserId = (await appendRunHistory(user, ctx)) ?? ctx.userMessageId
  yield `\x00__user_msg_id__${savedUserId}`
  const frames = directPlan(prompt, batch)
  const shareOriginal =
    frames.length > 1 && frames[0].useLastImage === true && frames.slice(1).every((f) => !f.useLastImage)
  const output = await executeImageBatch(
    ctx,
    'direct:' + ctx.userMessageId,
    frames,
    connection,
    binding,
    attachments,
    undefined,
    shareOriginal,
    imageEditBase
  )
  for (const change of output.changes) yield '\x00__file_change__' + JSON.stringify(change)
  if (!output.result) throw new ImageGenerationError(summarizeErrors(output.errors) || '没有生成图片。')
  const text = output.errors.length
    ? '本批已生成 ' + output.completed + ' / ' + frames.length + ' 张，已完成的原图已保存到工作区。' + summarizeErrors(output.errors)
    : frames.length === 1
      ? '图片已生成，原图已保存到工作区。'
      : '本批 ' + frames.length + ' 张图片已生成，原图已保存到工作区。'
  const messageId = ctx.assistantMessageId,
    final = await finalResults.prepare(ctx, text, messageId)
  if (!final) throw new Error('无法将图片交付到当前会话。')
  const answer: Message & { conversationId: string } = {
    id: messageId,
    role: 'assistant',
    content: text,
    modelId: connection.model,
    conversationId,
    createdAt: Date.now(),
    metadata: { ...base, finalResult: final }
  }
  await appendRunHistory(answer, ctx)
  yield '\x00__assistant_msg_id__' + messageId
  check()
  await ctx.runObserver?.onOutcome?.({
    status: 'succeeded',
    output: text,
    finalOutput: text,
    stopReason: output.errors.length ? 'image_batch_partial' : 'completed'
  })
  const settled = await rootRunStore.get(ctx.tenantId, final.runId)
  if (settled?.status === 'succeeded' && settled.turnId === final.turnId && settled.sessionId === final.sessionId) {
    yield text
    yield '\x00__final_result__' + JSON.stringify(final)
  }
}
