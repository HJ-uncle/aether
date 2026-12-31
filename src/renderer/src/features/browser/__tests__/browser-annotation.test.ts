import { describe, expect, it } from 'vitest'
import { buildBrowserElementMention, formatBrowserAnnotationForAi } from '../browser-annotation'

describe('P3 Batch 2: Browser element annotation formatting', () => {
  it('formats picked element metadata, styles and comment inside a fenced data block', () => {
    const text = formatBrowserAnnotationForAi({
      pageUrl: 'http://localhost:5173/dashboard',
      pageTitle: '控制台',
      element: {
        selector: 'header.top-nav > button.cta-primary',
        tag: 'button',
        text: '立即发布',
        pageUrl: 'http://localhost:5173/dashboard',
        pageTitle: '控制台',
        rect: { x: 420.4, y: 16.2, width: 96.6, height: 32.1 },
        styles: {
          color: 'rgb(255, 255, 255)',
          fontSize: '13px',
          padding: '6px 12px'
        }
      },
      comment: '把这个按钮右侧间距调小到 8px 并加上加载态图标'
    })
    expect(text).toContain('网页批注：控制台（`http://localhost:5173/dashboard`）')
    expect(text).toContain('selector: header.top-nav > button.cta-primary')
    expect(text).toContain('tag: <button>')
    expect(text).toContain('box: 97x32 @ (420, 16)')
    expect(text).toContain('styles: color: rgb(255, 255, 255); fontSize: 13px; padding: 6px 12px')
    expect(text).toContain('text: 立即发布')
    expect(text).toContain('修改意见：把这个按钮右侧间距调小到 8px 并加上加载态图标')
  })

  it('supports whole-page fallback annotation and rejects empty comments', () => {
    expect(formatBrowserAnnotationForAi({ pageUrl: 'http://localhost:3000', comment: '   ' })).toBe('')
    const pageOnly = formatBrowserAnnotationForAi({
      pageUrl: 'http://localhost:3000/login',
      comment: '整体表单垂直居中偏上，往下移一点'
    })
    expect(pageOnly).toContain('网页批注：`http://localhost:3000/login`')
    expect(pageOnly).not.toContain('```')
    expect(pageOnly).toContain('修改意见：整体表单垂直居中偏上，往下移一点')
  })

  it('builds a compact inline browser element mention chip with snapshot content', () => {
    const withText = buildBrowserElementMention({
      tabId: 'tab-42',
      pageUrl: 'https://github.com/cursor/plugins',
      pageTitle: 'plugins',
      element: {
        selector: 'ol.prc-Breadcrumbs-BreadcrumbsList > li:nth-of-type(2) > a.contextCrumb',
        tag: 'a',
        text: '  plugins  ',
        pageUrl: 'https://github.com/cursor/plugins',
        pageTitle: 'plugins',
        rect: { x: 120.2, y: 80.7, width: 52.4, height: 20.1 },
        styles: { color: 'rgb(88, 166, 255)' }
      }
    })
    expect(withText.source).toBe('browser')
    expect(withText.path).toBe('tab-42')
    expect(withText.displayText).toBe('a "plugins"')
    expect(withText.content).toContain('url: https://github.com/cursor/plugins')
    expect(withText.content).toContain('title: plugins')
    expect(withText.content).toContain('selector: ol.prc-Breadcrumbs-BreadcrumbsList > li:nth-of-type(2) > a.contextCrumb')
    expect(withText.content).toContain('tag: <a>')
    expect(withText.content).toContain('box: 52x20 @ (120, 81)')
    expect(withText.content).toContain('styles: color: rgb(88, 166, 255)')
    expect(withText.content).toContain('text: plugins')

    const withoutText = buildBrowserElementMention({
      tabId: 'tab-42',
      pageUrl: 'http://localhost:3000',
      element: {
        selector: 'header > nav > button.submit-btn',
        tag: 'button',
        pageUrl: 'http://localhost:3000',
        rect: { x: 0, y: 0, width: 0, height: 0 }
      }
    })
    expect(withoutText.displayText).toBe('button.submit-btn')
    expect(withoutText.content).not.toContain('box:')
  })
})
