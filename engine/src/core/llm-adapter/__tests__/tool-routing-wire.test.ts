/** Exercise SDK serialization and SSE parsing with all transport stubbed, never a live gateway. */
import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { OpenAIAdapter } from '../openai.js'
import { OpenAIResponsesAdapter } from '../openai-responses.js'
import { GoogleAdapter } from '../google.js'
import { AnthropicAdapter } from '../anthropic.js'
import { OllamaAdapter } from '../ollama.js'
import { canOmitParameter } from '../openai-parameters.js'
import { isContextOverflowError } from '../retry.js'
import { logRequestDispatch, requestDispatchDiagnostic, wireToolDiagnostic } from '../dispatch-diagnostics.js'
import type { LLMAdapter, LLMAdapterOptions, LLMRequestAttemptEvent, RequestDispatchAdapter } from '../types.js'

vi.mock('../../../security/guarded-http.js', () => ({
  guardedHttp: (url: string, _ctx: unknown, _source: string, init: RequestInit) => globalThis.fetch(url, init),
}))
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

type Mode = 'stream' | 'complete'
const tool = (name: string) => ({ name, description: 'SECRET_DESCRIPTION generate_image', parameters: { type: 'object' as const },
  execute: async () => ({ success: true, output: 'never invoked' }) })
const tools = [tool('SECRET_TOOL'), tool('generate_image')]
const url = 'https://fixture.invalid/SECRET_URL/v1'
const model = 'fixture'
const gateway = (protocol: RequestDispatchAdapter, route = model): LLMAdapter => {
  if (protocol === 'openai') return new OpenAIAdapter(route, 'SECRET_KEY', url)
  if (protocol === 'openai-responses') return new OpenAIResponsesAdapter(route, 'SECRET_KEY', url)
  if (protocol === 'anthropic') return new AnthropicAdapter(route, 'SECRET_KEY', url)
  if (protocol === 'ollama') return new OllamaAdapter(route, url)
  return new GoogleAdapter(route, 'SECRET_KEY', url)
}
const ok = (protocol: RequestDispatchAdapter, mode: Mode) => {
  const google = { candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'ok' }] } }], usageMetadata: { promptTokenCount: 9, candidatesTokenCount: 1 } }
  const responses = { status: 'completed', model, output: [], output_text: 'ok' }
  if (protocol === 'ollama') return Response.json({ model, message: { content: 'ok' }, done: true })
  if (protocol === 'anthropic') return Response.json({ model, content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: { input_tokens: 3, output_tokens: 1 } })
  if (mode === 'complete') return Response.json(protocol === 'google' ? google : protocol === 'openai-responses' ? responses
    : { choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] })
  const event = protocol === 'google' ? google : protocol === 'openai-responses' ? { type: 'response.completed', response: responses }
    : { choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] }
  return new Response(`data: ${JSON.stringify(event)}\n\n`, { headers: { 'content-type': 'text/event-stream' } })
}
function capture(protocol: RequestDispatchAdapter, mode: Mode, first?: Response) {
  const bodies: Array<Record<string, unknown>> = []
  const events: LLMRequestAttemptEvent[] = []
  const info = vi.fn()
  vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)))
    return first && bodies.length === 1 ? first : ok(protocol, mode)
  }))
  const adapter = gateway(protocol, `fixture-${randomUUID()}`)
  const invoke = async (overrides?: Partial<LLMAdapterOptions>) => {
    const options: LLMAdapterOptions = { model: adapter.model, tools, requestStage: 'normal',
      onRequestAttempt: event => { events.push(event); logRequestDispatch(event, { info }) }, ...overrides }
    const messages = [{ role: 'user' as const, content: 'SECRET_BODY generate_image tool_choice: none' }]
    if (mode === 'complete') return (await adapter.complete(messages, options)).content
    let content = ''
    for await (const part of adapter.stream(messages, options)) content += part.content ?? ''
    return content
  }
  return { invoke, bodies, events, info }
}
const modes = ['complete', 'stream'] as const
const openAIPaths = (['openai', 'openai-responses'] as const).flatMap(protocol => modes.map(mode => [protocol, mode] as const))
const paths = [...openAIPaths, ['google', 'complete'], ['google', 'stream'], ['anthropic', 'complete'], ['ollama', 'complete']] as const

