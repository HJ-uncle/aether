import { describe, expect, test } from 'vitest'
import {
  buildChatCapabilityPatch,
  buildGatewayModelUpdate,
  canDiscoverCatalog,
  catalogFormDefaults,
  initialModelForm,
  parseChatExtraParams,
  newModelOverrides
} from '../engine/model-form'
import { imageQualityPresetValues, mediaQualityPresets } from '../../features/models/MediaPresetInput'
import { applyLanguagePreference, ensureNamespaceLoaded } from '../i18n'
import type { EngineModel } from '../engine/models'

function stubModel(overrides: Partial<EngineModel> = {}): EngineModel {
  return {
    id: 'm-1',
    tenantId: 'default',
    provider: 'custom',
    modelId: 'gemini-helium',
    apiKey: '...1234',
    baseUrl: 'https://example.invalid/v1',
    isEnabled: true,
    createdAt: 1,
    updatedAt: 1,
    ...overrides
  }
}

describe('model form capability switches stay aligned with saved overrides', () => {
  test('new chat model defaults all three switches on and persists them explicitly', () => {
    const form = initialModelForm()
    expect([form.vision, form.thinking, form.toolCalling]).toEqual([true, true, true])
    expect(newModelOverrides(form)).toEqual({
      vision: true,
      thinking: true,
      toolCalling: true,
      contextWindow: 256_000
    })
    expect(newModelOverrides({ ...form, thinking: false })).toEqual({
      vision: true,
      thinking: false,
      toolCalling: true,
      contextWindow: 256_000
    })
  })

  test('unknown existing model (like gemini-helium) displays on and saves true without toggling', () => {
    const model = stubModel({
      resolvedCapabilities: {},
      capabilityOverrides: null
    })
    const form = initialModelForm(model)
    expect([form.vision, form.thinking, form.toolCalling]).toEqual([true, true, true])
    expect(buildChatCapabilityPatch(model, form)).toEqual({
      vision: true,
      thinking: true,
      toolCalling: true
    })
    expect(buildChatCapabilityPatch(model, { ...form, vision: false })).toEqual({
      vision: false,
      thinking: true,
      toolCalling: true
    })
  })

  test('existing model with engine-reported true capabilities omits unchanged switches', () => {
    const model = stubModel({
      modelId: 'gpt-5.2',
      resolvedCapabilities: { vision: true, thinking: true, toolCalling: true },
      capabilityOverrides: { contextWindow: 128_000 }
    })
    const form = initialModelForm(model)
    expect([form.vision, form.thinking, form.toolCalling]).toEqual([true, true, true])
    expect(buildChatCapabilityPatch(model, form)).toEqual({})
    expect(buildChatCapabilityPatch(model, { ...form, toolCalling: false })).toEqual({
      toolCalling: false
    })
  })

  test('existing model with engine-reported false vision displays off and never silently enables it', () => {
    const model = stubModel({
      modelId: 'deepseek-chat',
      resolvedCapabilities: { vision: false, toolCalling: true },
      capabilityOverrides: null
    })
    const form = initialModelForm(model)
    expect([form.vision, form.thinking, form.toolCalling]).toEqual([false, true, true])
    expect(buildChatCapabilityPatch(model, form)).toEqual({ thinking: true })
    expect(buildChatCapabilityPatch(model, { ...form, vision: true })).toEqual({
      vision: true,
      thinking: true
    })
  })

  test('explicit false override wins over engine-reported true capability', () => {
    const model = stubModel({
      modelId: 'gpt-4o',
      resolvedCapabilities: { vision: false, thinking: true, toolCalling: true },
      capabilityOverrides: { vision: false }
    })
    const form = initialModelForm(model)
    expect([form.vision, form.thinking, form.toolCalling]).toEqual([false, true, true])
    expect(buildChatCapabilityPatch(model, form)).toEqual({})
    expect(buildChatCapabilityPatch(model, { ...form, vision: true })).toEqual({ vision: true })
  })

  test('copying an existing model preserves its displayed effective states on create', () => {
    const source = stubModel({
      modelId: 'deepseek-chat',
      resolvedCapabilities: { vision: false, toolCalling: true },
      capabilityOverrides: null
    })
    const copyForm = initialModelForm(source)
    expect([copyForm.vision, copyForm.thinking, copyForm.toolCalling]).toEqual([false, true, true])
    expect(newModelOverrides(copyForm)).toMatchObject({
      vision: false,
      thinking: true,
      toolCalling: true
    })
  })
})

