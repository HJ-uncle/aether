import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'

vi.mock('@renderer/core/app-context', () => ({
  useApp: () => ({
    engine: { snapshot: { mode: 'local', baseUrl: 'http://127.0.0.1:1234' } },
  }),
}))

import { Markdown } from '../Markdown'

function renderMd(text: string): string {
  return renderToStaticMarkup(createElement(Markdown, { text }))
}

describe('Markdown cross-paragraph reference links and definitions', () => {
  it('resolves reference links when definition is in prefix and usage is in tail', () => {
    const html = renderMd([
      '[a]: https://example.com',
      '',
      '看 [a] 文档',
    ].join('\n'))

    expect(html).toBe('<div class="md"><p>看 <a href="https://example.com">a</a> 文档</p></div>')
  })

  it('resolves reference links when usage is in prefix and definition is in tail', () => {
    const html = renderMd([
      '看 [a] 文档',
      '',
      '[a]: https://example.com',
    ].join('\n'))

    expect(html).toBe('<div class="md"><p>看 <a href="https://example.com">a</a> 文档</p></div>')
  })

  it('resolves cross-paragraph reference images', () => {
    const html = renderMd([
      '[img]: https://example.com/a.png',
      '',
      '![图][img]',
    ].join('\n'))

    expect(html).toContain('md-image-link')
    expect(html).toContain('图')
    expect(html).not.toContain('![图][img]')
    expect(html).not.toContain('[img]:')
  })

  it('resolves reference links when definition is inside a blockquote or list item', () => {
    const inQuote = renderMd([
      '> [a]: https://example.com',
      '',
      '看 [a]',
    ].join('\n'))
    expect(inQuote).toContain('<a href="https://example.com">a</a>')
    expect(inQuote).not.toContain('[a]:')

    const inList = renderMd([
      '- [a]: https://example.com',
      '',
      '看 [a]',
    ].join('\n'))
    expect(inList).toContain('<a href="https://example.com">a</a>')
    expect(inList).not.toContain('[a]:')

    const inOrdered = renderMd([
      '1. [a]: https://example.com',
      '',
      '看 [a]',
    ].join('\n'))
    expect(inOrdered).toContain('<a href="https://example.com">a</a>')
    expect(inOrdered).not.toContain('[a]:')

    const inNested = renderMd([
      '> - [a]: https://example.com',
      '',
      '看 [a]',
    ].join('\n'))
    expect(inNested).toContain('<a href="https://example.com">a</a>')
    expect(inNested).not.toContain('[a]:')
  })

  it('keeps resolving across sequential streaming-like renders', () => {
    const step1 = '[a]: https://example.com\n\n第一段'
    const step2 = `${step1}\n\n第二段 [a]`
    const step3 = `${step2}\n\n第三段`

    expect(renderMd(step1)).toBe('<div class="md"><p>第一段</p></div>')
    expect(renderMd(step2)).toContain('<a href="https://example.com">a</a>')
    expect(renderMd(step3)).toContain('<a href="https://example.com">a</a>')
  })
})
