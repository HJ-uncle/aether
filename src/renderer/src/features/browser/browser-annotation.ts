import type { BrowserPickedElement } from '@shared/browser-api'
import { dispatchComposerQuote } from '@renderer/features/git/git-review'
import { t } from '@renderer/core/i18n'
import type { Mention } from '../conversation/shared/mention-context'

export interface BrowserElementMentionInput {
  tabId: string
  pageUrl: string
  pageTitle?: string
  element: BrowserPickedElement
}

function compactElementLabel(element: BrowserPickedElement): string {
  const tag = element.tag.trim().toLowerCase() || 'element'
  const text = element.text?.replace(/\s+/g, ' ').trim()
  if (text) {
    const shortText = text.length > 24 ? `${text.slice(0, 24)}…` : text
    return `${tag} "${shortText}"`
  }
  const leaf = element.selector.split('>').pop()?.trim() || element.selector.trim()
  const shortLeaf = leaf.length > 28 ? `${leaf.slice(0, 28)}…` : leaf
  return shortLeaf || tag
}

/**
 * Build an inline browser reference chip for the AI composer so users can place,
 * edit or remove the picked element directly in their prompt instead of typing
 * inside a separate browser annotation bar.
 */
export function buildBrowserElementMention(input: BrowserElementMentionInput): Mention {
  const { element } = input
  const url = input.pageUrl.trim() || t('browser.annotation.currentPage')
  const title = input.pageTitle?.trim()
  const lines: string[] = [`url: ${url}`]
  if (title) lines.push(`title: ${title}`)
  lines.push(`selector: ${element.selector}`, `tag: <${element.tag}>`)
  if (element.rect.width > 0 || element.rect.height > 0) {
    lines.push(`box: ${Math.round(element.rect.width)}x${Math.round(element.rect.height)} @ (${Math.round(element.rect.x)}, ${Math.round(element.rect.y)})`)
  }
  if (element.styles) {
    const stylePairs = Object.entries(element.styles)
      .filter(([, value]) => typeof value === 'string' && value.trim().length > 0)
      .map(([key, value]) => `${key}: ${value}`)
    if (stylePairs.length) lines.push(`styles: ${stylePairs.join('; ')}`)
  }
  if (element.text?.trim()) {
    lines.push(`text: ${element.text.trim().slice(0, 200)}`)
  }
  return {
    source: 'browser',
    path: input.tabId,
    displayText: compactElementLabel(element),
    // Page titles, URLs, selectors and text are untrusted web data.
    content: lines.join('\n')
  }
}

export interface BrowserAnnotationInput {
  pageUrl: string
  pageTitle?: string
  element?: BrowserPickedElement | null
  comment: string
}

/**
 * Format a web page / element annotation into concise Markdown for the active AI conversation.
 * Page URLs, titles, selectors and element text are untrusted web content and stay fenced as data.
 */
export function formatBrowserAnnotationForAi(input: BrowserAnnotationInput): string {
  const comment = input.comment.trim()
  if (!comment) return ''
  const title = input.pageTitle?.trim()
  const url = input.pageUrl.trim() || t('browser.annotation.currentPage')
  const lines: string[] = [
    title
      ? t('browser.annotation.headerWithTitle', { title, url })
      : t('browser.annotation.header', { url })
  ]
  if (input.element) {
    const el = input.element
    const meta: string[] = [`selector: ${el.selector}`, `tag: <${el.tag}>`]
    if (el.rect.width > 0 || el.rect.height > 0) {
      meta.push(`box: ${Math.round(el.rect.width)}x${Math.round(el.rect.height)} @ (${Math.round(el.rect.x)}, ${Math.round(el.rect.y)})`)
    }
    if (el.styles) {
      const stylePairs = Object.entries(el.styles)
        .filter(([, value]) => typeof value === 'string' && value.trim().length > 0)
        .map(([key, value]) => `${key}: ${value}`)
      if (stylePairs.length) meta.push(`styles: ${stylePairs.join('; ')}`)
    }
    if (el.text?.trim()) {
      meta.push(`text: ${el.text.trim().slice(0, 200)}`)
    }
    lines.push('```text')
    lines.push(...meta)
    lines.push('```')
  }
  lines.push(t('browser.annotation.comment', { comment }))
  return lines.join('\n')
}

export function sendBrowserAnnotationToAi(input: BrowserAnnotationInput): boolean {
  const formatted = formatBrowserAnnotationForAi(input)
  if (!formatted) return false
  return dispatchComposerQuote(formatted)
}
