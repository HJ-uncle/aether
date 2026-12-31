import { describe, expect, it } from 'vitest'
import { compactAgentLabel } from '../SidebarAgentMenu'

describe('compactAgentLabel', () => {
  it('keeps the part after the first whitespace', () => {
    expect(compactAgentLabel('Aether Work')).toBe('Work')
    expect(compactAgentLabel('Aether Code')).toBe('Code')
    expect(compactAgentLabel('  Aether   Code  ')).toBe('Code')
    expect(compactAgentLabel('Team Writing Assistant')).toBe('Writing Assistant')
  })

  it('falls back to the trimmed name when there is no whitespace', () => {
    expect(compactAgentLabel('助手')).toBe('助手')
    expect(compactAgentLabel('  builtin:developer  ')).toBe('builtin:developer')
    expect(compactAgentLabel('')).toBe('')
  })
})
