import { isDeepStrictEqual } from 'node:util'
import type { ResponseOutputItem, ResponseStreamEvent } from 'openai/resources/responses/responses'
import type { LLMResponse, LLMStreamChunk } from './types.js'
import { assertToolCallsEnabled, incompleteToolCall, invalidToolCall, parseToolArguments } from './tool-call-integrity.js'

type Part = NonNullable<LLMStreamChunk['toolCalls']>[number]
type Call = NonNullable<LLMResponse['toolCalls']>[number]
interface PendingCall {
  index?: number
  itemId?: string
  id?: string
  name?: string
  initial?: string
  snapshot?: string
  deltas: string[]
  sequences?: Map<number, string>
  lastSequence?: number
  announced?: boolean
  published: string
}

function mergeIdentity(previous: string | undefined, value: unknown): string | undefined {
  if (value === undefined || value === null || value === '') return previous
  if (typeof value !== 'string' || !value.trim() || (previous && previous !== value)) invalidToolCall()
  return value
}

/** A full snapshot may fill a prefix, never replace already published arguments. */
function withSnapshot(prefix: string, snapshot?: string): string {
  if (!snapshot || snapshot === prefix) return prefix
  if (snapshot.startsWith(prefix)) return snapshot
  // Proxies sometimes reserialize the same complete object with different spacing/key order.
  if (isDeepStrictEqual(parseToolArguments(prefix), parseToolArguments(snapshot))) return prefix
  invalidToolCall()
}

/** Only call_id links a function_call_output. item_id and output_index are assembly keys, not substitutes. */
export class ResponsesToolCalls {
  private readonly calls = new Set<PendingCall>()
  private readonly byIndex = new Map<number, PendingCall>()
  private readonly byItem = new Map<string, PendingCall>()
  private readonly byCall = new Map<string, PendingCall>()
  private readonly nonCalls = new Set<number>()
  private readonly nonCallItems = new Set<string>()
  private completed = false

  constructor(private readonly disabled = false) {}

  get size() { return this.calls.size }

  private locate(index?: number, itemId?: string, id?: string, name?: string, position?: number): PendingCall {
    assertToolCallsEnabled(this.disabled)
    if (index !== undefined && (!Number.isSafeInteger(index) || index < 0)) invalidToolCall()
    if (itemId && this.nonCallItems.has(itemId)) invalidToolCall()
    const fromItem = itemId ? this.byItem.get(itemId) : undefined
    const fromCall = id ? this.byCall.get(id) : undefined
    if (fromItem && fromCall && fromItem !== fromCall) invalidToolCall()
    const identified = fromCall ?? fromItem
    // A terminal output array may be sparse or reordered. Prefer a proven identity to its array offset.
    index ??= identified?.index ?? position
    if (index === undefined && !itemId && !id) incompleteToolCall()
    const indexed = index !== undefined ? this.byIndex.get(index) : undefined
    if (identified && indexed && identified !== indexed) invalidToolCall()
    if (!identified && !indexed && this.completed) invalidToolCall()
    const call: PendingCall = identified ?? indexed ?? { deltas: [], published: '' }
    call.id = mergeIdentity(call.id, id)
    call.itemId = mergeIdentity(call.itemId, itemId)
    call.name = mergeIdentity(call.name, name)
    if (index !== undefined) {
      if ((call.index !== undefined && call.index !== index) || this.nonCalls.has(index)) invalidToolCall()
      call.index = index
      this.byIndex.set(index, call)
    }
    if (call.id) this.byCall.set(call.id, call)
    if (call.itemId) this.byItem.set(call.itemId, call)
    this.calls.add(call)
    return call
  }

  private snapshot(call: PendingCall, value: unknown) {
    if (value === undefined || value === '') return
    if (typeof value !== 'string') invalidToolCall()
    if (call.snapshot && call.snapshot !== value && !isDeepStrictEqual(parseToolArguments(call.snapshot), parseToolArguments(value))) invalidToolCall()
    call.snapshot ??= value
  }

