import { afterEach, describe, expect, it, vi } from 'vitest'
import { GoogleAdapter } from '../google.js'
import { OpenAIAdapter } from '../openai.js'
import { OpenAIResponsesAdapter } from '../openai-responses.js'
import { FallbackAdapter, RetryingAdapter } from '../retry.js'
import type { LLMAdapter, LLMAdapterOptions, LLMRequestAttemptEvent, LLMStreamChunk } from '../types.js'

vi.mock('../../../security/guarded-http.js', () => ({
  guardedHttp: (url: string, _ctx: unknown, _source: string, init: RequestInit) => globalThis.fetch(url, init),
}))
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

const model = 'fixture'
const url = 'https://fixture.invalid/v1'
const name = 'generate_image'
const args = { prompt: 'fixture', size: 1 }
const text = JSON.stringify(args)
const messages = [{ role: 'user' as const, content: 'fixture' }]
const adapters = {
  chat: () => new OpenAIAdapter(model, 'fixture-key', url),
  responses: () => new OpenAIResponsesAdapter(model, 'fixture-key', url),
  google: () => new GoogleAdapter(model, 'fixture-key', url),
}
function request(protocol: keyof typeof adapters, payload: unknown, disabled = false, wrapped?: LLMAdapter) {
  const stream = Array.isArray(payload)
  const events: LLMRequestAttemptEvent[] = []
  const fetch = vi.fn(async () => stream
    ? new Response(payload.map(frame => `data: ${JSON.stringify(frame)}\r\n\r\n`).join(''), {
      headers: { 'content-type': 'text/event-stream' },
    }) : Response.json(payload))
  vi.stubGlobal('fetch', fetch)
  const adapter: LLMAdapter = wrapped ?? adapters[protocol]()
  const options: LLMAdapterOptions = { model, onRequestAttempt: event => { events.push(event) },
    ...(disabled ? { extraParams: { tool_choice: 'none' } } : {}),
    tools: [{ name, description: 'fixture', parameters: { type: 'object' }, execute: async () => { throw new Error('never execute') } }] }
  const chunks: LLMStreamChunk[] = []
  const consume = async () => {
    for await (const chunk of adapter.stream(messages, options)) chunks.push(chunk)
    // Match the loop's append-only contract. Repeated IDs or full snapshots would otherwise be lost here.
    const byIndex = new Map<number, { id?: string; name?: string; raw: string }>()
    for (const part of chunks.flatMap(chunk => chunk.toolCalls ?? [])) {
      const index = part.index ?? 0
      const call = byIndex.get(index) ?? { raw: '' }
      if (part.id) {
        expect(call.id).toBeUndefined()
        call.id = part.id
      }
      if (part.name) call.name = part.name
      call.raw += part.args ?? ''
      byIndex.set(index, call)
    }
    expect(chunks.filter(c => c.done)).toHaveLength(1)
    return { finishReason: chunks.at(-1)?.finishReason, toolCalls: [...byIndex.values()].map(({ raw, ...meta }) => ({
      ...meta, args: JSON.parse(raw),
    })) }
  }
  return { run: () => stream ? consume() : adapter.complete(messages, options), chunks, events, fetch }
}

const legacy = { name, arguments: text }
const modern = { index: 0, type: 'function', id: 'call_1', function: legacy }
const chat = (message: unknown, finish_reason = 'tool_calls') => ({ choices: [{ message, finish_reason }] })
const frame = (delta: unknown, finish_reason: string | null = null) => ({ choices: [{ delta, finish_reason }] })
const chatEnd = frame({}, 'tool_calls')
const output = { type: 'function_call', id: 'item_1', name, arguments: text, call_id: 'call_1' }
const nonCall = { type: 'message', id: output.id, role: 'assistant', content: [] }
const response = (...output: unknown[]) => ({ model, status: 'completed', output })
const completed = (...output: unknown[]) => ({ type: 'response.completed', response: response(...output) })
const added = { type: 'response.output_item.added', output_index: 3,
  item: { ...output, status: 'in_progress', arguments: '' } }
