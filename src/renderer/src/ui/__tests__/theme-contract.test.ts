import { readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { expect, it } from 'vitest'
import { PLUGIN_UI_THEME_TOKENS } from '@shared/plugin-ui'

const root = resolve(__dirname, '../..')
const read = (path: string) => readFileSync(join(root, path), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')

it('renderer CSS and inline styles reference declared variables, including fallback branches', () => {
  const names = new Set<string>()
  const references = new Map<string, Set<string>>()
  for (const file of readdirSync(root, { recursive: true, encoding: 'utf8' })) {
    if (!/\.(css|tsx?)$/.test(file) || /\.test\.tsx?$/.test(file)) continue
    const source = read(file)
    // Inline style objects and setProperty supply some per-element variables at runtime.
    if (file.endsWith('.css')) {
      for (const [, name] of source.matchAll(/(--[\w-]+)\s*:/g)) names.add(name)
    } else {
      for (const [, name] of source.matchAll(/setProperty\(\s*['"](--[\w-]+)['"]\s*,/g)) names.add(name)
      for (const [, name] of source.matchAll(/['"](--[\w-]+)['"]\s*:/g)) {
        if (!PLUGIN_UI_THEME_TOKENS.some(token => token === name)) names.add(name)
      }
    }
    for (const [, name] of source.matchAll(/var\(\s*(--[\w-]+)\s*(?=[,)])/g)) {
      if (name === '--vscode-editor-background' && file.endsWith('components.css')) continue // Monaco
      if (file.endsWith('webview-document.ts') && PLUGIN_UI_THEME_TOKENS.some(token => token === name)) continue
      if (!references.has(name)) references.set(name, new Set())
      references.get(name)!.add(file)
    }
  }
  expect(references.has('--fg-muted')).toBe(true)
  const missing = [...references].filter(([name]) => !names.has(name))
  expect(missing.map(([name, files]) => `${name}: ${[...files].join(', ')}`)).toEqual([])
})

it('both themes keep secondary text readable on opaque app surfaces and actions', () => {
  const css = read('assets/tokens.css')
  const luminance = (hex: string) => {
    const [r, g, b] = hex.match(/../g)!.map(pair => {
      const x = parseInt(pair, 16) / 255
      return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4
    })
    return r * 0.2126 + g * 0.7152 + b * 0.0722
  }
  for (const theme of ['dark', 'light']) {
    const block = css.split(`[data-appearance='${theme}'] {`)[1].split('}')[0]
    const values = new Map([...block.matchAll(/--([\w-]+):\s*#([\da-f]{6});/gi)].map(([, name, hex]) => [name, luminance(hex)]))
    const check = (fg: string, bg: string) => {
      const a = values.get(fg)!, b = values.get(bg)!
      expect((Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05), `${theme}: ${fg} / ${bg}`).toBeGreaterThanOrEqual(4.5)
    }
    for (const surface of ['app', 'surface', 'elevated', 'input', 'panel', 'sidebar', 'activity']) {
      for (const text of ['fg', 'fg-strong', 'fg-muted', 'fg-faint']) check(text, `bg-${surface}`)
    }
    for (const bg of ['danger', 'danger-hover', 'danger-active']) check('danger-contrast', bg)
    check('warn-action-fg', 'warn-action-bg')
  }
})
