import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { sanitizeGeminiToolSchema } from '../gemini-schema.js'
import { GoogleAdapter, sanitizeJsonSchemaForGoogle } from '../google.js'
import { OpenAIAdapter } from '../openai.js'
import { OpenAIResponsesAdapter } from '../openai-responses.js'
import { createToolRegistry } from '../../../tools/registry-factory.js'
import { cronTools } from '../../../tools/cron/cron-tool.js'
import { normalizeCronSchedule } from '../../../scheduler/cron-schedule.js'
import { skillsRegistry } from '../../../skills/index.js'

vi.mock('../../../storage/mcp/mcp-config.js', () => ({ listServers: () => [] }))
vi.mock('../../../security/guarded-http.js', () => ({
  guardedHttp: (url: string, _ctx: unknown, _source: string, options: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal }) =>
    globalThis.fetch(url, { method: options.method, headers: options.headers, body: options.body, signal: options.signal, redirect: 'error' }),
}))

const SIBLING_COMBINATORS = ['anyOf', 'oneOf', 'allOf', 'not', 'if', 'then', 'else', 'dependencies', 'dependentSchemas']
const GOOGLE_FORBIDDEN = ['$schema', '$id', '$defs', 'definitions', 'additionalProperties', 'exclusiveMinimum', 'exclusiveMaximum', 'uniqueItems']

function assertGeminiSafeSchema(
  node: unknown,
  target: 'openai' | 'google',
  path: string,
): void {
  if (!node || typeof node !== 'object') return
  if (Array.isArray(node)) {
    node.forEach((item, index) => assertGeminiSafeSchema(item, target, `${path}[${index}]`))
    return
  }
  const record = node as Record<string, unknown>
  expect(Array.isArray(record.type), `${path}.type must not be an array`).toBe(false)
  expect('oneOf' in record, `${path} must not contain oneOf`).toBe(false)
  expect('const' in record, `${path} must not contain const`).toBe(false)

  if ('type' in record || 'properties' in record) {
    for (const key of SIBLING_COMBINATORS) {
      expect(key in record, `${path} must not combine ${key} with type/properties`).toBe(false)
    }
  }
  if (Array.isArray(record.enum)) {
    for (const item of record.enum) {
      expect(typeof item, `${path}.enum items must be strings`).toBe('string')
    }
  }
  if (record.type === 'array') {
    expect(record.items && typeof record.items === 'object', `${path} array must declare items`).toBe(true)
  }
  if (target === 'google') {
    expect(record.type, `${path} must not use type="null" on native Google API`).not.toBe('null')
    for (const key of GOOGLE_FORBIDDEN) {
      expect(key in record, `${path} must not contain ${key} on native Google API`).toBe(false)
    }
  }

  if (record.properties && typeof record.properties === 'object' && !Array.isArray(record.properties)) {
    for (const [propName, propSchema] of Object.entries(record.properties as Record<string, unknown>)) {
      assertGeminiSafeSchema(propSchema, target, `${path}.properties.${propName}`)
    }
  }
  if (record.items) {
    assertGeminiSafeSchema(record.items, target, `${path}.items`)
  }
  if (Array.isArray(record.anyOf)) {
    record.anyOf.forEach((branch, index) => assertGeminiSafeSchema(branch, target, `${path}.anyOf[${index}]`))
  }
  if (Array.isArray(record.allOf)) {
    record.allOf.forEach((branch, index) => assertGeminiSafeSchema(branch, target, `${path}.allOf[${index}]`))
  }
}