const itemDone = { type: 'response.output_item.done', output_index: 3, item: output }
const delta = (delta: string, sequence_number?: number) => ({ type: 'response.function_call_arguments.delta',
  item_id: output.id, output_index: 3, delta, sequence_number })
const argsDone = { type: 'response.function_call_arguments.done', output_index: 3, item_id: output.id, arguments: text }
const google = (parts: unknown[], finishReason?: string) => ({ candidates: [{ content: { parts }, finishReason }] })
const call = { functionCall: { name, args, id: 'call_1' }, thoughtSignature: 'opaque' }
const expected = { finishReason: 'tool_calls', toolCalls: [{ id: 'call_1', name, args }] }

async function rejected(protocol: keyof typeof adapters, payload: unknown, code?: string) {
  const { run, chunks, fetch } = request(protocol, payload)
  await expect(run()).rejects.toMatchObject(code ? { code } : { code: expect.stringMatching(/INCOMPLETE_|INVALID_TOOL_CALL/) })
  expect(chunks.some(chunk => chunk.done)).toBe(false)
  expect(fetch).toHaveBeenCalledTimes(1)
}

describe('Chat Completions: legacy and modern compatibility', () => {
  it.each([
    ['complete', chat({ function_call: legacy }, 'function_call')],
    ['stream', [frame({ function_call: { name, arguments: '{"prompt":' } }),
      frame({ function_call: { arguments: '"fixture","size":1}' } }), frame({}, 'function_call')]],
    ['out-of-order', [frame({ function_call: { arguments: text } }), frame({ function_call: { name } }, 'stop')]],
  ] as const)('assigns a single stable synthetic ID in %s', async (_case, payload) => {
    const { run } = request('chat', payload)
    expect(await run()).toEqual(expect.objectContaining({ finishReason: 'tool_calls',
      toolCalls: [{ id: expect.stringMatching(/^call_.+/), name, args }] }))
  })

  it.each([
    ['complete', chat({ function_call: legacy, tool_calls: [modern, modern] })],
    ['stream', [frame({ function_call: legacy }), frame({ tool_calls: [modern] }), frame({ tool_calls: [modern] }), chatEnd]],
    ['late-legacy', [frame({ tool_calls: [modern] }), frame({ function_call: { ...legacy, arguments: '{"size":1, "prompt":"fixture"}' } }), chatEnd]],
  ] as const)('uses one modern call for dual or repeated formats (%s)', async (_case, payload) => {
    expect(await request('chat', payload).run()).toMatchObject(expected)
  })

  it('preserves incremental delivery with late identity and repeated literal tokens', async () => {
    const arg = (argumentsPart: string) => frame({ tool_calls: [{ index: 3, function: { arguments: argumentsPart } }] })
    const { run, chunks } = request('chat', [arg('{"prompt":"'), frame({ tool_calls: [{ index: 3, id: 'a', function: { name } }] }),
      arg('ha'), arg('ha'), arg('"}'), chatEnd])
    expect(await run()).toMatchObject({ toolCalls: [{ id: 'a', name, args: { prompt: 'haha' } }] })
    expect(chunks.flatMap(chunk => chunk.toolCalls ?? []).map(part => part.index)).toEqual([3, 3, 3, 3, 3])
  })

  it.each([
    ['complete length', chat({ function_call: legacy }, 'length')],
    ['partial legacy', [frame({ function_call: { name, arguments: '{"prompt":' } }, 'function_call')]],
    ['truncated modern', [frame({ tool_calls: [{ ...modern, function: { name, arguments: '{"prompt":' } }] }), chatEnd]],
    ['missing arguments', [frame({ function_call: { name } }, 'function_call')]],
    ['missing terminal', [frame({ function_call: legacy })]],
    ['conflicting call id', [frame({ tool_calls: [modern] }), frame({ tool_calls: [{ ...modern, id: 'other' }] }), chatEnd]],
    ['conflicting name', [frame({ tool_calls: [modern] }), frame({ tool_calls: [{ index: 0, function: { name: 'other' } }] }), chatEnd]],
    ['conflicting formats', chat({ tool_calls: [modern], function_call: { name, arguments: '{}' } })],
    ['content filter', [frame({ tool_calls: [modern] }, 'content_filter')]],
    ['conflicting names only', chat({ tool_calls: [modern], function_call: { name: 'other' } })],
    ['legacy changed after terminal', [frame({ function_call: legacy }, 'function_call'), frame({ function_call: { name: 'other' } })]],
    ['invalid JSON on complete', chat({ function_call: { name, arguments: '{"prompt":"fixture",}' } }, 'function_call')],
  ] as const)('rejects %s', async (_case, payload) => rejected('chat', payload))

  it('passes complete malformed JSON unchanged to the loop for a TOOL_ARGUMENTS_INVALID receipt', async () => {
    const malformed = '{"prompt":}'
    const { run, chunks } = request('chat', [frame({ tool_calls: [{ ...modern, function: { name, arguments: malformed } }] }), chatEnd])
    await expect(run()).rejects.toThrow(SyntaxError) // the loop parser, not the adapter
    expect(chunks.at(-1)).toMatchObject({ done: true, finishReason: 'tool_calls' })
    expect(chunks[0].toolCalls?.[0]).toMatchObject({ args: malformed })
  })

  it('retains the length boundary for interrupted-batch recovery, even with valid JSON', async () => {
    const { run } = request('chat', [frame({ tool_calls: [modern] }, 'length')])
    expect(await run()).toMatchObject({ ...expected, finishReason: 'length' })
  })
})