describe('tool route evidence is scoped to a single physical request', () => {
  it.each(paths)('%s %s observes declarations, never user prose or descriptions', async (protocol, mode) => {
    const { invoke, bodies, info, events } = capture(protocol, mode)
    await invoke()
    await invoke({ tools: [tools[0]], requestStage: 'finalization' })
    await invoke({ tools: undefined })
    expect(events.map(e => e.type)).toEqual(['start', 'finish', 'start', 'finish', 'start', 'finish'])
    expect(info).toHaveBeenCalledTimes(3)
    for (const [index, body] of bodies.entries()) {
      const wireIncluded = index === 0 && protocol !== 'ollama'
      const toolChoice = (protocol === 'openai' || protocol === 'openai-responses') && index < 2 ? 'auto' : 'implicit'
      const expected = { requestStage: index === 1 ? 'finalization' : 'normal', adapter: protocol, wireIncluded, toolChoice }
      expect(events[2 * index]).toMatchObject({ dispatchDiagnostic: expected })
      expect(events[2 * index + 1]).toMatchObject({ outcome: 'succeeded', requestAttemptId: events[2 * index].requestAttemptId })
      expect(info.mock.calls[index][0]).toMatchObject(expected)
      if (wireIncluded) expect(JSON.stringify(body.tools)).toContain('"name":"generate_image"')
      else expect(JSON.stringify(body.tools ?? [])).not.toContain('"name":"generate_image"')
      expect(JSON.stringify(body)).not.toMatch(/requestStage|wireIncluded|toolChoice|dispatchDiagnostic/)
    }
    if (protocol === 'google') expect(events[1]).toMatchObject({ usage: { promptTokens: 9, completionTokens: 1 } })
    expect(JSON.stringify([events, info.mock.calls])).not.toMatch(/SECRET_|generate_image|https?:\/\//)
  })

  it('bounds the log fields, preserves false and never converts missing or unavailable into false', () => {
    const info = vi.fn()
    const event = { type: 'start' as const, requestAttemptId: randomUUID(), provider: 'SECRET_P', model: 'SECRET_M' }
    const captured = requestDispatchDiagnostic({ messages: [] }, 'normal')
    logRequestDispatch({ ...event, dispatchDiagnostic: captured }, { info })
    logRequestDispatch({ ...event, dispatchDiagnostic: { ...captured, wireIncluded: false, adapter: 'openai', toolChoice: 'implicit' } }, { info })
    logRequestDispatch({ ...event, dispatchDiagnostic: { ...captured, availability: 'unavailable', wireIncluded: false, adapter: 'google', toolChoice: 'auto' } }, { info })
    logRequestDispatch({ ...event, dispatchDiagnostic: { ...captured, wireIncluded: 'SECRET_STRING', adapter: 'SECRET_URL', toolChoice: 'SECRET_NAME' } as never }, { info })
    expect(info.mock.calls[1][0]).toMatchObject({ wireIncluded: false, adapter: 'openai', toolChoice: 'implicit' })
    for (const index of [0, 2, 3]) for (const key of ['wireIncluded', 'adapter', 'toolChoice']) expect(info.mock.calls[index][0]).not.toHaveProperty(key)
    expect(JSON.stringify(info.mock.calls)).not.toContain('SECRET')
  })

  it.each([
    ['openai', { type: 'function', function: { name: 'SECRET_NAME' } }, 'named'],
    ['openai-responses', { type: 'function', name: 'SECRET_NAME' }, 'named'],
    ['anthropic', { type: 'any' }, 'required'], ['anthropic', { type: 'none' }, 'none'],
    ['openai', 'required', 'required'], ['openai', 'SECRET_NAME', 'other'],
  ] as const)('classifies %s without emitting the actual choice', (adapter, choice, label) => {
    expect(wireToolDiagnostic(adapter, { tool_choice: choice })).toEqual({ adapter, wireIncluded: false, toolChoice: label })
  })

  it.each(paths)('%s %s refuses constrained auto instead of silently widening tool permissions', async (protocol, mode) => {
    const { invoke, bodies, events } = capture(protocol, mode)
    await expect(invoke({ extraParams: { tool_choice: { type: 'auto', disable_parallel_tool_use: true } } }))
      .rejects.toMatchObject({ code: 'INVALID_TOOL_ROUTING', retryable: false })
    expect(bodies).toHaveLength(0)
    expect(events).toHaveLength(0)
  })

  it.each(paths)('%s %s preserves historical none as text-only with no tool routing', async (protocol, mode) => {
    const { invoke, bodies, events } = capture(protocol, mode)
    expect(await invoke({ extraParams: { tool_choice: 'none', temperature: 0 } })).toBe('ok')
    expect(bodies[0]).not.toHaveProperty('tools')
    expect(bodies[0]).not.toHaveProperty('tool_choice')
    expect(events[0]).toMatchObject({ dispatchDiagnostic: { adapter: protocol, wireIncluded: false, toolChoice: 'implicit' } })
  })
})

describe.each(openAIPaths)('%s %s: do not downgrade or cache structural rejection', (protocol, mode) => {
  it.each([
    [400, { error: { message: "Unsupported parameter: 'tools'" } }],
    [422, { error: { message: 'Unknown field: tools.0.function.parameters' } }],
    [400, { message: 'Unsupported parameters: tools, tool_choice' }],
    [400, { message: 'Unsupported parameters: tool_choice, tools' }],
    [400, { message: 'This model does not support tool_choice or tools' }],
    [400, { error: { message: 'This model does not support tool calling.' } }],
    [400, { error: { message: "'tools' is not supported by this model." } }],
    [422, { error: { message: 'Unknown field: tools[0].function.parameters' } }],
    [400, { detail: 'Unknown field: tools.**' }],
    [422, { param: 'tools[0]' }],
    [400, { error: { message: 'Not supported: summary, include', param: 'tools[0].function.parameters' } }],
    [422, { detail: [{ loc: ['body', 'tools', 0, 'name'], msg: 'Extra inputs are not permitted' }] }],
  ] as const)('blocks HTTP %d %j, including a nested field', async (status, error) => {
    const { invoke, bodies, events } = capture(protocol, mode, Response.json(error, { status }))
    await expect(invoke({ reasoningEffort: 'high' })).rejects.toMatchObject({ status, code: 'TOOLS_UNSUPPORTED', retryable: false })
    expect(bodies).toHaveLength(1)
    expect(events[1]).toMatchObject({ outcome: 'failed' })
    await invoke({ reasoningEffort: 'high' })
    expect(bodies).toHaveLength(2)
    expect(bodies[1]).toHaveProperty('tools', bodies[0].tools)
    expect(bodies[1]).toHaveProperty('tool_choice', 'auto')
    expect(bodies[1]).toEqual(bodies[0])
  })

  it.each([
    "Unsupported parameter: 'tool_choice'",
    "Unsupported parameter: 'tool_choice' when using tools.",
  ])('omits unsupported auto only, including retries and subsequent wire evidence: %s', async message => {
    const { invoke, bodies, events } = capture(protocol, mode, Response.json({ error: { message } }, { status: 422 }))
    await invoke({ extraParams: { tool_choice: 'auto' } })
    await invoke()
    expect(bodies).toHaveLength(3)
    expect(bodies.map(b => b.tool_choice)).toEqual(['auto', undefined, undefined])
    expect(bodies.every(b => Array.isArray(b.tools) && b.tools.length === 2)).toBe(true)
    expect(events.filter(e => e.type === 'start').map(e => e.dispatchDiagnostic?.toolChoice)).toEqual(['auto', 'implicit', 'implicit'])
    expect(events.filter(e => e.type === 'start').every(e => e.dispatchDiagnostic?.wireIncluded === true)).toBe(true)
  })

  it('does not remove the request envelope', async () => {
    const field = mode === 'stream' ? 'stream' : protocol === 'openai' ? 'messages' : 'input'
    const { invoke, bodies } = capture(protocol, mode, Response.json({ error: { message: `Unsupported parameter: '${field}'` } }, { status: 400 }))
    await expect(invoke()).rejects.toMatchObject({ status: 400 })
    expect(bodies).toHaveLength(1)
    await invoke()
    expect(bodies[1][field]).toEqual(bodies[0][field])
  })

  it('preserves context errors that merely count tool tokens for context compaction', async () => {
    const error = { code: 'context_length_exceeded', message: 'Maximum context length is 8192 tokens. This request resulted in 9500 tokens: 9000 in messages and 500 tokens in tools.' }
    const { invoke, bodies } = capture(protocol, mode, Response.json({ error }, { status: 400 }))
    const failure = await invoke().catch(err => err)
    expect(failure).toMatchObject({ status: 400, code: error.code })
    expect(isContextOverflowError(failure)).toBe(true)
    expect(bodies).toHaveLength(1)
    await invoke()
    expect(bodies[1]).toEqual(bodies[0])
  })

  it.each([
    "Unsupported parameter: 'temperature'",
    "Unsupported parameter: 'temperature' when using tools.",
    "Unsupported parameter: 'temperature' when tool_choice is auto",
  ])('retains legal temperature fallback and route cache with tools intact: %s', async message => {
    const { invoke, bodies } = capture(protocol, mode, Response.json({ error: { message } }, { status: 400 }))
    await invoke({ temperature: 0.3 })
    await invoke({ temperature: 0.7 })
    expect(bodies.map(b => b.temperature)).toEqual([0.3, undefined, undefined])
    expect(bodies[2].tools).toEqual(bodies[0].tools)
    expect(bodies.map(b => b.tool_choice)).toEqual(['auto', 'auto', 'auto'])
  })
})

it('protects structural fields even if an old route cache or local retry says to remove them', () => {
  for (const key of ['messages', 'model', 'stream', 'tools', 'input', 'instructions', 'tools.0.name', 'tools.**', 'tools[0]']) expect(canOmitParameter(key, {})).toBe(false)
  for (const tool_choice of ['none', 'required', { type: 'function', name: 'generate_image' }]) {
    expect(canOmitParameter('tool_choice', { tool_choice, tools })).toBe(false)
  }
})
