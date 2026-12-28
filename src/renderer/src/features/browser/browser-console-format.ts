import type { CSSProperties } from 'react'

export interface ConsoleFormatSegment {
  text: string
  style?: CSSProperties
}

export interface ParsedConsoleMessage {
  segments: ConsoleFormatSegment[]
  plainText: string
}

const KNOWN_CSS_PROPS = new Set([
  'color',
  'background',
  'background-color',
  'background-image',
  'background-size',
  'background-position',
  'background-repeat',
  'font',
  'font-weight',
  'font-style',
  'font-size',
  'font-family',
  'font-variant',
  'text-decoration',
  'text-transform',
  'text-shadow',
  'text-align',
  'line-height',
  'letter-spacing',
  'padding',
  'padding-top',
  'padding-right',
  'padding-bottom',
  'padding-left',
  'margin',
  'margin-top',
  'margin-right',
  'margin-bottom',
  'margin-left',
  'border',
  'border-radius',
  'border-color',
  'border-width',
  'border-style',
  'border-top',
  'border-right',
  'border-bottom',
  'border-left',
  'display',
  'opacity',
  'vertical-align',
  'white-space',
  'box-shadow',
  'outline',
  'cursor'
])

const SAFE_COLOR_RE =
  /^(?:#(?:[0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})|rgba?\(\s*[\d.,\s%/]+\)|hsla?\(\s*[\d.,\s%degturnrad]+\)|[a-zA-Z]{3,20})$/
const SAFE_FONT_WEIGHT_RE = /^(?:normal|bold|bolder|lighter|[1-9]00)$/i
const SAFE_FONT_STYLE_RE = /^(?:normal|italic|oblique)$/i
const SAFE_TEXT_DECORATION_RE = /^(?:none|underline|line-through|overline)(?:\s+(?:underline|line-through|overline))*$/i
const SAFE_VALUE_END_RE = /^[a-zA-Z0-9#(),.%+\-/'"_\s:]+$/

function isSafeColor(value: string): boolean {
  const trimmed = value.trim()
  if (!SAFE_COLOR_RE.test(trimmed)) return false
  // Reject values that look like CSS functions other than rgb/rgba/hsl/hsla.
  if (trimmed.includes('(')) return /^(?:rgba?|hsla?)\(/i.test(trimmed)
  return true
}

function applySafeCssDeclaration(style: CSSProperties, prop: string, rawValue: string): void {
  const value = rawValue.replace(/\s*!important\s*$/i, '').trim()
  if (!value) return
  if (prop === 'color' && isSafeColor(value)) {
    style.color = value
  } else if ((prop === 'background-color' || prop === 'background') && isSafeColor(value)) {
    style.backgroundColor = value
  } else if (prop === 'font-weight' && SAFE_FONT_WEIGHT_RE.test(value)) {
    style.fontWeight = value
  } else if (prop === 'font-style' && SAFE_FONT_STYLE_RE.test(value)) {
    style.fontStyle = value
  } else if (prop === 'text-decoration' && SAFE_TEXT_DECORATION_RE.test(value)) {
    style.textDecoration = value
  }
}

function hasAnyStyle(style: CSSProperties): boolean {
  return Object.keys(style).length > 0
}

/**
 * Find the next CSS declaration matching a known property right after whitespace.
 * Stops safely when a declaration value looks like prose instead of CSS syntax.
 */
function matchDeclarationAt(
  text: string,
  start: number
): { prop: string; value: string; hasSemicolon: boolean; end: number } | null {
  let index = start
  while (index < text.length && (text[index] === ' ' || text[index] === '\t')) index++
  const propStart = index
  while (index < text.length && /[a-zA-Z-]/.test(text[index])) index++
  const prop = text.slice(propStart, index).toLowerCase()
  if (!KNOWN_CSS_PROPS.has(prop)) return null
  while (index < text.length && (text[index] === ' ' || text[index] === '\t')) index++
  if (text[index] !== ':') return null
  index++
  while (index < text.length && (text[index] === ' ' || text[index] === '\t')) index++
  const valueStart = index
  while (index < text.length) {
    const ch = text[index]
    if (ch === ';' || ch === '\r' || ch === '\n') break
    // Stop before a new whitespace-delimited known property declaration (no semicolon separator).
    if ((ch === ' ' || ch === '\t') && index > valueStart) {
      const next = peekKnownProp(text, index + 1)
      if (next !== null) break
    }
    index++
  }
  const value = text.slice(valueStart, index).trim()
  if (!value) return null
  const hasSemicolon = text[index] === ';'
  if (!hasSemicolon) {
    // Without an explicit `;`, require the value to be compact CSS syntax (no prose sentences).
    if (!isCompactCssValue(prop, value)) return null
  } else if (!SAFE_VALUE_END_RE.test(value)) {
    return null
  }
  const end = hasSemicolon ? index + 1 : index
  return { prop, value, hasSemicolon, end }
}

function peekKnownProp(text: string, start: number): number | null {
  let index = start
  while (index < text.length && (text[index] === ' ' || text[index] === '\t')) index++
  const propStart = index
  while (index < text.length && /[a-zA-Z-]/.test(text[index])) index++
  const prop = text.slice(propStart, index).toLowerCase()
  if (!KNOWN_CSS_PROPS.has(prop)) return null
  while (index < text.length && (text[index] === ' ' || text[index] === '\t')) index++
  return text[index] === ':' ? index + 1 : null
}

function isCompactCssValue(prop: string, value: string): boolean {
  if (prop === 'color' || prop === 'background-color') return isSafeColor(value)
  if (prop === 'font-weight') return SAFE_FONT_WEIGHT_RE.test(value)
  if (prop === 'font-style') return SAFE_FONT_STYLE_RE.test(value)
  if (prop === 'text-decoration') return SAFE_TEXT_DECORATION_RE.test(value)
  if (value.length > 64) return false
  return SAFE_VALUE_END_RE.test(value) && value.split(/\s+/).length <= 4
}

interface StyleBlockMatch {
  start: number
  end: number
  style: CSSProperties
}

function findNextStyleBlock(text: string, from: number): StyleBlockMatch | null {
  for (let i = from; i < text.length; i++) {
    // Only begin matching at the start of the string or after whitespace.
    if (i > from && text[i - 1] !== ' ' && text[i - 1] !== '\t' && text[i - 1] !== '\n') continue
    const first = matchDeclarationAt(text, i)
    if (!first) continue
    // Walk consecutive declarations separated by `;`.
    const style: CSSProperties = {}
    applySafeCssDeclaration(style, first.prop, first.value)
    let end = first.end
    let expectMore = first.hasSemicolon
    while (expectMore) {
      const next = matchDeclarationAt(text, end)
      if (!next) break
      applySafeCssDeclaration(style, next.prop, next.value)
      end = next.end
      expectMore = next.hasSemicolon
    }
    // Include the single leading separator space right before the style block if present.
    const blockStart = i > from && (text[i - 1] === ' ' || text[i - 1] === '\t') ? i - 1 : i
    return { start: blockStart, end, style }
  }
  return null
}

/**
 * Parse Chromium `console-message` strings containing `%c` format specifiers and
 * space-appended CSS declarations into styled segments using a strict style allowlist.
 * Non-`%c` messages and escaped `%%c` literals are returned unchanged.
 */
export function parseConsoleMessage(message: string): ParsedConsoleMessage {
  if (!message.includes('%c')) {
    return { segments: [{ text: message }], plainText: message }
  }

  // Split template on unescaped `%c` placeholders while preserving `%%` escapes.
  const rawParts: string[] = []
  let buffer = ''
  for (let i = 0; i < message.length; i++) {
    if (message[i] === '%' && i + 1 < message.length) {
      const next = message[i + 1]
      if (next === '%') {
        buffer += '%'
        i++
        continue
      }
      if (next === 'c' && (i === 0 || !/[0-9a-zA-Z]/.test(message[i - 1]))) {
        rawParts.push(buffer)
        buffer = ''
        i++
        continue
      }
    }
    buffer += message[i]
  }
  rawParts.push(buffer)

  const styleSlotCount = rawParts.length - 1
  if (styleSlotCount <= 0) {
    return { segments: [{ text: message }], plainText: message }
  }

  // Locate up to `styleSlotCount` CSS style blocks inside the trailing part(s).
  // Chromium joins `args` with spaces after the formatted string, so all CSS blocks
  // live in the final part (or right after the `%c` heading before body text).
  const matchedStyles: CSSProperties[] = []
  const cleanedTail = rawParts[rawParts.length - 1]
  const removals: Array<{ start: number; end: number }> = []
  let searchFrom = 0
  while (matchedStyles.length < styleSlotCount) {
    const block = findNextStyleBlock(cleanedTail, searchFrom)
    if (!block) break
    matchedStyles.push(block.style)
    removals.push({ start: block.start, end: block.end })
    searchFrom = block.end
  }

  // If no CSS style declarations were matched, return the original text unchanged.
  if (matchedStyles.length === 0) {
    return { segments: [{ text: message }], plainText: message }
  }

  const segments: ConsoleFormatSegment[] = []
  const push = (text: string, style?: CSSProperties): void => {
    if (!text) return
    segments.push(style && hasAnyStyle(style) ? { text, style } : { text })
  }

  // First part precedes the first `%c` placeholder.
  push(rawParts[0])

  // Middle styled parts (all except the final part).
  for (let i = 1; i < rawParts.length - 1; i++) {
    push(rawParts[i], matchedStyles[i - 1])
  }

  // Final part: text before the first removed CSS block belongs to the last `%c`;
  // any remaining text after the last removed CSS block (e.g. Electron warning body) is unstyled.
  const lastStyle = matchedStyles[rawParts.length - 2]
  const firstRemoval = removals[0]
  const lastRemoval = removals[removals.length - 1]
  if (firstRemoval) {
    push(cleanedTail.slice(0, firstRemoval.start), lastStyle)
    const after = cleanedTail.slice(lastRemoval.end)
    if (after) {
      // Avoid double whitespace if both sides of the stripped CSS block had a space.
      const prevEndsWithSpace = segments.length > 0 && /\s$/.test(segments[segments.length - 1].text)
      push(prevEndsWithSpace ? after.replace(/^[ \t]+/, '') : after)
    }
  } else {
    push(cleanedTail, lastStyle)
  }

  const plainText = segments.map((segment) => segment.text).join('')
  return { segments: segments.length ? segments : [{ text: plainText }], plainText }
}
