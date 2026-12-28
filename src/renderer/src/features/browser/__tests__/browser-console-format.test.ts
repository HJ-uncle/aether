import { describe, expect, it } from 'vitest'
import { parseConsoleMessage } from '../browser-console-format'

describe('browser console %c format parsing', () => {
  it('leaves ordinary messages and escaped %%c literals untouched', () => {
    const plain = parseConsoleMessage('普通日志 color:red')
    expect(plain.plainText).toBe('普通日志 color:red')
    expect(plain.segments).toEqual([{ text: '普通日志 color:red' }])

    const escaped = parseConsoleMessage('%%cNotAStyle color:red')
    expect(escaped.plainText).toBe('%%cNotAStyle color:red')
    expect(escaped.segments).toEqual([{ text: '%%cNotAStyle color:red' }])
  })

  it('strips %c and trailing CSS color declaration while keeping safe color styling', () => {
    const parsed = parseConsoleMessage('%c百度2027校园招聘简历投递：https://talent.baidu.com/jobs/list color:red')
    expect(parsed.plainText).toBe('百度2027校园招聘简历投递：https://talent.baidu.com/jobs/list')
    expect(parsed.segments).toEqual([
      {
        text: '百度2027校园招聘简历投递：https://talent.baidu.com/jobs/list',
        style: { color: 'red' }
      }
    ])
  })

  it('handles inline Electron security warning CSS blocks followed by unstyled body text', () => {
    const parsed = parseConsoleMessage(
      '%cElectron Security Warning (Insecure Content-Security-Policy) font-weight: bold; This renderer process has either no Content Security Policy set.'
    )
    expect(parsed.plainText).toBe(
      'Electron Security Warning (Insecure Content-Security-Policy) This renderer process has either no Content Security Policy set.'
    )
    expect(parsed.segments).toEqual([
      {
        text: 'Electron Security Warning (Insecure Content-Security-Policy)',
        style: { fontWeight: 'bold' }
      },
      {
        text: ' This renderer process has either no Content Security Policy set.'
      }
    ])
  })

  it('parses multiple %c segments and blocks unsafe CSS properties', () => {
    const multi = parseConsoleMessage('%cPASS %capp.test.ts color: #fff; background: #16a34a; padding: 2px 4px color: #16a34a')
    expect(multi.plainText).toBe('PASS app.test.ts')
    expect(multi.segments).toEqual([
      { text: 'PASS ', style: { color: '#fff', backgroundColor: '#16a34a' } },
      { text: 'app.test.ts', style: { color: '#16a34a' } }
    ])

    const unsafe = parseConsoleMessage(
      '%cAlert background-image: url(javascript:alert(1)); font-size: 999px; color: rgb(220, 38, 38)'
    )
    expect(unsafe.plainText).toBe('Alert')
    expect(unsafe.segments).toEqual([{ text: 'Alert', style: { color: 'rgb(220, 38, 38)' } }])
  })
})