describe('chat extra parameters cannot bypass the tool switch', () => {
  test.each(['tool_choice', 'TOOLCHOICE', 'tools[0].function', 'functions', 'function_call', 'toolConfig', 'parallel_tool_calls'])('rejects %s on edit or import', key => {
    expect(() => parseChatExtraParams(JSON.stringify({ [key]: 'none' }))).toThrow()
  })

  test.each([true, undefined])('moves saved none to a durable disabled switch despite prior toggle %s', toolCalling => {
    const model = stubModel({
      resolvedCapabilities: { vision: true, thinking: true, toolCalling: false },
      capabilityOverrides: { toolCalling, extraParams: { tool_choice: 'none', top_p: 0.9 } }
    })
    const form = initialModelForm(model)
    expect(form.toolCalling).toBe(false)
    expect(parseChatExtraParams(form.chatExtraParams)).toEqual({ top_p: 0.9 })
    expect(buildChatCapabilityPatch(model, form)).toEqual({ toolCalling: false, extraParams: { top_p: 0.9 } })
    expect(newModelOverrides(catalogFormDefaults(form, model, new Set()))).toMatchObject({ toolCalling: false, extraParams: { top_p: 0.9 } })
    expect(model.capabilityOverrides?.extraParams).toHaveProperty('tool_choice', 'none')
  })

  test.each([{ tool_choice: { type: 'auto', disable_parallel_tool_use: true } },
    { TOOLCHOICE: { type: 'AUTO', allowed_tools: [] } }])('leaves constrained auto visible for explicit repair: %j', extraParams => {
    const model = stubModel({ capabilityOverrides: { extraParams } })
    const form = initialModelForm(model)
    expect(JSON.parse(form.chatExtraParams)).toEqual(extraParams)
    expect(() => buildChatCapabilityPatch(model, form)).toThrow()
  })

  test('migrates mixed-case none even if an auto alias is present', () => {
    const model = stubModel({ capabilityOverrides: { toolCalling: true, extraParams: { ToolChoice: { type: ' NoNe ' }, FUNCTION_CALL: 'auto' } } })
    const form = initialModelForm(model)
    expect(form.toolCalling).toBe(false)
    expect(buildChatCapabilityPatch(model, form)).toMatchObject({ toolCalling: false, extraParams: null })
  })

  test.each(['auto', { type: 'AUTO' }])('removes an obsolete auto without changing an explicit false: %j', value => {
    const model = stubModel({ capabilityOverrides: { toolCalling: false, extraParams: { tool_choice: value } } })
    const form = initialModelForm(model)
    expect(form.toolCalling).toBe(false)
    expect(buildChatCapabilityPatch(model, form)).toMatchObject({ extraParams: null })
  })
})

describe('DeepSeek catalog form', () => {
  test('does not opt in other families on a shared endpoint, native transports or older saved connections', () => {
    const draft = { ...initialModelForm(), provider: 'custom', modelId: 'team/deepseek-chat' }
    expect(canDiscoverCatalog(draft)).toBe(true)
    expect(canDiscoverCatalog({ ...draft, modelId: 'qwen-max', provider: 'deepseek' })).toBe(false)
    expect(canDiscoverCatalog({ ...draft, modelId: 'gpt-5', baseUrl: 'https://deepseek.example.invalid/v1' })).toBe(false)
    expect(canDiscoverCatalog({ ...draft, provider: 'ollama' })).toBe(false)
    expect(canDiscoverCatalog({ ...draft, apiFormat: 'google' })).toBe(false)
    expect(canDiscoverCatalog({ ...draft, modelKind: 'image' })).toBe(false)
    expect(canDiscoverCatalog(draft, stubModel({ modelId: draft.modelId }))).toBe(false)
  })

  test('copies explicit choices but never turns the source catalog into manual settings', () => {
    const source = stubModel({ modelId: 'deepseek-flash', supportsCatalogDiscovery: true,
      capabilityOverrides: { toolCalling: false }, resolvedCapabilities: { vision: true, thinking: false, contextWindow: 64000 } })
    const form = catalogFormDefaults(initialModelForm(source), source, new Set())
    expect(newModelOverrides(form)).toEqual({ toolCalling: false })
    expect(buildChatCapabilityPatch(source, form)).toEqual({})
    expect(buildChatCapabilityPatch(source, { ...form, vision: true, toolCalling: null })).toEqual({ vision: true, toolCalling: null })
    const manual = catalogFormDefaults({ ...initialModelForm(), vision: false, contextWindow: '96' }, undefined, new Set(['vision', 'contextWindow']))
    expect(newModelOverrides(manual)).toEqual({ vision: false, contextWindow: 96000 })
  })
})

