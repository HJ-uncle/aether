import { afterEach, expect, test, vi } from 'vitest'
import { ChatRequestRejectedError, dispatchChatRequest } from '../engine/chat-send-request'
import { chatImageCandidate, chatImageRoute, uniqueMediaConnections, type ComposerMediaSlotSelection } from '../engine/image-delegate'
import { mediaTurnDraftIssue, selectedMediaTurnModels } from '../engine/media-turn-draft'
import { getMediaCapabilities, probeMediaCapabilities, subscribeMediaCapabilities } from '../engine/model-settings-request'
import { getEngineSource, publishEngineSource } from '../engine/source'
import type { EngineModel } from '../engine/models'
import type { SendOptions } from '../engine/useChat'
import { chatImagePickerHint } from '../../features/models/model-picker-state'

const primary: EngineModel = { id: 'chat', modelId: 'text', modelKind: 'chat', isEnabled: true, tenantId: 'example',
  provider: 'provider', baseUrl: '', apiKey: '', createdAt: 1, updatedAt: 1 }
const image: EngineModel = { ...primary, id: 'image-B', modelKind: 'image', modelId: 'shared-image-name', displayName: '画布 B' }
const otherImage: EngineModel = { ...image, id: 'image-A', displayName: '画布 A', createdAt: 2 }
const defaults = { source: 'account-A', imageDelegates: { 'account-B': otherImage.id } }
const catalog = { loaded: true, models: [primary, otherImage, image] }
const features = new Set(['delegatedImageGeneration'] as const)
const explicit = (connectionId: string): ComposerMediaSlotSelection => ({ kind: 'explicit', connectionId })
const route = (selection: ComposerMediaSlotSelection, models = catalog.models, tools = true) =>
  chatImageRoute(chatImageCandidate(selection, defaults, defaults.source, { models, loaded: true }, tools), features)

afterEach(() => vi.unstubAllGlobals())

test('default is scoped, stable under reordering, and names the actual fallback; explicit means an exact unique ID', () => {
  const fallback = { ...defaults, imageDelegates: { [defaults.source]: 'gone' } }
  for (const models of [catalog.models, [...catalog.models].reverse()]) {
    expect(route({ kind: 'default' }, models)).toEqual({ imageGenerationModelRef: image.id, imageDelegation: { selection: 'default', state: 'ready' } })
    expect(chatImagePickerHint(fallback, { loaded: true, models }, primary, features)).toContain('当前使用 画布 B')
  }
  expect(chatImagePickerHint({ ...defaults, selection: explicit(otherImage.id) }, catalog, primary, features)).toContain('本会话出图 · 画布 A')
  expect(route(explicit(otherImage.id)).imageGenerationModelRef).toBe(otherImage.id)
  for (const id of ['gone', image.modelId, primary.id, ' image-A', '']) {
    expect(route(explicit(id))).toEqual({ imageDelegation: { selection: 'explicit', state: 'missing' } })
  }
  const ambiguous = [...catalog.models, { ...image, modelKind: 'chat' as const }]
  expect(uniqueMediaConnections(ambiguous).map(model => model.id)).toEqual([primary.id, otherImage.id])
  expect(route(explicit(image.id), ambiguous)).toEqual({ imageDelegation: { selection: 'explicit', state: 'missing' } })
  expect(route({ kind: 'default' }, ambiguous).imageGenerationModelRef).toBe(otherImage.id)
})

test('no UI noise when unconfigured, no unconfirmed reference, and a different recovery hint for each failure', async () => {
  expect(chatImagePickerHint(defaults, { loaded: true, models: [primary] }, primary, features)).toBeUndefined()
  expect(chatImagePickerHint(defaults, catalog, image, features)).toBeUndefined()
  expect(route({ kind: 'default' }, [primary])).toEqual({ imageDelegation: { selection: 'default', state: 'missing' } })
  expect(chatImageCandidate({ kind: 'default' }, defaults, defaults.source, { loaded: false, models: [] })).toBeUndefined()
  const choice = explicit(image.id)
  const input = { ...defaults, selection: choice }
  expect(chatImagePickerHint(input, catalog, primary, undefined)).toContain('正在确认')
  const cases = [
    [{ kind: 'off' }, image, true, features, 'off', '已关闭'],
    [explicit('gone'), image, true, features, 'missing', '重新选择'],
    [choice, { ...image, isEnabled: false }, true, features, 'disabled', '停用'],
    [choice, { ...image, credentialStatus: 'unavailable' }, true, features, 'credential-unavailable', '更新密钥'],
    [choice, image, false, features, 'tool-calling-unsupported', '主模型不支持工具调用'],
    [choice, image, true, new Set<never>(), 'engine-unsupported', '更新引擎'],
    [choice, image, true, null, 'probe-failed', '重试']
  ] as const
  for (const [selection, row, tools, capabilities, state, recovery] of cases) {
    const models = { loaded: true, models: [primary, otherImage, row] }
    const result = chatImageRoute(chatImageCandidate(selection, defaults, defaults.source, models, tools), capabilities)
    expect(result).toEqual({ imageDelegation: { selection: selection.kind, state } })
    const actualPrimary = { ...primary, resolvedCapabilities: { toolCalling: tools } }
    expect(chatImagePickerHint({ ...input, selection }, models, actualPrimary, capabilities)).toContain(recovery)
    const sent = vi.fn(async (_: Record<string, unknown>) => {})
    await dispatchChatRequest(sent, '按日期排序', { sessionId: 'work-test', ...result }, false)
    expect(sent).toHaveBeenCalledTimes(1)
    expect(sent.mock.calls[0][0]).toMatchObject(result)
    expect(sent.mock.calls[0][0]).not.toHaveProperty('imageGenerationModelRef')
  }
})

