import { describe, expect, it } from 'vitest'
import { normalizeWriteFileArgs } from '../../../shared/write-file-args.js'

describe('normalizeWriteFileArgs', () => {
  it('accepts the canonical data payload', () => {
    expect(normalizeWriteFileArgs({ path: 'src/App.tsx', data: 'export {}' })).toEqual({
      ok: true,
      args: { path: 'src/App.tsx', data: 'export {}', usedContentAlias: false },
    })
  })

  it('maps the legacy content payload without exposing undefined', () => {
    expect(normalizeWriteFileArgs({ path: 'src/App.tsx', content: 'export {}' })).toEqual({
      ok: true,
      args: { path: 'src/App.tsx', data: 'export {}', usedContentAlias: true },
    })
  })

  it('rejects missing or undefined payloads before any handler can write', () => {
    for (const args of [{ path: 'src/App.tsx' }, { path: 'src/App.tsx', data: undefined }, { path: 'src/App.tsx', content: undefined }]) {
      expect(normalizeWriteFileArgs(args)).toMatchObject({ ok: false, error: { code: 'WRITE_INVALID_ARGUMENTS' } })
    }
  })

  it('keeps an explicit null payload valid because null is part of the tool schema', () => {
    expect(normalizeWriteFileArgs({ path: 'value.txt', data: null })).toMatchObject({ ok: true, args: { data: null } })
  })

  it.each(['', false, 0])('preserves the canonical falsy value %j instead of replacing it with legacy content', data => {
    expect(normalizeWriteFileArgs({ path: 'value.txt', data, content: 'legacy' })).toMatchObject({
      ok: true, args: { data, usedContentAlias: false },
    })
  })

  it.each([null, [], 'text', { path: ' ' }, { path: 123, data: 'text' }])('rejects malformed arguments %j', args => {
    expect(normalizeWriteFileArgs(args)).toMatchObject({ ok: false, error: { code: 'WRITE_INVALID_ARGUMENTS' } })
  })

  it.each([
    { name: 'truncated expectedHash', args: { path: 'a.txt', data: 'x', expectedHash: `sha256:${'a'.repeat(63)}` }, expectText: 'got 63' },
    { name: 'uppercase expectedHash', args: { path: 'a.txt', data: 'x', expectedHash: `sha256:${'A'.repeat(64)}` }, expectText: 'lowercase' },
    { name: 'expectedHash without prefix', args: { path: 'a.txt', data: 'x', expectedHash: 'a'.repeat(64) }, expectText: 'sha256:' },
    { name: 'truncated copyFrom.expectedHash', args: { path: 'b.txt', copyFrom: { path: 'a.txt', expectedHash: `sha256:${'a'.repeat(63)}` } }, expectText: 'got 63' },
    { name: 'missing copyFrom.expectedHash sentinel', args: { path: 'b.txt', copyFrom: { path: 'a.txt', expectedHash: 'missing' } }, expectText: 'copyFrom.expectedHash' },
    { name: 'unknown copyFrom key', args: { path: 'b.txt', copyFrom: { path: 'a.txt', expectedHash: `sha256:${'a'.repeat(64)}`, extra: 1 } }, expectText: 'extra' },
    { name: 'invalid trailingNewline value', args: { path: 'a.txt', data: 'x', trailingNewline: 'CR' }, expectText: '"CR"' },
  ])('returns specific field diagnostics for $name', ({ args, expectText }) => {
    const result = normalizeWriteFileArgs(args)
    expect(result).toMatchObject({ ok: false, error: { code: 'WRITE_INVALID_ARGUMENTS' } })
    if (!result.ok) expect(result.error.message).toContain(expectText)
  })
})