describe('Responses: combine authoritative snapshots and append-only fragments', () => {
  it.each([
    ['added/arguments.done', [added, argsDone, completed()]],
    ['arguments.done-only with explicit call identity', [{ ...argsDone, call_id: output.call_id, name }, completed()]],
    ['output_item.done-only', [itemDone, completed()]],
    ['completed.output-only', [completed(output)]],
    ['complete duplicate', response(output, output)],
    ['completed.output duplicate and empty repeat', [completed(output, output), completed()]],
    ['reordered non-call next to a previously indexed call', [
      { ...itemDone, output_index: 0 }, completed({ ...nonCall, id: 'different' }, output),
    ]],
    ['repeated snapshot', [added, argsDone, argsDone, itemDone, itemDone, completed(output), completed(output)]],
    ['delta before name', [delta(text.slice(0, 8)), added, argsDone, completed(output)]],
    ['snapshot before metadata', [argsDone, added, itemDone, completed()]],
    ['early done followed by deltas', [argsDone, delta(text), added, completed(output)]],
    ['no indices, link by item ID', [{ ...argsDone, output_index: undefined }, { ...added, output_index: undefined }, completed(output)]],
    ['replayed sequence', [added, delta(text.slice(0, 8), 2), delta(text.slice(0, 8), 2), delta(text.slice(8), 3), completed()]],
    ['reserialized JSON', [added, delta(text), { ...argsDone, arguments: '{"size":1,"prompt":"fixture"}' }, completed(output)]],
  ] as const)('emits exactly one call with the true call_id: %s', async (_case, payload) => {
    expect(await request('responses', payload).run()).toMatchObject(expected)
  })

  it.each([
    ['call to message in terminal output', [added, argsDone, completed(nonCall)]],
    ['message to call in terminal output', [{ ...added, item: nonCall }, completed(output)]],
    ['message to delta at a different index', [{ ...itemDone, item: nonCall, output_index: 1 }, delta(text), completed(output)]],
    ['message to call within completed.output', [completed(nonCall, output)]],
    ['call to message within completed.output', [completed(output, nonCall)]],
    ['call to message in repeated terminal', [completed(output), completed(nonCall)]],
    ['message to call in complete', response(nonCall, output)],
    ['call to message in complete', response(output, nonCall)],
    ['call id changed within completed.output', [completed(output, { ...output, call_id: 'different' })]],
    ['name changed within completed.output', [completed(output, { ...output, name: 'different' })]],
    ['arguments changed within completed.output', [completed(output, { ...output, arguments: '{}' })]],
  ] as const)('rejects identity conflicts: %s', async (_case, payload) => rejected('responses', payload, 'INVALID_TOOL_CALL'))

  it('appends only the missing suffix and keeps distinct concurrent indices despite reordered output', async () => {
    const other = { ...output, call_id: 'call_2', id: 'item_2', arguments: '{}' }
    const { run, chunks } = request('responses', [added, delta(text.slice(0, 8)), { ...itemDone, item: other, output_index: 5 },
      itemDone, completed(other, output)])
    expect(await run()).toMatchObject({ finishReason: 'tool_calls', toolCalls: [...expected.toolCalls, { id: 'call_2', name, args: {} }] })
    expect(chunks.flatMap(c => c.toolCalls ?? [])).toEqual([
      { index: 3, name, id: 'call_1', args: '' }, { index: 3, args: text.slice(0, 8) },
      { index: 3, args: text.slice(8) }, { index: 5, name, id: 'call_2', args: '{}' },
    ])
  })

  it.each([
    ['only item_id', [argsDone, completed()]],
    ['identity missing', [added, completed()]],
    ['incomplete arguments', [added, delta('{"prompt":'), completed()]],
    ['missing terminal', [itemDone]],
    ['incomplete status', [added, argsDone, { ...completed(), response: { status: 'incomplete' } }]],
    ['incomplete event', [itemDone, { type: 'response.incomplete', response: { status: 'incomplete' } }]],
    ['failed output item', [completed({ ...output, status: 'failed' })]],
    ['complete incomplete', { ...response(output), status: 'incomplete' }],
    ['incomplete complete arguments', response({ ...output, arguments: '{"prompt":' })],
    ['complete conflict', response(output, { ...output, name: 'different' })],
    ['bad arguments', [added, { ...argsDone, arguments: '[]' }, completed()]],
    ['different name', [added, { ...itemDone, item: { ...output, name: 'different' } }, completed()]],
    ['different call id', [added, argsDone, completed({ ...output, call_id: 'different' })]],
    ['different item id', [added, { ...argsDone, item_id: 'different' }, completed()]],
    ['same ID with conflicting index', [added, { ...itemDone, output_index: 7 }, completed()]],
    ['same sequence with conflicting delta', [added, delta(text, 1), delta('{}', 1), completed()]],
    ['different delta and snapshot', [added, delta('{}'), argsDone, completed(output)]],
    ['different snapshots', [added, argsDone, completed({ ...output, arguments: '{}' })]],
    ['changed call after terminal', [completed(output), { ...argsDone, arguments: '{}' }]],
    ['changed late done after delta-only terminal', [added, delta(text), completed(), { ...argsDone, arguments: '{}' }]],
  ] as const)('rejects %s', async (_case, payload) => rejected('responses', payload))
})

