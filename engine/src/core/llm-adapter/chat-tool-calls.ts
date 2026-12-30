import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { LLMResponse, LLMStreamChunk } from './types.js'
import { readMessageThoughtSignature, readThoughtSignature } from './thought-signature.js'
import { assertArgumentEnvelope, assertToolCallsEnabled, incompleteToolCall, invalidToolCall, parseToolArguments } from './tool-call-integrity.js'

type Part = NonNullable<LLMStreamChunk['toolCalls']>[number]
interface FunctionFragment { name?: string; arguments?: string }
interface Source {
  function_call?: FunctionFragment | null
  tool_calls?: Array<{ id?: string; type?: string; index?: number; function?: FunctionFragment }> | null
}
interface Pending { id?: string; name?: string; args: string; thoughtSignature?: string }

function merge(call: Pending, fragment?: FunctionFragment): string | undefined {
  if (!fragment) return
  const { name, arguments: args } = fragment
  if (name) {
    if (typeof name !== 'string' || !name.trim() || (call.name && call.name !== name)) invalidToolCall()
    call.name = name
  }
  if (args == null || args === '') return
  if (typeof args !== 'string') invalidToolCall()
  // Repeated complete frames are snapshots. Never deduplicate arbitrary tokens in a string.
  if (args === call.args && args.startsWith('{') && args.endsWith('}')) return
  call.args += args
  return args
}

/** Chat's legacy function_call has no identity. Buffer only that single call until we know
 * whether a modern tool_calls stream also arrived. Modern calls remain incremental. */
export class ChatToolCalls {
  private readonly calls = new Map<number, Pending>()
  private readonly ids = new Map<string, number>()
  private legacy?: Pending
  private turnSignature?: string

  constructor(private readonly disabled: boolean, private readonly signatures: boolean) {}

  get size() { return this.calls.size || (this.legacy ? 1 : 0) }

  push(source: Source): Part[] {
    const result: Part[] = []
    const signature = this.signatures ? readMessageThoughtSignature(source) : undefined
    if (signature && !this.turnSignature) {
      this.turnSignature = signature
      for (const [index, call] of this.calls) {
        if (!call.thoughtSignature) {
          call.thoughtSignature = signature
          result.push({ index, thoughtSignature: signature })
        }
      }
    }
    if (source.function_call) {
      assertToolCallsEnabled(this.disabled)
      merge(this.legacy ??= { args: '' }, source.function_call)
    }
    const calls = source.tool_calls
    if (!calls?.length) return result
    if (!Array.isArray(calls)) invalidToolCall()
    assertToolCallsEnabled(this.disabled)
    for (const [position, tc] of calls.entries()) {
      if (!tc || (tc.type && tc.type !== 'function')) invalidToolCall()
      const id = tc.id || undefined
      if (id && (typeof id !== 'string' || !id.trim())) invalidToolCall()
      const previousIndex = id ? this.ids.get(id) : undefined
      const index = tc.index ?? previousIndex ?? position
      if (!Number.isSafeInteger(index) || index < 0) invalidToolCall()
      if (previousIndex !== undefined && previousIndex !== index) {
        const previous = this.calls.get(previousIndex)!
        if (!this.calls.has(index) && previous.name === tc.function?.name && previous.args === tc.function?.arguments) continue
        invalidToolCall()
      }
      const call: Pending = this.calls.get(index) ?? { args: '' }
      if (id && call.id && id !== call.id) invalidToolCall()
      const part: Part = { index }
      if (id && !call.id) {
        this.ids.set(id, index)
        part.id = call.id = id
      }
      if (tc.function?.name && !call.name) part.name = tc.function.name
      const args = merge(call, tc.function)
      if (args) part.args = args
      const thoughtSignature = this.signatures ? readThoughtSignature(tc) ?? this.turnSignature : undefined
      if (thoughtSignature && call.thoughtSignature !== thoughtSignature) part.thoughtSignature = call.thoughtSignature = thoughtSignature
      this.calls.set(index, call)
      if (part.id || part.name || part.args || part.thoughtSignature) result.push(part)
    }
    return result
  }

  finish(reason: string | undefined | null, stream: boolean): Part[] {
    if (!this.size) return []
    // Real output limits must reach the loop's interrupted-batch recovery with the raw partial text.
    const interrupted = stream && reason === 'length'
    if (!interrupted && reason !== 'tool_calls' && reason !== 'function_call' && reason !== 'stop') incompleteToolCall()
    const parts: Part[] = []
    if (this.legacy && !this.calls.size) {
      const call = { ...this.legacy, id: `call_${randomUUID()}`, ...(this.turnSignature ? { thoughtSignature: this.turnSignature } : {}) }
      this.calls.set(0, call)
      parts.push({ index: 0, ...call })
    } else if (this.legacy && !interrupted) {
      const legacy = this.legacy
      const match = [...this.calls.values()].find(call => (!legacy.name || call.name === legacy.name)
        && (!legacy.args || call.args === legacy.args || isDeepStrictEqual(parseToolArguments(call.args), parseToolArguments(legacy.args))))
      if (!match) invalidToolCall()
    }
    if (!interrupted) {
      for (const call of this.calls.values()) {
        if (!call.name || !call.id) incompleteToolCall()
        if (stream) assertArgumentEnvelope(call.args)
      }
    }
    return parts
  }

  complete(source: Source, reason?: string): LLMResponse['toolCalls'] {
    this.push(source)
    this.finish(reason, false)
    if (!this.calls.size) return undefined
    return [...this.calls.values()].map(call => ({ id: call.id!, name: call.name!, args: parseToolArguments(call.args, call.name !== 'generate_image'),
      ...(call.thoughtSignature ? { thoughtSignature: call.thoughtSignature } : {}) }))
  }
}