describe('Gemini tool schema sanitization', () => {
  beforeEach(() => {
    vi.stubEnv('OSM_MODE', 'balanced')
    vi.spyOn(skillsRegistry, 'getSkills').mockReturnValue([])
  })
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
  })

  it('converts cron_preview, cron_create and cron_update unions, consts and nullable types', () => {
    const previewTool = cronTools.find(tool => tool.name === 'cron_preview')!
    const createTool = cronTools.find(tool => tool.name === 'cron_create')!
    const updateTool = cronTools.find(tool => tool.name === 'cron_update')!

    const previewOpenAI = sanitizeGeminiToolSchema(previewTool.parameters, 'openai') as Record<string, any>
    expect(previewOpenAI.properties.schedule.oneOf).toBeUndefined()
    expect(previewOpenAI.properties.schedule.anyOf).toHaveLength(5)
    expect(previewOpenAI.properties.schedule.anyOf.map((branch: any) => branch.properties.kind)).toEqual([
      { type: 'string', enum: ['once'] },
      { type: 'string', enum: ['interval'] },
      { type: 'string', enum: ['interval'] },
      { type: 'string', enum: ['calendar'] },
      { type: 'string', enum: ['legacy'] },
    ])

    const createOpenAI = sanitizeGeminiToolSchema(createTool.parameters, 'openai') as Record<string, any>
    expect(createOpenAI.anyOf).toBeUndefined()
    expect(createOpenAI.properties.agentId).toMatchObject({
      description: expect.stringContaining('builtin:developer'),
      anyOf: [{ type: 'string' }, { type: 'null' }],
    })
    expect(createOpenAI.properties.timeoutSeconds).toMatchObject({
      description: expect.stringContaining('no deadline'),
      anyOf: [{ type: 'integer', minimum: 0 }, { type: 'null' }],
    })
    expect(createOpenAI.properties.configuration.properties.version).toMatchObject({
      type: 'integer',
      minimum: 2,
      maximum: 2,
      description: 'Must be 2.',
    })
    expect(createOpenAI.properties.configuration.properties.toolProfile).toEqual({
      type: 'string',
      enum: ['general'],
    })
    expect(createOpenAI.properties.configuration.properties.target.anyOf).toHaveLength(4)

    const createGoogle = sanitizeJsonSchemaForGoogle(createTool.parameters) as Record<string, any>
    expect(createGoogle.properties.agentId).toMatchObject({
      type: 'string',
      nullable: true,
    })
    expect(createGoogle.properties.timeoutSeconds).toMatchObject({
      type: 'integer',
      minimum: 0,
      nullable: true,
    })
    expect(createGoogle.properties.thinkingMode).toMatchObject({
      nullable: true,
      anyOf: [
        { type: 'boolean' },
        { type: 'string', minLength: 1, maxLength: 64 },
      ],
    })

    assertGeminiSafeSchema(sanitizeGeminiToolSchema(updateTool.parameters, 'openai'), 'openai', 'cron_update(openai)')
    assertGeminiSafeSchema(sanitizeJsonSchemaForGoogle(updateTool.parameters), 'google', 'cron_update(google)')
  })

  it('sanitizes every builtin tool in the registry (including write_file and office_document) for both openai and google targets', async () => {
    const { registry } = await createToolRegistry({
      allowedMcpServers: [],
      memoryScopes: ['global', 'session'],
      toolkits: ['automation'],
    })
    const tools = registry.listForModel()
    expect(tools.length).toBeGreaterThan(50)

    for (const tool of tools) {
      const openaiSchema = sanitizeGeminiToolSchema(tool.parameters, 'openai')
      const googleSchema = sanitizeJsonSchemaForGoogle(tool.parameters)
      assertGeminiSafeSchema(openaiSchema, 'openai', `${tool.name}(openai)`)
      assertGeminiSafeSchema(googleSchema, 'google', `${tool.name}(google)`)
    }

    const writeFile = tools.find(tool => tool.name === 'write_file')!
    const writeOpenAI = sanitizeGeminiToolSchema(writeFile.parameters, 'openai') as Record<string, any>
    expect(writeOpenAI.properties.data.anyOf).toEqual(expect.arrayContaining([
      { type: 'string' },
      { type: 'object' },
      expect.objectContaining({ type: 'array', items: expect.any(Object) }),
      { type: 'number' },
      { type: 'boolean' },
      { type: 'null' },
    ]))
    expect(writeOpenAI.properties.files.items.properties.data.anyOf).toBeDefined()

    const office = tools.find(tool => tool.name === 'office_document')!
    const officeOpenAI = sanitizeGeminiToolSchema(office.parameters, 'openai') as Record<string, any>
    const elementTypes = officeOpenAI.properties.presentation.properties.slides.items.properties.elements.items.anyOf
      .map((branch: any) => branch.properties.type)
    expect(elementTypes).toEqual([
      { type: 'string', enum: ['text'] },
      { type: 'string', enum: ['shape'] },
      { type: 'string', enum: ['image'] },
      { type: 'string', enum: ['chart'] },
      { type: 'string', enum: ['table'] },
    ])
  })

  it('emits sanitized tool schemas on OpenAIAdapter, OpenAIResponsesAdapter and GoogleAdapter for Gemini models only', async () => {
    const cronCreate = cronTools.find(tool => tool.name === 'cron_create')!
    const capturedBodies: Array<Record<string, any>> = []
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}'))
      capturedBodies.push(body)
      const href = String(url)
      if (href.includes('/responses')) {
        return Response.json({ id: 'resp_1', model: body.model, status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'ok' }] }], usage: { input_tokens: 1, output_tokens: 1 } })
      }
      if (href.includes(':generateContent')) {
        return Response.json({ candidates: [{ content: { role: 'model', parts: [{ text: 'ok' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 } })
      }
      return Response.json({ id: 'chat_1', model: body.model, choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }], usage: { prompt_tokens: 1, completion_tokens: 1 } })
    }))

    const openAI = new OpenAIAdapter('gemini-4-neon', 'test-key', 'https://gateway.invalid/v1')
    await openAI.complete([{ role: 'user', content: 'hi' }], { model: 'gemini-4-neon', tools: [cronCreate] })
    assertGeminiSafeSchema(capturedBodies[0].tools[0].function.parameters, 'openai', 'openai-chat-gemini')

    const nonGemini = new OpenAIAdapter('gpt-4o', 'test-key', 'https://gateway.invalid/v1')
    await nonGemini.complete([{ role: 'user', content: 'hi' }], { model: 'gpt-4o', tools: [cronCreate] })
    expect(capturedBodies[1].tools[0].function.parameters).toEqual(cronCreate.parameters)

    const responses = new OpenAIResponsesAdapter('gemini-4-argon', 'test-key', 'https://gateway.invalid/v1')
    await responses.complete([{ role: 'user', content: 'hi' }], { model: 'gemini-4-argon', tools: [cronCreate] })
    assertGeminiSafeSchema(capturedBodies[2].tools[0].parameters, 'openai', 'openai-responses-gemini')

    const google = new GoogleAdapter('gemini-2.5-pro', 'test-key', 'https://generativelanguage.googleapis.com/v1beta')
    await google.complete([{ role: 'user', content: 'hi' }], { model: 'gemini-2.5-pro', tools: [cronCreate] })
    assertGeminiSafeSchema(capturedBodies[3].tools[0].functionDeclarations[0].parameters, 'google', 'google-native-gemini')
  })

  it('distinguishes missing schedule from non-object schedule in normalizeCronSchedule', () => {
    expect(() => normalizeCronSchedule(undefined)).toThrow('schedule is required')
    expect(() => normalizeCronSchedule(null)).toThrow('schedule is required')
    expect(() => normalizeCronSchedule('20s')).toThrow('schedule must be an object with kind (once, interval, calendar, or legacy)')
  })
})
