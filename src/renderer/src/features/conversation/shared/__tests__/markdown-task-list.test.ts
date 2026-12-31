import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { Markdown } from '../Markdown'

function renderMd(text: string): string {
  return renderToStaticMarkup(createElement(Markdown, { text }))
}

describe('Markdown task list rendering (marked v18 checkbox tokens)', () => {
  it('renders tight task lists inline without duplicate [ ] or extra <p> wrappers', () => {
    const html = renderMd([
      '- [ ] 多次打开复用现有本机文档服务。',
      '- [ ] `npm run docs:check`',
      '- [x] 已完成事项',
    ].join('\n'))

    expect(html).toContain('<li class="md-task"><input type="checkbox" disabled="" readOnly=""/>多次打开复用现有本机文档服务。</li>')
    expect(html).toContain('<li class="md-task"><input type="checkbox" disabled="" readOnly=""/><code class="md-inline-code">npm run docs:check</code></li>')
    expect(html).toContain('<li class="md-task"><input type="checkbox" disabled="" readOnly="" checked=""/>已完成事项</li>')
    expect(html).not.toContain('[ ]')
    expect(html).not.toContain('[x]')
    expect(html).not.toContain('<p>')
  })

  it('renders loose task lists without duplicate [ ] markers and places the first <p> right after the checkbox', () => {
    const html = renderMd([
      '> - [ ] 第一项',
      '>',
      '> - [x] 第二项',
    ].join('\n'))

    expect(html).toContain('<li class="md-task"><input type="checkbox" disabled="" readOnly=""/><p>第一项</p></li>')
    expect(html).toContain('<li class="md-task"><input type="checkbox" disabled="" readOnly="" checked=""/><p>第二项</p></li>')
    expect(html).not.toContain('[ ]')
    expect(html).not.toContain('[x]')
  })

  it('renders blank-line-separated top-level task items cleanly without duplicate markers', () => {
    const html = renderMd([
      '- [ ] 第一项',
      '',
      '- [x] 第二项',
    ].join('\n'))

    expect(html).toContain('<li class="md-task"><input type="checkbox" disabled="" readOnly=""/>第一项</li>')
    expect(html).toContain('<li class="md-task"><input type="checkbox" disabled="" readOnly="" checked=""/>第二项</li>')
    expect(html).not.toContain('[ ]')
    expect(html).not.toContain('[x]')
  })

  it('preserves additional paragraphs in loose multi-paragraph task items', () => {
    const html = renderMd([
      '- [ ] 第一段',
      '',
      '  第二段',
      '',
      '- [x] 下一项',
    ].join('\n'))

    expect(html).toContain('<li class="md-task"><input type="checkbox" disabled="" readOnly=""/><p>第一段</p><p>第二段</p></li>')
    expect(html).toContain('<li class="md-task"><input type="checkbox" disabled="" readOnly="" checked=""/>下一项</li>')
    expect(html).not.toContain('[ ]')
    expect(html).not.toContain('[x]')
  })

  it('keeps parent text inline and preserves nested task lists', () => {
    const html = renderMd([
      '- [ ] 父级任务',
      '  - [x] 子任务',
    ].join('\n'))

    expect(html).toContain(
      '<li class="md-task"><input type="checkbox" disabled="" readOnly=""/>父级任务<ul>' +
      '<li class="md-task"><input type="checkbox" disabled="" readOnly="" checked=""/>子任务</li>' +
      '</ul></li>'
    )
    expect(html).not.toContain('[ ]')
    expect(html).not.toContain('[x]')
  })

  it('handles ordered task lists and preserves literal [ ] inside item text', () => {
    const html = renderMd([
      '1. [ ] 有序任务',
      '2. [x] 保留正文里的 [ ] 字面量',
      '',
      '- 普通项包含 [ ] 字面量',
    ].join('\n'))

    expect(html).toContain('<li class="md-task"><input type="checkbox" disabled="" readOnly=""/>有序任务</li>')
    expect(html).toContain('<li class="md-task"><input type="checkbox" disabled="" readOnly="" checked=""/>保留正文里的 [ ] 字面量</li>')
    expect(html).toContain('<li>普通项包含 [ ] 字面量</li>')
  })
})

describe('Markdown def token suppression and inline HTML plain-text behavior', () => {
  it('omits top-level and blockquote reference link definitions', () => {
    const topLevel = renderMd([
      '[foo]: https://example.com "title"',
      '',
      '正文内容',
    ].join('\n'))
    expect(topLevel).toBe('<div class="md"><p>正文内容</p></div>')

    const quoted = renderMd([
      '> [foo]: https://example.com',
      '> 引用正文',
    ].join('\n'))
    expect(quoted).toBe('<div class="md"><blockquote><p>引用正文</p></blockquote></div>')
  })

  it('skips leading def tokens in tight list items so item text stays inline', () => {
    const html = renderMd([
      '- [foo]: https://example.com',
      '  列表正文',
      '  - 子项',
    ].join('\n'))

    expect(html).toBe('<div class="md"><ul><li>列表正文<ul><li>子项</li></ul></li></ul></div>')
  })

  it('keeps inline html tags rendered as plain text', () => {
    const html = renderMd('前文 <b>粗体</b> 后文')
    expect(html).toBe('<div class="md"><p>前文 &lt;b&gt;粗体&lt;/b&gt; 后文</p></div>')
  })
})
