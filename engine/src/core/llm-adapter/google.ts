import crypto from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { modelMessageContent } from '../utils/model-context.js'
import { imageToolPayload } from '../utils/multimodal-context.js'
import type { Message, Tool } from '../agent-context/index.js'
import { sanitizeGeminiToolSchema } from './gemini-schema.js'
import { readThoughtSignature, toolThoughtSignature } from './thought-signature.js'
import { observeRequest, observeStreamRequest, openAIUsageFromSnapshot, openAIUsageSnapshot, prepareRequestContext, type OpenAIUsageSnapshot } from './request-attempt.js'
import { requestContextMessage } from './request-context.js'
import { DataInspectionError } from './data-inspection.js'
import { chatToolsDisabled } from '../model-capabilities/overrides.js'
import { assertToolCallsEnabled, incompleteToolCall, invalidToolCall } from './tool-call-integrity.js'
import type { LLMAdapter, LLMAdapterOptions, LLMResponse, LLMStreamChunk } from './types.js'

const DEFAULT_GOOGLE_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta'

interface GooglePart {
  text?: string
  thought?: boolean
  thoughtSignature?: string
  inlineData?: { mimeType: string; data: string }
  functionCall?: { name: string; args?: Record<string, unknown> }
  functionResponse?: { name: string; response: Record<string, unknown> }
}

interface GoogleContent {
  role: 'user' | 'model'
  parts: GooglePart[]
}

function normalizeGoogleBaseUrl(baseUrl?: string): string {
  const raw = (baseUrl?.trim() || DEFAULT_GOOGLE_BASE_URL).replace(/\/+$/, '')
  if (/\/v1(?:beta|alpha)?$/i.test(raw) || /\/models$/i.test(raw)) return raw
  return `${raw}/v1beta`
}

