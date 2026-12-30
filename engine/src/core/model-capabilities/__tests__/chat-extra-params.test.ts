import { describe, expect, it } from 'vitest'
import { resolveCapabilities } from '../index.js'
import { applyChatExtraParams, parseCapabilityOverridePatch } from '../overrides.js'

describe('tool routing belongs to model capabilities, not chat extra parameters', () => {
  it.each(['tool_choice', 'ToolChoice', 'tool_choice.type', 'functions', 'function_call', 'toolConfig',
    'tools[0].name', 'function_calling_config', 'parallel_tool_calls', 'allowed_tools'])('rejects %s before saving', key => {
    expect(() => parseCapabilityOverridePatch({ extraParams: { [key]: 'none' } })).toThrow(/reserved key/)
  })

  it.each([{ tool_choice: 'none' }, { tool_choice: { type: 'none' } }, { FUNCTION_CALL: 'NONE' },
    { ToolChoice: { type: ' NoNe ' } }, { tool_choice: 'auto', FunctionCall: 'none' }])('preserves a saved opt-out: %j', extraParams => {
    const caps = resolveCapabilities({ model: 'gpt-4o', dbOverrides: { toolCalling: true, extraParams } })
    expect(caps).toMatchObject({ toolCalling: false, parallelTools: false })
    const target = { tools: [{ type: 'function' }], tool_choice: 'auto', stream: true }
    applyChatExtraParams(target, { ...extraParams, top_p: 0.8 })
    expect(target).toEqual({ stream: true, top_p: 0.8 })
  })

  it('ignores the old default without overriding model, credentials or tool declarations', () => {
    const target = { model: 'original', tools: [{}], tool_choice: 'none' }
    applyChatExtraParams(target, { model: 'changed', api_key: 'secret', tool_choice: 'auto', temperature: 0 })
    expect(target).toEqual({ model: 'original', tools: [{}], tool_choice: 'none', temperature: 0 })
    expect(resolveCapabilities({ model: 'gpt-4o', overrides: { toolCalling: false, extraParams: { tool_choice: 'auto' } } }).toolCalling).toBe(false)
  })

  it.each([{ TOOL_CHOICE: { type: ' AuTo ' } }, { functionCall: 'AUTO' }])('allows only unconstrained defaults: %j', extraParams => {
    const target = { tool_choice: 'none' }
    applyChatExtraParams(target, extraParams)
    expect(target).toEqual({ tool_choice: 'none' })
  })

  it.each([{ tool_choice: { type: 'auto', disable_parallel_tool_use: true } },
    { TOOLCHOICE: { type: 'AUTO', allowed_tools: [] } }, { functionCall: { type: 'auto', name: 'specific' } }])(
    'does not drop additional tool restrictions: %j', extraParams => {
      const target = { tools: [{}] }
      expect(() => applyChatExtraParams(target, { temperature: 0, ...extraParams }))
        .toThrow(expect.objectContaining({ code: 'INVALID_TOOL_ROUTING', retryable: false }))
      expect(target).toEqual({ tools: [{}] })
    })

  it('rejects ambiguous historical routing before any partial override', () => {
    const target = { tool_choice: 'auto' }
    expect(() => applyChatExtraParams(target, { top_p: 0.8, tool_choice: { type: 'function', name: 'not-for-logs' } }))
      .toThrow(/extraParams.*工具调用/)
    expect(target).toEqual({ tool_choice: 'auto' })
  })
})