test('a failed catalog refresh cannot attest stale connections or absence; a successful retry re-enables the exact choice', () => {
  for (const models of [catalog.models, []]) {
    const failed = { models, loaded: true, error: 'temporary outage' }
    for (const selection of [{ kind: 'default' } as const, explicit(image.id)]) {
      expect(chatImageRoute(chatImageCandidate(selection, defaults, defaults.source, failed), features)).toEqual({
        imageDelegation: { selection: selection.kind, state: 'probe-failed' }
      })
      expect(route(selection).imageGenerationModelRef).toBe(image.id)
    }
    expect(chatImageCandidate({ kind: 'off' }, defaults, defaults.source, failed)).toEqual({ selection: 'off', state: 'off' })
  }
})

test('invalid or contradictory delegation rejects before transport; legacy ref-only and standalone image still work', async () => {
  const ref = { imageGenerationModelRef: image.id }
  const ready = { selection: 'explicit', state: 'ready' } as const
  const sent = vi.fn(async (_: Record<string, unknown>) => {})
  for (const invalid of [
    { ...ref, imageDelegation: { selection: 'off', state: 'off' } },
    { ...ref, imageDelegation: { selection: 'default', state: 'probe-failed' } },
    { ...ref, imageDelegation: { selection: 'bogus', state: 'ready' } },
    { imageDelegation: ready }, { imageDelegation: null }, { imageGenerationModelRef: 'a b', imageDelegation: ready }
  ]) {
    await expect(dispatchChatRequest(sent, '留在草稿', { sessionId: 'work-test', ...invalid } as SendOptions, false)).rejects.toBeInstanceOf(ChatRequestRejectedError)
  }
  expect(sent).not.toHaveBeenCalled()
  await dispatchChatRequest(sent, '旧版', { sessionId: 'work-test', ...ref }, false)
  await dispatchChatRequest(sent, '直出', { sessionId: 'work-test', ...ref, imageDelegation: ready, requiredModelKind: 'image' }, false)
  expect(sent.mock.calls[0][0]).toMatchObject(ref)
  expect(sent.mock.calls[0][0]).not.toHaveProperty('imageDelegation')
  expect(sent.mock.calls[1][0]).not.toHaveProperty('imageDelegation')
  expect(sent.mock.calls[1][0]).not.toHaveProperty('imageGenerationModelRef')
})

test('the V1 parameter editor is offered only for the directly selected image connection; old drafts are actionable', () => {
  const draft = { image: { connectionId: image.id, values: { size: '1024x1024' } } }
  const selected = { image: explicit(image.id) }
  const delegated = selectedMediaTurnModels(catalog, primary.id, undefined, selected)
  expect(delegated).not.toHaveProperty('image')
  expect(mediaTurnDraftIssue(draft, delegated)).toMatch(/直接出图.*清空/)
  const direct = selectedMediaTurnModels(catalog, image.id, image.id, selected)
  expect(direct.image?.id).toBe(image.id)
  expect(mediaTurnDraftIssue(draft, direct)).toBe('')
  expect(draft.image.values.size).toBe('1024x1024')
})

const switchAccount = (accountId: string) => {
  publishEngineSource({ mode: 'embedded', phase: 'ready', instanceId: 'test', baseUrl: 'http://localhost', accountId })
  return getEngineSource()
}

test('a temporary failure is observable, concurrent calls coalesce, success and confirmed old engines are cached per account', async () => {
  const request = vi.fn().mockResolvedValueOnce({ ok: false, code: 503 })
    .mockResolvedValueOnce({ ok: true, data: { delegatedImageGeneration: true } })
    .mockResolvedValueOnce({ ok: false, code: 404 })
  vi.stubGlobal('window', { aether: { engine: { request } } })
  const update = vi.fn()
  const stop = subscribeMediaCapabilities(update)
  try {
    const a = switchAccount('retry')
    expect(await Promise.all([probeMediaCapabilities(a), probeMediaCapabilities(a)])).toEqual([null, null])
    expect(request).toHaveBeenCalledTimes(1)
    expect(getMediaCapabilities()).toBeNull()
    expect(await probeMediaCapabilities(a)).toEqual(features)
    expect(await probeMediaCapabilities(a)).toEqual(features)
    expect(request).toHaveBeenCalledTimes(2)
    const b = switchAccount('old')
    expect(getMediaCapabilities()).toBeUndefined()
    expect(await probeMediaCapabilities(b)).toEqual(new Set())
    expect(await probeMediaCapabilities(b)).toEqual(new Set())
    expect(request).toHaveBeenCalledTimes(3)
    expect(update).toHaveBeenCalledTimes(3)
    for (const [input] of request.mock.calls) expect(input).toMatchObject({ method: 'GET', path: '/model-gateways/capabilities' })
  } finally { stop() }
})

test('late errors from a previous engine cannot poison the new probe', async () => {
  const old = Promise.withResolvers<unknown>()
  const request = vi.fn().mockReturnValueOnce(old.promise).mockResolvedValueOnce({ ok: true, data: { delegatedImageGeneration: true } })
  vi.stubGlobal('window', { aether: { engine: { request } } })
  const stale = probeMediaCapabilities(switchAccount('before'))
  const current = await probeMediaCapabilities(switchAccount('after'))
  old.resolve({ ok: false, code: 503 })
  await expect(stale).rejects.toThrow()
  expect(getMediaCapabilities()).toBe(current)
  expect(current).toEqual(features)
})