function buildGoogleEndpoint(baseUrl: string, model: string, stream: boolean): string {
  const normalized = normalizeGoogleBaseUrl(baseUrl)
  const cleanModel = model.replace(/^models\//, '')
  const prefix = /\/models$/i.test(normalized) ? normalized : `${normalized}/models`
  const action = stream ? 'streamGenerateContent?alt=sse' : 'generateContent'
  return `${prefix}/${encodeURIComponent(cleanModel)}:${action}`
}

export function sanitizeJsonSchemaForGoogle(schema: unknown): unknown {
  return sanitizeGeminiToolSchema(schema, 'google')
}

const visionDisabled = 'Image pixels were not sent: vision is disabled for the selected model.'

function imagePart(url: string, supportsVision: boolean): GooglePart {
  if (!supportsVision) return { text: visionDisabled }
  const match = /^data:([^;]+);base64,(.+)$/is.exec(url)
  return match ? { inlineData: { mimeType: match[1], data: match[2] } }
    : { text: 'Image pixels were not sent: expected an inline image.' }
}

function extractMessageParts(content: Message['content'], supportsVision: boolean): GooglePart[] {
  if (typeof content === 'string') {
    return content ? [{ text: content }] : []
  }
  if (!Array.isArray(content)) return []
  const parts: GooglePart[] = []
  for (const item of content) {
    if (!item || typeof item !== 'object') continue
    const block = item as Record<string, unknown>
    if ((block.type === 'text' || block.type === 'input_text') && typeof block.text === 'string' && block.text) {
      parts.push({ text: block.text })
    } else if (block.type === 'image_url' && block.image_url && typeof block.image_url === 'object') {
      const url = (block.image_url as Record<string, unknown>).url
      if (typeof url === 'string') parts.push(imagePart(url, supportsVision))
    } else if (block.type === 'image') {
      const source = block.source as Record<string, unknown> | undefined
      parts.push(source?.type === 'base64' && typeof source.data === 'string' && supportsVision
        ? { inlineData: { mimeType: String(source.media_type ?? 'image/png'), data: source.data } }
        : { text: supportsVision ? 'Image pixels were not sent: expected an inline image.' : visionDisabled })
    }
  }
  return parts
}

function convertMessagesToGoogle(
  messages: Message[],
  supportsVision: boolean,
  systemPrompt?: string,
  requestContext?: string,
): { systemInstruction?: { parts: GooglePart[] }; contents: GoogleContent[] } {
  const systemTexts: string[] = []
  if (systemPrompt?.trim()) systemTexts.push(systemPrompt.trim())

  const toolNamesById = new Map<string, string>()
  for (const msg of messages) {
    if (msg.role === 'assistant' && msg.toolCall?.id && msg.toolCall.name) {
      toolNamesById.set(msg.toolCall.id, msg.toolCall.name)
    }
  }

  const contents: GoogleContent[] = []
  const pushContent = (role: 'user' | 'model', parts: GooglePart[]): void => {
    if (parts.length === 0) return
    const last = contents[contents.length - 1]
    if (last && last.role === role) {
      last.parts.push(...parts)
    } else {
      contents.push({ role, parts: [...parts] })
    }
  }

  for (const msg of messages) {
    const content = modelMessageContent(msg)
    if (msg.role === 'system') {
      const text = typeof content === 'string'
        ? content
        : extractMessageParts(content, false).map(p => p.text ?? '').join('\n')
      if (text.trim()) systemTexts.push(text.trim())
      continue
    }

    if (msg.role === 'user') {
      const parts = extractMessageParts(content, supportsVision)
      pushContent('user', parts.length ? parts : [{ text: ' ' }])
      continue
    }

    if (msg.role === 'assistant') {
      const parts = extractMessageParts(content, supportsVision)
      if (msg.toolCall?.name) {
        const sig = toolThoughtSignature(msg)
        parts.push({
          functionCall: {
            name: msg.toolCall.name,
            args: msg.toolCall.args && typeof msg.toolCall.args === 'object' ? msg.toolCall.args : {},
          },
          ...(sig ? { thoughtSignature: sig } : {}),
        })
      }
      pushContent('model', parts)
      continue
    }

    if (msg.role === 'tool') {
      const name = msg.toolName || (msg.toolCallId ? toolNamesById.get(msg.toolCallId) : undefined) || 'tool'
      if (Array.isArray(content) && content.some(part => part?.type === 'image_url' || part?.type === 'image')) {
        const parts = extractMessageParts(content, supportsVision)
        const result = parts.map(part => part.text).filter(Boolean).join('\n') || 'Image attached.'
        pushContent('user', [{ functionResponse: { name, response: { result } } }, ...parts.filter(part => part.inlineData)])
        continue
      }
      const image = typeof content === 'string' && content.includes('"dataUrl"') ? imageToolPayload(content) : undefined
      if (image) {
        // Keep pixels beside the function response, never inside its JSON text.
        const { dataUrl, ...metadata } = image
        const response = { ...metadata, result: supportsVision ? 'Image attached.' : visionDisabled }
        const parts: GooglePart[] = [{ functionResponse: { name, response } }]
        if (supportsVision) parts.push(imagePart(dataUrl, supportsVision))
        pushContent('user', parts)
        continue
      }
      const rawText = typeof content === 'string' ? content : JSON.stringify(content ?? '')
      let responseObj: Record<string, unknown>
      try {
        const parsed = JSON.parse(rawText)
        if (typeof parsed?.dataUrl === 'string' && /^data:image\//i.test(parsed.dataUrl)) {
          responseObj = { result: 'Image pixels were not sent: the native image payload is invalid or exceeds the byte limit.' }
        } else {
          responseObj = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
            ? parsed as Record<string, unknown>
            : { result: parsed }
        }
      } catch {
        responseObj = { result: rawText }
      }
      pushContent('user', [{ functionResponse: { name, response: responseObj } }])
    }
  }

  if (requestContext?.trim()) {
    pushContent('user', [{ text: requestContextMessage(requestContext).content }])
  }

  return {
    ...(systemTexts.length ? { systemInstruction: { parts: [{ text: systemTexts.join('\n\n') }] } } : {}),
    contents,
  }
}

function buildGoogleTools(tools?: Tool[]): Array<{ functionDeclarations: Array<Record<string, unknown>> }> | undefined {
  if (!tools || tools.length === 0) return undefined
  return [{
    functionDeclarations: tools.map(tool => ({
      name: tool.name,
      description: tool.description || '',
      ...(tool.parameters ? { parameters: sanitizeJsonSchemaForGoogle(tool.parameters) } : {}),
    })),
  }]
}

function buildThinkingConfig(options?: LLMAdapterOptions): Record<string, unknown> | undefined {
  if (options?.thinkingEnabled === false) return undefined
  const raw = options?.thinkingConfig && typeof options.thinkingConfig === 'object'
    ? options.thinkingConfig
    : undefined
  if (raw && typeof raw.thinkingConfig === 'object' && raw.thinkingConfig !== null) {
    return raw.thinkingConfig as Record<string, unknown>
  }
  if (options?.thinkingEnabled === true || options?.reasoningEffort) {
    const budgetByEffort: Record<string, number> = {
      minimal: 1024,
      low: 2048,
      medium: 8192,
      high: 24576,
      xhigh: 32768,
      max: 32768,
    }
    const effortKey = options.reasoningEffort?.trim().toLowerCase()
    const mappedBudget = effortKey ? budgetByEffort[effortKey] : undefined
    return {
      includeThoughts: true,
      ...(mappedBudget !== undefined ? { thinkingBudget: mappedBudget } : {}),
    }
  }
  return undefined
}

type GoogleCall = NonNullable<LLMResponse['toolCalls']>[number]

function googleUsage(data: Record<string, unknown>, previous?: OpenAIUsageSnapshot): OpenAIUsageSnapshot | undefined {
  const usage = data.usageMetadata as Record<string, unknown> | undefined
  if (!usage) return previous
  // Keep missing stream counts absent. Only the physical attempt ledger defaults them and sets unknown.
  return openAIUsageSnapshot({ prompt_tokens: usage.promptTokenCount, completion_tokens: usage.candidatesTokenCount,
    cache_hit_tokens: usage.cachedContentTokenCount, reasoning_tokens: usage.thoughtsTokenCount }, previous)
}

/** Keep native calls pending until the candidate has a successful terminal reason. */
class GoogleCandidate {
  readonly calls = new Map<string, GoogleCall>()
  finish?: string

  constructor(private readonly disabled: boolean) {}

  consume(data: Record<string, unknown>) {
    // A blocked prompt can arrive without candidates or after a provisional function call.
    const feedback = data.promptFeedback as { blockReason?: unknown } | undefined
    if (feedback?.blockReason) throw new DataInspectionError('input')
    const first = Array.isArray(data.candidates) ? data.candidates[0] : undefined
    const reason = first?.finishReason
    if (reason === 'MALFORMED_FUNCTION_CALL' || reason === 'UNEXPECTED_TOOL_CALL' || reason === 'TOO_MANY_TOOL_CALLS') {
      throw Object.assign(new Error(`Google 模型未能生成有效的工具调用（${reason}），未执行该批工具。请重试或更换模型。`),
        { code: reason, retryable: false })
    }
    if (this.finish && reason && reason !== this.finish) invalidToolCall()
    const parts = Array.isArray(first?.content?.parts) ? first.content.parts : []
    let content = '', reasoningContent = ''
    for (const part of parts) {
      if (typeof part.text === 'string') {
        if (part.thought === true) reasoningContent += part.text
        else content += part.text
      }
      if (part.functionCall === undefined) continue
      assertToolCallsEnabled(this.disabled)
      const fc = part.functionCall as Record<string, unknown>
      if (!fc || typeof fc.name !== 'string' || !fc.name.trim()) invalidToolCall()
      if (fc.partialArgs !== undefined || fc.willContinue || !fc.args) incompleteToolCall()
      if (typeof fc.args !== 'object' || Array.isArray(fc.args)) invalidToolCall()
      const args = fc.args as Record<string, unknown>
      const signature = readThoughtSignature(part)
      if (fc.id !== undefined && (typeof fc.id !== 'string' || !fc.id.trim())) invalidToolCall()
      const id = fc.id as string | undefined
      // Native Gemini often supplies no call ID. A repeated part can reorder JSON properties.
      const existing = id ? this.calls.get(id) : [...this.calls.values()].find(call => call.name === fc.name && isDeepStrictEqual(call.args, args))
      if (existing) {
        if (existing.name !== fc.name || !isDeepStrictEqual(existing.args, args)) invalidToolCall()
        if (signature) existing.thoughtSignature ??= signature
      } else {
        if (this.finish) invalidToolCall()
        const key = id ?? `call_${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`
        this.calls.set(key, { id: key, name: fc.name, args, ...(signature ? { thoughtSignature: signature } : {}) })
      }
    }
    if (typeof reason === 'string' && reason) this.finish = reason
    if (this.calls.size && this.finish && this.finish !== 'STOP') incompleteToolCall()
    return { content, reasoningContent }
  }

  finishReason(): LLMResponse['finishReason'] {
    if (!this.finish) throw Object.assign(new Error('Google 模型响应在确认完成前中断，未执行工具。'),
      { code: 'INCOMPLETE_STREAM', retryable: !this.calls.size })
    if (this.finish === 'MAX_TOKENS') return 'length'
    if (this.finish !== 'STOP') return 'error'
    return this.calls.size ? 'tool_calls' : 'stop'
  }
}

async function* googleEvents(response: Response, candidate: GoogleCandidate) {
  if (!response.body) throw new Error('Google API stream returned an empty response body')
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  try {
    while (true) {
      const { value, done } = await reader.read()
      buffer += decoder.decode(value, { stream: !done })
      const lines = buffer.split(/\r?\n/)
      if (!done) buffer = lines.pop() ?? ''
      for (const line of lines) {
        const trimmed = line.trim()
        if (!trimmed.startsWith('data:')) continue
        const payload = trimmed.slice(5).trim()
        if (!payload || payload === '[DONE]') continue
        let frame: Record<string, unknown>
        try { frame = JSON.parse(payload) as Record<string, unknown> }
        catch { incompleteToolCall() }
        if (frame?.error) throw new Error('Google 模型返回错误，未完成响应。')
        yield { frame, ...candidate.consume(frame) }
      }
      if (done) break
    }
    candidate.finishReason()
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

export class GoogleAdapter implements LLMAdapter {
  readonly provider = 'google'
  readonly model: string
  private readonly apiKey?: string
  private readonly baseUrl: string
  private readonly extraHeaders?: Record<string, string>

  constructor(model: string, apiKey?: string, baseUrl?: string, extraHeaders?: Record<string, string>, private readonly supportsVision = true) {
    this.model = model
    this.apiKey = apiKey
    this.baseUrl = baseUrl || DEFAULT_GOOGLE_BASE_URL
    this.extraHeaders = extraHeaders
  }

  private buildHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...(this.extraHeaders ?? {}),
    }
    if (this.apiKey && !headers['x-goog-api-key'] && !headers['X-Goog-Api-Key']) {
      headers['x-goog-api-key'] = this.apiKey
    }
    return headers
  }

  private request(messages: Message[], model: string, options?: LLMAdapterOptions) {
    const { systemInstruction, contents } = convertMessagesToGoogle(
      messages,
      this.supportsVision,
      options?.systemPrompt,
      options?.requestContext,
    )
    const disabled = chatToolsDisabled(options?.extraParams)
    const tools = disabled ? undefined : buildGoogleTools(options?.tools)
    // Project only for admission and system diagnostics. Keep image bytes out of text estimates.
    const observation = contents.map(({ role, parts }) => ({ role, content: parts.map(part => {
      if (part.inlineData) return { type: 'image', source: { type: 'base64', media_type: part.inlineData.mimeType, data: part.inlineData.data } }
      return part.text !== undefined ? { type: 'text', text: part.text } : part
    }) }))
    const context = prepareRequestContext(options, { model, messages: observation, tools, system: systemInstruction?.parts }, options?.maxTokens)
    const generationConfig: Record<string, unknown> = {}
    if (typeof options?.temperature === 'number') generationConfig.temperature = options.temperature
    if (typeof context.maxTokens === 'number' && context.maxTokens > 0) generationConfig.maxOutputTokens = context.maxTokens
    const thinkingConfig = buildThinkingConfig(options)
    if (thinkingConfig) {
      const reconciled = { ...thinkingConfig }
      const maxOut = typeof generationConfig.maxOutputTokens === 'number' ? generationConfig.maxOutputTokens : undefined
      if (maxOut !== undefined && typeof reconciled.thinkingBudget === 'number' && reconciled.thinkingBudget > 0 && reconciled.thinkingBudget >= maxOut) {
        const reserve = Math.min(256, Math.max(1, Math.floor(maxOut / 4)))
        const clamped = Math.max(0, maxOut - reserve)
        if (clamped <= 0) {
          delete reconciled.thinkingBudget
          reconciled.includeThoughts = false
        } else {
          reconciled.thinkingBudget = clamped
        }
      }
      generationConfig.thinkingConfig = reconciled
    }

    const body = {
      ...(systemInstruction ? { systemInstruction } : {}), contents, ...(tools ? { tools } : {}),
      ...(Object.keys(generationConfig).length ? { generationConfig } : {}),
    }
    return { body, context, disabled, wire: { protocol: 'google' as const, wireParams: body } }
  }

  private async send(url: string, body: Record<string, unknown>, signal?: AbortSignal) {
    const response = await fetch(url, { method: 'POST', headers: this.buildHeaders(), body: JSON.stringify(body), signal })
    if (!response.ok) {
      const errorText = await response.text().catch(() => '')
      throw Object.assign(new Error(`Google API error (${response.status}): ${errorText || response.statusText}`), { status: response.status })
    }
    return response
  }

  async complete(messages: Message[], options?: LLMAdapterOptions): Promise<LLMResponse> {
    const model = options?.model || this.model
    const url = buildGoogleEndpoint(this.baseUrl, model, false)
    const { body, context, wire, disabled } = this.request(messages, model, options)
    let usage: OpenAIUsageSnapshot | undefined
    return observeRequest(async () => {
      const response = await this.send(url, body, options?.signal)
      const data = await response.json() as Record<string, unknown>
      usage = googleUsage(data)
      const candidate = new GoogleCandidate(disabled)
      const { content, reasoningContent } = candidate.consume(data)
      return { content, ...(reasoningContent ? { reasoningContent } : {}), model,
        finishReason: candidate.finishReason(), ...(candidate.calls.size ? { toolCalls: [...candidate.calls.values()] } : {}),
        promptTokens: 0, completionTokens: 0, ...usage }
    }, context, this.provider, model, () => openAIUsageFromSnapshot(usage), { wire })
  }

  async *stream(messages: Message[], options?: LLMAdapterOptions): AsyncIterable<LLMStreamChunk> {
    const model = options?.model || this.model
    const url = buildGoogleEndpoint(this.baseUrl, model, true)
    const { body, context, wire, disabled } = this.request(messages, model, options)
    const candidate = new GoogleCandidate(disabled)
    let usage: OpenAIUsageSnapshot | undefined
    const observed = await observeStreamRequest(async () => googleEvents(await this.send(url, body, options?.signal), candidate),
      context, this.provider, model, ({ frame }) => {
        usage = googleUsage(frame, usage)
        return openAIUsageFromSnapshot(usage)
      }, () => Boolean(candidate.finish), { wire })
    for await (const { content, reasoningContent } of observed) {
      if (content || reasoningContent) yield { done: false, ...(content ? { content } : {}), ...(reasoningContent ? { reasoningContent } : {}) }
    }
    const finishReason = candidate.finishReason()
    if (candidate.calls.size) yield { done: false, toolCalls: [...candidate.calls.values()].map((call, index) => ({
      ...call, index, args: JSON.stringify(call.args),
    })) }
    yield { done: true, finishReason, ...usage, model }
  }

  countTokens(text: string): number {
    return Math.ceil((text?.length ?? 0) / 4)
  }
}