  private item(item: ResponseOutputItem, index?: number, added = false, position?: number) {
    if (item?.type !== 'function_call') {
      // Unlike a terminal array offset, item.id remains authoritative even if output is reordered.
      if (item?.id) {
        if (this.byItem.has(item.id)) invalidToolCall()
        this.nonCallItems.add(item.id)
      }
      if (index !== undefined) {
        if (this.byIndex.has(index)) invalidToolCall()
        this.nonCalls.add(index)
      }
      return
    }
    if (item.status && item.status !== 'completed' && !(added && item.status === 'in_progress')) incompleteToolCall()
    const call = this.locate(index, item.id, item.call_id, item.name, position)
    if (added && !this.completed) {
      if (item.arguments) call.initial = mergeIdentity(call.initial, item.arguments)
    } else this.snapshot(call, item.arguments)
    return call
  }

  private delta(call: PendingCall, value: string, sequence?: number) {
    if (typeof value !== 'string') invalidToolCall()
    if (!value) return
    if (sequence !== undefined) {
      const seen = (call.sequences ??= new Map())
      if (seen.has(sequence)) {
        if (seen.get(sequence) !== value) invalidToolCall()
        return
      }
      if (call.lastSequence !== undefined && sequence < call.lastSequence) invalidToolCall()
      call.lastSequence = sequence
      seen.set(sequence, value)
    }
    if (this.completed) invalidToolCall()
    if (call.deltas.length === 1 && value === call.deltas[0] && value.startsWith('{') && value.endsWith('}')) return
    call.deltas.push(value)
    return value
  }

  /** Preserve incremental argument delivery on the ordinary path. Hold snapshots until terminal reconciliation. */
  process(event: ResponseStreamEvent): Part[] | undefined {
    let call: PendingCall | undefined
    let fragment: string | undefined
    if (event.type === 'response.output_item.added' || event.type === 'response.output_item.done') {
      call = this.item(event.item, event.output_index, event.type === 'response.output_item.added')
    } else if (event.type === 'response.function_call_arguments.delta' || event.type === 'response.function_call_arguments.done') {
      const meta = event as { call_id?: string; name?: string }
      call = this.locate(event.output_index, event.item_id, meta.call_id, meta.name)
      if (event.type === 'response.function_call_arguments.done') this.snapshot(call, event.arguments)
      else fragment = this.delta(call, event.delta, event.sequence_number)
    } else if (event.type === 'response.completed') {
      const response = event.response
      if (!response || response.error || response.incomplete_details?.reason || (response.status && response.status !== 'completed')) incompleteToolCall()
      const parts: Part[] = []
      this.finish(response.output ?? [], parts)
      return parts.length ? parts : undefined
    }
    if (!call || !call.id || !call.name || call.index === undefined || call.snapshot || call.initial) return
    const { id, name, index } = call
    if (!call.announced) {
      call.announced = true
      call.published = call.deltas.join('')
      return [{ id, name, index, args: call.published }]
    }
    if (fragment) {
      call.published += fragment
      return [{ index, args: fragment }]
    }
  }

  finish(output: ResponseOutputItem[], parts?: Part[]): Call[] {
    output.forEach((item, position) => this.item(item, undefined, false, position))
    this.completed = true
    const results: Call[] = []
    let next = 0
    for (const call of this.calls) {
      const { id, name } = call
      if (!id || !name) incompleteToolCall()
      if (call.index === undefined) {
        while (this.byIndex.has(next) || this.nonCalls.has(next)) next++
        this.byIndex.set(next, call)
        call.index = next++
      }
      let text = call.deltas.join('')
      if (call.initial && !text.startsWith(call.initial)) text = call.initial + text
      text = withSnapshot(text, call.snapshot)
      if (!text.startsWith(call.published)) invalidToolCall()
      const args = parseToolArguments(text)
      // Also guard late done frames if a proxy omits the terminal output list.
      call.snapshot ??= text
      results.push({ id, name, args })
      if (!call.announced) parts?.push({ id, name, index: call.index, args: text })
      else if (text.length > call.published.length) parts?.push({ index: call.index, args: text.slice(call.published.length) })
      call.announced = true
      call.published = text
    }
    return results
  }
}