describe('Google: never execute an unconfirmed candidate', () => {
  const blocked = { promptFeedback: { blockReason: 'SAFETY', blockReasonMessage: 'PRIVATE_FEEDBACK' } }
  it.each([
    ['no candidates, complete', blocked],
    ['no candidates, stream', [blocked]],
    ['same-frame call and STOP', { ...google([call], 'STOP'), ...blocked }],
    ['pending call', [google([call]), blocked]],
    ['call with STOP followed by promptFeedback', [google([call], 'STOP'), blocked]],
  ] as const)('treats blocked input as final without retry or fallback: %s', async (_case, payload) => {
    const primary = new RetryingAdapter(adapters.google())
    const fallback = adapters.google()
    const complete = vi.spyOn(fallback, 'complete')
    const stream = vi.spyOn(fallback, 'stream')
    const { run, chunks, events, fetch } = request('google', payload, false, new FallbackAdapter({ primary, fallbacks: [fallback] }))
    await expect(run()).rejects.toMatchObject({ code: 'DATA_INSPECTION_FAILED', direction: 'input', retryable: false,
      message: expect.not.stringContaining('PRIVATE_FEEDBACK') })
    expect(chunks).toHaveLength(0)
    expect(events).toHaveLength(2)
    expect(events[1]).toMatchObject({ type: 'finish', outcome: 'failed' })
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(complete).not.toHaveBeenCalled()
    expect(stream).not.toHaveBeenCalled()
  })

  it.each(['complete', 'stream'] as const)('keeps the provider ID and emits a repeated successful call once in %s', async mode => {
    const payload = mode === 'complete' ? google([call, call], 'STOP') : [google([call]), google([call], 'STOP')]
    expect(await request('google', payload).run()).toMatchObject(expected)
  })

  it('does not duplicate anonymous calls with reordered fields or invent completion usage', async () => {
    const { run, chunks, events } = request('google', [
      { ...google([{ functionCall: { name, args } }]), usageMetadata: { promptTokenCount: 2 } },
      google([{ functionCall: { name, args: { size: 1, prompt: 'fixture' } } }], 'STOP'),
    ])
    expect(await run()).toMatchObject({ toolCalls: [{ id: expect.stringMatching(/^call_/), name, args }] })
    expect(chunks.at(-1)).toMatchObject({ promptTokens: 2 })
    expect(chunks.at(-1)).not.toHaveProperty('completionTokens')
    expect(events.at(-1)).toMatchObject({ usage: { unknown: true, promptTokens: 2, completionTokens: 0 } })
  })

  it.each(['MALFORMED_FUNCTION_CALL', 'UNEXPECTED_TOOL_CALL', 'TOO_MANY_TOOL_CALLS'])('surfaces %s before any function call, including a late finish reason', async reason => {
    for (const payload of [google([call], reason), google([], reason), [google([call]), google([], reason)]]) {
      const { run, chunks, events } = request('google', payload)
      await expect(run()).rejects.toMatchObject({ code: reason, retryable: false, message: expect.stringContaining('未执行') })
      expect(chunks.some(chunk => chunk.done || chunk.toolCalls)).toBe(false)
      expect(events.at(-1)).toMatchObject({ type: 'finish', outcome: 'failed' })
    }
  })

  it.each([
    ['incomplete stream', [google([call])]],
    ['filtered', google([call], 'SAFETY')],
    ['length', [google([call]), google([], 'MAX_TOKENS')]],
    ['conflicting ID', [google([call]), google([{ functionCall: { ...call.functionCall, args: {} } }], 'STOP')]],
    ['missing args', google([{ functionCall: { name } }], 'STOP')],
    ['invalid args', google([{ functionCall: { name, args: [] } }], 'STOP')],
    ['partial args', google([{ functionCall: { ...call.functionCall, willContinue: true } }], 'STOP')],
  ] as const)('rejects %s', async (_case, payload) => rejected('google', payload))
})

it.each([
  ['chat', chat({ function_call: legacy }, 'function_call')], ['chat', [frame({ tool_calls: [modern] }), chatEnd]],
  ['responses', response(output)], ['responses', [completed(output)]],
  ['google', google([call], 'STOP')], ['google', [google([call], 'STOP')]],
] as const)('%s rejects unsolicited calls even when an older configuration disables tools', async (protocol, payload) => {
  const { run, chunks } = request(protocol, payload, true)
  await expect(run()).rejects.toMatchObject({ code: 'TOOLS_DISABLED', retryable: false })
  expect(chunks.length).toBe(0)
})
