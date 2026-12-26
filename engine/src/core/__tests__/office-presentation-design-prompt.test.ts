import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { buildOfficeExecutionPrompt } from '../office-prompt.js'

describe('PPT visual review capability routing', () => {
  const registry = (...names: string[]) => ({ has: (name: string) => names.includes(name) })

  it('requires actual per-page rendering with a consistent file version when available', () => {
    const prompt = buildOfficeExecutionPrompt('general', registry('office_document', 'workbench_render'), [], { text: '制作 PPT' })
    expect(prompt).toContain('workbench_render')
    expect(prompt).toContain('pageCount')
    expect(prompt).toMatch(/expectedHash/)
    expect(prompt).toMatch(/截图|验收/)
    expect(prompt).toMatch(/未连接|渲染失败|非视觉/)
    expect(prompt).not.toContain('当前未提供幻灯片画面工具')
  })

  it('reports incomplete visual review without advertising an unavailable renderer', () => {
    const prompt = buildOfficeExecutionPrompt('general', registry('office_document'), [], { text: '修改 deck.pptx' })
    expect(prompt).not.toContain('workbench_render')
    expect(prompt).toMatch(/视觉.*未完成|未完成.*验收/)
    expect(prompt).toMatch(/逐页|实际检查|代替/)
  })

  it.each(['general', 'code'])('keeps %s read-only Office routing free of generation instructions', profile => {
    const prompt = buildOfficeExecutionPrompt(profile, registry('office_inspect', 'workbench_render'), [])
    expect(prompt).toContain('office_inspect({path})')
    expect(prompt).not.toContain('Office delivery')
    expect(prompt).not.toContain('office_document')
    expect(prompt).not.toContain('workbench_render')
  })

  it('makes visual expression part of the production review instead of accepting screenshots alone', () => {
    const prompt = buildOfficeExecutionPrompt('general', registry('office_document', 'workbench_render'), [])
    expect(prompt).toMatch(/真实画面|已有/)
    expect(prompt).toMatch(/文件清单|测试脚本|命令/)
    expect(prompt).toMatch(/逐页|全篇|视觉表达/)
    expect(prompt).toMatch(/溢出/)
  })

  it('registers the confirmed file directly and copies real bytes only when a move is required', () => {
    const prompt = buildOfficeExecutionPrompt('general', registry('office_document', 'write_file', 'deliver_files'), [])
    expect(prompt).toContain('deliver_files')
    expect(prompt).toMatch(/原路径|直接.*登记/)
    expect(prompt).toMatch(/交付目录/)
    expect(prompt).toMatch(/presentation|workbook|markdown/)
    expect(prompt).toMatch(/重发/)
    expect(prompt).toContain('write_file.copyFrom')
    expect(prompt).toContain('expectedHash')
    expect(prompt).toMatch(/最新.*回执|源版本/)
    expect(prompt).toMatch(/hash|核对/)
    const withoutCopyTool = buildOfficeExecutionPrompt('general', registry('office_document'), [])
    expect(withoutCopyTool).not.toContain('write_file.copyFrom')
    expect(withoutCopyTool).not.toContain('直接deliver_files登记')
  })

  it('loads one content-driven design guide with contextual assets and composition review', () => {
    const guide = readFileSync(new URL('../../skills/builtin/aether-office/references/presentations-pdf.md', import.meta.url), 'utf8')
    expect(guide).toMatch(/固定模板/)
    expect(guide).toMatch(/封面/)
    expect(guide).toMatch(/真实.*图/)
    expect(guide).toMatch(/纯文字封面|主视觉|硬塞/)
    expect(guide).toMatch(/已有.*截图|复用/)
    expect(guide).toMatch(/README|启动配置/)
    expect(guide).toMatch(/全项目测试|备选/)
    expect(guide).toMatch(/溢出/)
    expect(guide).toMatch(/极简留白|留白/)
    expect(guide).toMatch(/图文比例|填满/)
    expect(guide).toMatch(/单页|全篇|节奏/)
    expect(guide).toMatch(/原生文本/)
    expect(guide).toContain('presentation.theme')
    expect(guide).toMatch(/12pt/)
    expect(guide).toMatch(/18[–-]24pt/)
    expect(guide).not.toMatch(/至少\s*\d+\s*[%％].*(?:图片|图表)/)
  })
})