describe('buildGatewayModelUpdate exposes model-level parameters without touching gateway credentials', () => {
  test('builds image gateway patch with displayName, imageHostModel reset, and mediaConfig', () => {
    const model = stubModel({
      provider: 'gateway:codex-custom',
      modelId: 'gpt-image-2.6-flare',
      displayName: 'gpt-image-2.6-flare',
      modelKind: 'image',
      imageHostModel: 'gpt-6.3-astra',
      mediaConfig: { aspectRatio: '1:1', size: '1024x1024' }
    })
    const form = initialModelForm(model)
    expect(buildGatewayModelUpdate(model, form)).toEqual({})
    expect(buildGatewayModelUpdate(model, {
      ...form,
      displayName: 'Flare 图像',
      imageHostModel: null,
      imageAspectRatio: '16:9',
      imageSize: '1280x720',
      imageQuality: 'high',
      imageSeed: '42'
    })).toEqual({
      displayName: 'Flare 图像',
      imageHostModel: null,
      mediaConfig: { aspectRatio: '16:9', size: '1280x720', quality: 'high', seed: 42 }
    })
  })

  test('builds video and audio gateway patches cleanly', () => {
    const video = stubModel({
      provider: 'gateway:media',
      modelId: 'veo-video',
      displayName: 'veo-video',
      modelKind: 'video',
      mediaConfig: { protocol: 'fal-queue', operation: 'text-to-video', duration: '4s' }
    })
    const videoForm = initialModelForm(video)
    expect(buildGatewayModelUpdate(video, { ...videoForm, videoDuration: '8s', videoResolution: '1080p' })).toEqual({
      mediaConfig: { protocol: 'fal-queue', operation: 'text-to-video', duration: '8s', resolution: '1080p' }
    })

    const audio = stubModel({
      provider: 'gateway:media',
      modelId: 'tts-voice',
      displayName: 'tts-voice',
      modelKind: 'audio',
      mediaConfig: { protocol: 'elevenlabs-tts', operation: 'text-to-speech', voiceId: 'voice-a' }
    })
    const audioForm = initialModelForm(audio)
    expect(buildGatewayModelUpdate(audio, { ...audioForm, audioVoiceId: 'voice-b', audioSpeed: '1.2' })).toEqual({
      mediaConfig: { protocol: 'elevenlabs-tts', operation: 'text-to-speech', voiceId: 'voice-b', speed: 1.2 }
    })
  })

  test('includes displayName and capabilityOverrides for gateway chat models', () => {
    const chat = stubModel({
      provider: 'gateway:work',
      modelId: 'gpt-6.3-astra',
      displayName: 'gpt-6.3-astra',
      modelKind: 'chat',
      resolvedCapabilities: { vision: true, thinking: true, toolCalling: true },
      capabilityOverrides: { contextWindow: 128_000 }
    })
    const form = initialModelForm(chat)
    expect(buildGatewayModelUpdate(chat, { ...form, displayName: 'Astra', contextWindow: '256' })).toEqual({
      displayName: 'Astra',
      capabilityOverrides: { contextWindow: 256_000 }
    })
  })

  test('separates dall-e-3 quality presets from modern image models and honors declared presets', async () => {
    expect(imageQualityPresetValues('dall-e-3')).toEqual(['standard', 'hd'])
    expect(imageQualityPresetValues('DALL-E-3')).toEqual(['standard', 'hd'])
    expect(imageQualityPresetValues('dall-e-2')).toEqual([])
    expect(imageQualityPresetValues('gpt-image-2.6-sunburst')).toEqual(['auto', 'low', 'medium', 'high'])
    expect(imageQualityPresetValues('gpt-image-1')).toEqual(['auto', 'low', 'medium', 'high'])
    expect(imageQualityPresetValues('')).toEqual(['auto', 'low', 'medium', 'high'])
    expect(imageQualityPresetValues('custom-img', ['draft', 'ultra'])).toEqual(['draft', 'ultra'])

    await applyLanguagePreference('zh-CN')
    await ensureNamespaceLoaded('models', 'zh-CN')
    expect(mediaQualityPresets(imageQualityPresetValues('gpt-image-2.6-sunburst'))).toEqual([
      { value: 'auto', label: 'auto', note: '自动' },
      { value: 'low', label: 'low', note: '低画质' },
      { value: 'medium', label: 'medium', note: '中等画质' },
      { value: 'high', label: 'high', note: '高画质（最高）' }
    ])
    expect(mediaQualityPresets(imageQualityPresetValues('dall-e-3'))).toEqual([
      { value: 'standard', label: 'standard', note: '标准画质' },
      { value: 'hd', label: 'hd', note: '高清（最高）' }
    ])
    await applyLanguagePreference('en-US')
    await ensureNamespaceLoaded('models', 'en-US')
    expect(mediaQualityPresets(imageQualityPresetValues('gpt-image-2.6-sunburst')).at(-1)).toEqual({
      value: 'high', label: 'high', note: 'High (Best)'
    })
    expect(mediaQualityPresets(imageQualityPresetValues('dall-e-3')).at(-1)).toEqual({
      value: 'hd', label: 'hd', note: 'HD (Best)'
    })
    await applyLanguagePreference('zh-CN')
  })
})
