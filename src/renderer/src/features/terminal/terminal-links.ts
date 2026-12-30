import type { IBufferLine, IBufferRange, IDisposable, ILink, Terminal } from '@xterm/xterm'
import { toast } from '@renderer/core/toast'
import { t } from '@renderer/core/i18n'
import { ipcErrorMessage } from '@renderer/core/ipc-error'
import { isRemoteEngine } from '@renderer/core/engine/source'
import { captureSessionFileTarget, openInSystem, stat } from '@renderer/core/workspace/fs-client'
import { openFileFromChat } from '@renderer/features/conversation/shared/open-file'

export interface TerminalLinkContext {
  cwd?: string
  workspaceRoot?: string | null
  sessionId?: string
}

export type TerminalParsedLink =
  | {
      kind: 'url'
      text: string
      url: string
      startIndex: number
      endIndex: number
    }
  | {
      kind: 'file'
      text: string
      path: string
      line?: number
      column?: number
      startIndex: number
      endIndex: number
    }

const MAX_WRAPPED_LINES = 16
const URL_REGEX = /\bhttps?:\/\/[^\s<>"'`{}\\|^]+/gi
const FILE_URL_REGEX = /\bfile:\/\/\/[^\s<>"'`{}\\|^]+/gi

/** 常见代码/文本/配置后缀（用于识别无路径分隔符的裸文件名，如 package.json:10、README.md） */
const KNOWN_FILE_EXT = new Set([
  'ts', 'tsx', 'mts', 'cts', 'js', 'jsx', 'mjs', 'cjs', 'json', 'jsonc', 'css', 'scss', 'less',
  'html', 'htm', 'xml', 'svg', 'md', 'mdx', 'txt', 'yml', 'yaml', 'toml', 'ini', 'env', 'lock',
  'py', 'rs', 'go', 'java', 'kt', 'c', 'h', 'cpp', 'hpp', 'cc', 'cs', 'rb', 'php', 'sh', 'bash',
  'zsh', 'ps1', 'bat', 'cmd', 'sql', 'vue', 'svelte', 'astro', 'graphql', 'gql', 'proto', 'log',
  'csv', 'tsv', 'pdf', 'png', 'jpg', 'jpeg', 'webp', 'gif'
])

/** 匹配：Windows 盘符路径 / POSIX 绝对路径 / 显式相对路径 / 含路径分隔符或已知后缀的相对路径，带可选 :line[:col] 或 (line[,col]) */
const FILE_LINK_REGEX =
  /(?:[A-Za-z]:[\\/][^\s"'`<>|*?()\[\]{},;]+|(?<![A-Za-z0-9_.:/-])(?:\.{1,2}[\\/]|\/)[A-Za-z0-9_.\-@\\/]+|(?<![A-Za-z0-9_.:/@-])(?:[A-Za-z0-9_.\-@]+[\\/])+[A-Za-z0-9_.\-@]+(?:\.[A-Za-z0-9_-]+)?|(?<![A-Za-z0-9_.:/@-])[A-Za-z0-9_\-]+\.[A-Za-z0-9]{1,8})(?::\d+(?::\d+)?|\(\d+(?:,\s*\d+)?\))?/g

/** 按配对平衡规则剥离 URL 末尾多余标点与未闭合的右括号（对齐 VS Code 链接裁剪体验） */
export function trimUrlCandidate(raw: string): string {
  let text = raw
  while (text.length > 0) {
    const last = text[text.length - 1]
    if (/[.,;:!?'"`]/.test(last)) {
      text = text.slice(0, -1)
      continue
    }
    if (last === ')' || last === ']' || last === '}') {
      const open = last === ')' ? '(' : last === ']' ? '[' : '{'
      let balance = 0
      for (const ch of text) {
        if (ch === open) balance++
        else if (ch === last) balance--
      }
      if (balance < 0) {
        text = text.slice(0, -1)
        continue
      }
    }
    break
  }
  return text
}

/** 剥离文件路径候选串末尾的多余标点（不伤及 (line,col) 与 :line:col 后缀） */
function trimFileCandidate(raw: string): string {
  let text = raw
  while (text.length > 0) {
    const last = text[text.length - 1]
    if (/[.,;:!?'"`>]/.test(last)) {
      text = text.slice(0, -1)
      continue
    }
    break
  }
  return text
}

function parseLineColumnSuffix(raw: string): { path: string; line?: number; column?: number } {
  const colonMatch = /:(\d+)(?::(\d+))?$/.exec(raw)
  if (colonMatch) {
    return {
      path: raw.slice(0, colonMatch.index),
      line: Number(colonMatch[1]),
      column: colonMatch[2] ? Number(colonMatch[2]) : undefined
    }
  }
  const parenMatch = /\((\d+)(?:,\s*(\d+))?\)$/.exec(raw)
  if (parenMatch) {
    return {
      path: raw.slice(0, parenMatch.index),
      line: Number(parenMatch[1]),
      column: parenMatch[2] ? Number(parenMatch[2]) : undefined
    }
  }
  return { path: raw }
}

function isLikelyFilePath(filePath: string, hasLineOrCol: boolean): boolean {
  if (!filePath || filePath.length < 2) return false
  // 排除纯版本号（v1.2.3 / 1.2.3）与纯数字
  if (/^v?\d+(?:\.\d+)+$/i.test(filePath)) return false
  // 排除类似 http: / https: / mailto: 等协议残留
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(filePath)) return false
  // Windows 绝对路径或显式相对路径直接放行
  if (/^[A-Za-z]:[\\/]/.test(filePath) || /^\.{1,2}[\\/]/.test(filePath)) {
    return !/[\\/.]$/.test(filePath)
  }
  // POSIX 绝对路径：至少两段且非纯斜杠（如 /Users/a/b.ts 或 /etc/hosts）
  if (filePath.startsWith('/')) {
    const segments = filePath.split('/').filter(Boolean)
    if (segments.length < 2) return false
    // 排除常见 HTTP API 路径干扰，除非带有行号或文件后缀
    const lastSeg = segments[segments.length - 1]
    return hasLineOrCol || lastSeg.includes('.')
  }
  // 含路径分隔符的相对路径（如 src/app.ts 或 engine\src\index.ts）
  if (/[\\/]/.test(filePath)) {
    const normalized = filePath.replace(/\\/g, '/')
    if (normalized.endsWith('/')) return false
    const segments = normalized.split('/').filter(Boolean)
    if (segments.length < 2) return false
    const last = segments[segments.length - 1]
    // 排除纯数字分数（如 10/10、3/4）或日期（2026/12/28）
    if (segments.every((seg) => /^\d+$/.test(seg))) return false
    if (hasLineOrCol) return true
    if (last.includes('.')) return true
    return /^(?:Makefile|Dockerfile|LICENSE|README|Procfile|Jenkinsfile|Vagrantfile)$/i.test(last)
  }
  // 裸文件名（无目录分隔符）：要求是常见代码/文本后缀，避免把 console.log / a.b / foo.bar 当成文件
  const dot = filePath.lastIndexOf('.')
  if (dot <= 0 || dot === filePath.length - 1) return false
  const ext = filePath.slice(dot + 1).toLowerCase()
  if (!KNOWN_FILE_EXT.has(ext)) return false
  // 对于如 console.log 这类高度常见的方法调用，没有行号时不作为裸文件链接误报
  if (!hasLineOrCol && ext === 'log' && /^(?:console|logger|debug|info|warn|error)$/i.test(filePath.slice(0, dot))) {
    return false
  }
  return true
}

function fileUrlToLocalPath(fileUrl: string): { path: string; line?: number; column?: number } | null {
  const { path: cleanUrl, line, column } = parseLineColumnSuffix(fileUrl)
  try {
    const parsed = new URL(cleanUrl)
    if (parsed.protocol !== 'file:') return null
    let pathname = decodeURIComponent(parsed.pathname)
    // Windows: file:///D:/dev/aether/foo.ts -> D:/dev/aether/foo.ts
    if (/^\/[A-Za-z]:\//.test(pathname)) pathname = pathname.slice(1)
    if (!pathname) return null
    return { path: pathname, line, column }
  } catch {
    return null
  }
}

/** 从单条（可能由多物理行折行拼成的）逻辑文本中识别所有 HTTP(S) URL 与本地文件路径链接。 */
export function detectTerminalLinks(text: string): TerminalParsedLink[] {
  if (!text) return []
  const links: TerminalParsedLink[] = []
  const occupied: Array<{ start: number; end: number }> = []

  const overlaps = (start: number, end: number): boolean =>
    occupied.some((range) => start < range.end && end > range.start)

  // 1. HTTP(S) URL（优先级最高）
  URL_REGEX.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = URL_REGEX.exec(text)) !== null) {
    const trimmed = trimUrlCandidate(match[0])
    if (!trimmed) continue
    try {
      const parsed = new URL(trimmed)
      if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname) continue
    } catch {
      continue
    }
    const startIndex = match.index
    const endIndex = startIndex + trimmed.length
    occupied.push({ start: startIndex, end: endIndex })
    links.push({ kind: 'url', text: trimmed, url: trimmed, startIndex, endIndex })
  }

  // 2. file:/// URL（转本地文件在编辑器打开）
  FILE_URL_REGEX.lastIndex = 0
  while ((match = FILE_URL_REGEX.exec(text)) !== null) {
    const trimmed = trimUrlCandidate(match[0])
    const startIndex = match.index
    const endIndex = startIndex + trimmed.length
    if (!trimmed || overlaps(startIndex, endIndex)) continue
    const local = fileUrlToLocalPath(trimmed)
    if (!local) continue
    occupied.push({ start: startIndex, end: endIndex })
    links.push({
      kind: 'file',
      text: trimmed,
      path: local.path,
      line: local.line,
      column: local.column,
      startIndex,
      endIndex
    })
  }

  // 3. 本地文件路径（支持 Windows/POSIX 绝对路径、相对路径、:line:col 与 (line,col)）
  FILE_LINK_REGEX.lastIndex = 0
  while ((match = FILE_LINK_REGEX.exec(text)) !== null) {
    const trimmed = trimFileCandidate(match[0])
    const startIndex = match.index
    const endIndex = startIndex + trimmed.length
    if (!trimmed || overlaps(startIndex, endIndex)) continue
    const parsed = parseLineColumnSuffix(trimmed)
    const hasLineOrCol = parsed.line !== undefined
    if (!isLikelyFilePath(parsed.path, hasLineOrCol)) continue
    occupied.push({ start: startIndex, end: endIndex })
    links.push({
      kind: 'file',
      text: trimmed,
      path: parsed.path,
      line: parsed.line,
      column: parsed.column,
      startIndex,
      endIndex
    })
  }

  links.sort((a, b) => a.startIndex - b.startIndex)
  return links
}

/** 规范化拼接终端相对路径（支持 Windows 盘符与 POSIX 路径，处理 `.` / `..`）。 */
export function resolveTerminalFilePath(rawPath: string, baseDir?: string | null): string {
  const cleaned = rawPath.trim()
  if (/^[A-Za-z]:[\\/]/.test(cleaned) || cleaned.startsWith('/')) {
    return normalizeSegments(cleaned)
  }
  if (!baseDir) return cleaned
  const base = baseDir.replace(/[\\/]+$/, '')
  const sep = base.includes('\\') && !base.includes('/') ? '\\' : '/'
  return normalizeSegments(`${base}${sep}${cleaned}`)
}

function normalizeSegments(input: string): string {
  const isWin = /^[A-Za-z]:[\\/]/.test(input)
  const replaced = input.replace(/\\/g, '/')
  let prefix = ''
  let rest = replaced
  if (isWin) {
    prefix = replaced.slice(0, 2) + '/'
    rest = replaced.slice(3)
  } else if (replaced.startsWith('/')) {
    prefix = '/'
    rest = replaced.slice(1)
  }
  const stack: string[] = []
  for (const part of rest.split('/')) {
    if (!part || part === '.') continue
    if (part === '..') {
      if (stack.length > 0 && stack[stack.length - 1] !== '..') stack.pop()
      else if (!prefix) stack.push('..')
      continue
    }
    stack.push(part)
  }
  const joined = prefix + stack.join('/')
  return isWin ? joined.replace(/\//g, '\\') : joined
}

/** 忽略路径分隔符、尾部斜杠及 Windows 盘符大小写，比较两个本地路径是否指向同一位置。 */
export function isSameLocalPath(a?: string | null, b?: string | null): boolean {
  if (!a || !b) return false
  const norm = (value: string): string => {
    const slash = normalizeSegments(value).replace(/\\/g, '/').replace(/\/+$/, '')
    return /^[A-Za-z]:/.test(slash) ? slash.toLowerCase() : slash
  }
  return norm(a) === norm(b)
}

/** 校验 Ctrl（macOS 为 Cmd）+ 单击激活修饰键 */
export function isLinkActivationModifierPressed(
  event: Pick<MouseEvent, 'ctrlKey' | 'metaKey' | 'altKey'>,
  isMac: boolean
): boolean {
  if (event.altKey) return false
  return isMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey
}

interface CellCoord {
  /** 1-based column */
  x: number
  /** 1-based buffer line */
  y: number
}

/**
 * 将 xterm 折行后的连续物理行还原为完整逻辑行文本，并逐 UTF-16 字符记录对应的 1-based 终端单元格坐标
 * （准确兼容 CJK 双宽字符与长链接跨行折行）。
 */
function extractWrappedLogicalLine(
  term: Terminal,
  bufferLineNumber: number
): { text: string; startCoords: CellCoord[]; endCoords: CellCoord[] } | null {
  const buffer = term.buffer.active
  const targetY = bufferLineNumber - 1
  if (targetY < 0 || targetY >= buffer.length) return null

  let topY = targetY
  let stepsUp = 0
  while (topY > 0 && stepsUp < MAX_WRAPPED_LINES) {
    const line = buffer.getLine(topY)
    if (!line?.isWrapped) break
    topY--
    stepsUp++
  }

  let bottomY = targetY
  let stepsDown = 0
  while (bottomY + 1 < buffer.length && stepsDown < MAX_WRAPPED_LINES) {
    const nextLine = buffer.getLine(bottomY + 1)
    if (!nextLine?.isWrapped) break
    bottomY++
    stepsDown++
  }

  let text = ''
  const startCoords: CellCoord[] = []
  const endCoords: CellCoord[] = []
  const reusableCell = buffer.getNullCell()

  for (let y = topY; y <= bottomY; y++) {
    const line: IBufferLine | undefined = buffer.getLine(y)
    if (!line) break
    const isLast = y === bottomY
    let lineEndX = line.length
    if (isLast) {
      while (lineEndX > 0) {
        const cell = line.getCell(lineEndX - 1, reusableCell)
        const ch = cell?.getChars() ?? ''
        if (ch && ch !== ' ') break
        lineEndX--
      }
    }
    const y1 = y + 1
    for (let x = 0; x < lineEndX; x++) {
      const cell = line.getCell(x, reusableCell)
      if (!cell) continue
      const width = cell.getWidth()
      if (width === 0) continue // 宽字符的占位右半格
      const chars = cell.getChars() || ' '
      const xStart = x + 1
      const xEnd = x + width
      for (let c = 0; c < chars.length; c++) {
        startCoords.push({ x: xStart, y: y1 })
        endCoords.push({ x: xEnd, y: y1 })
      }
      text += chars
    }
  }

  return { text, startCoords, endCoords }
}

/** 为 xterm 实例注册 URL + 本地文件路径链接提供器（Ctrl/Cmd + 单击打开，悬停显示轻量提示）。 */
export function registerTerminalLinks(
  term: Terminal,
  getContext: () => TerminalLinkContext
): IDisposable {
  const isMac = typeof navigator !== 'undefined' && navigator.platform.toLowerCase().includes('mac')
  let tooltipEl: HTMLDivElement | null = null

  const hideTooltip = (): void => {
    if (tooltipEl) {
      tooltipEl.remove()
      tooltipEl = null
    }
  }

  const showTooltip = (event: MouseEvent, label: string): void => {
    hideTooltip()
    const host = term.element
    if (!host) return
    const el = document.createElement('div')
    el.className = 'xterm-hover terminal-link-tooltip'
    const primary = document.createElement('div')
    primary.className = 'terminal-link-tooltip__hint'
    primary.textContent = t(isMac ? 'terminal.links.hoverMac' : 'terminal.links.hoverOther')
    const detail = document.createElement('div')
    detail.className = 'terminal-link-tooltip__target'
    detail.textContent = label
    el.append(primary, detail)
    host.appendChild(el)
    tooltipEl = el

    const hostRect = host.getBoundingClientRect()
    const tipRect = el.getBoundingClientRect()
    const rawLeft = event.clientX - hostRect.left + 8
    const maxLeft = Math.max(4, hostRect.width - tipRect.width - 8)
    const left = Math.min(Math.max(4, rawLeft), maxLeft)
    const aboveTop = event.clientY - hostRect.top - tipRect.height - 10
    const belowTop = event.clientY - hostRect.top + 16
    const top = aboveTop >= 4 ? aboveTop : Math.min(belowTop, Math.max(4, hostRect.height - tipRect.height - 4))
    el.style.left = `${Math.round(left)}px`
    el.style.top = `${Math.round(top)}px`
  }

  const activateLink = async (link: TerminalParsedLink): Promise<void> => {
    if (link.kind === 'url') {
      try {
        if (!window.aether?.browser?.openInSystemBrowser) {
          throw new Error(t('terminal.links.browserUnsupported'))
        }
        await window.aether.browser.openInSystemBrowser(link.url)
      } catch (error) {
        toast.error(t('terminal.links.openUrlFailed', { error: ipcErrorMessage(error) }))
      }
      return
    }

    const ctx = getContext()
    const suffix = link.line !== undefined ? `:${link.line}${link.column !== undefined ? `:${link.column}` : ''}` : ''
    const isAbs = /^[A-Za-z]:[\\/]/.test(link.path) || link.path.startsWith('/')
    const candidates: string[] = []
    if (isAbs) {
      candidates.push(resolveTerminalFilePath(link.path))
    } else {
      if (ctx.cwd) candidates.push(resolveTerminalFilePath(link.path, ctx.cwd))
      if (ctx.workspaceRoot && ctx.workspaceRoot !== ctx.cwd) {
        candidates.push(resolveTerminalFilePath(link.path, ctx.workspaceRoot))
      }
      if (candidates.length === 0) candidates.push(link.path)
    }

    const openContext = ctx.sessionId
      ? {
          sessionId: ctx.sessionId,
          workspaceRoot: ctx.workspaceRoot ?? ctx.cwd ?? null
        }
      : undefined
    const remote = isRemoteEngine()
    const openDirectory = async (dirPath: string): Promise<void> => {
      if (remote) {
        toast.info(t('terminal.links.remoteDirUnsupported'))
        return
      }
      await openInSystem(dirPath)
    }

    // 显式带有行/列号的路径直接作为代码文件在编辑器定位打开
    if (link.line === undefined) {
      let sessionTarget: Awaited<ReturnType<typeof captureSessionFileTarget>> | undefined
      if (ctx.sessionId) {
        sessionTarget = await captureSessionFileTarget(ctx.sessionId, ctx.workspaceRoot ?? ctx.cwd).catch(() => undefined)
      }
      for (const candidate of candidates) {
        // 终端提示符中的 cwd / 工作区根目录本身必为文件夹，直接用系统文件管理器打开
        if (isSameLocalPath(candidate, ctx.cwd) || isSameLocalPath(candidate, ctx.workspaceRoot)) {
          try {
            await openDirectory(candidate)
            return
          } catch (error) {
            toast.error(t('terminal.links.openFolderFailed', { path: link.path, error: ipcErrorMessage(error) }))
            return
          }
        }
        const info = await (sessionTarget
          ? stat(candidate, sessionTarget).catch(() => (!remote ? stat(candidate).catch(() => null) : null))
          : (!remote ? stat(candidate).catch(() => null) : Promise.resolve(null)))
        if (info?.isDirectory) {
          try {
            await openDirectory(candidate)
            return
          } catch (error) {
            toast.error(t('terminal.links.openFolderFailed', { path: link.path, error: ipcErrorMessage(error) }))
            return
          }
        }
      }
    }

    let lastError: unknown
    for (const candidate of candidates) {
      try {
        await openFileFromChat(`${candidate}${suffix}`, openContext, 'file')
        return
      } catch (error) {
        lastError = error
      }
    }
    // 兜底：若该路径位于工作区之外且为本机存在的文件夹/外部路径，尝试在系统中打开
    if (!remote && link.line === undefined) {
      for (const candidate of candidates) {
        try {
          await openInSystem(candidate)
          return
        } catch {
          // 保留原错误信息
        }
      }
    }
    toast.error(t('terminal.links.openPathFailed', { path: link.path, error: ipcErrorMessage(lastError) }))
  }

  const providerDisposable = term.registerLinkProvider({
    provideLinks(bufferLineNumber, callback) {
      const logical = extractWrappedLogicalLine(term, bufferLineNumber)
      if (!logical || !logical.text) {
        callback(undefined)
        return
      }
      const parsedLinks = detectTerminalLinks(logical.text)
      if (parsedLinks.length === 0) {
        callback(undefined)
        return
      }

      const result: ILink[] = []
      for (const link of parsedLinks) {
        const start = logical.startCoords[link.startIndex]
        const end = logical.endCoords[link.endIndex - 1]
        if (!start || !end) continue
        if (bufferLineNumber < start.y || bufferLineNumber > end.y) continue
        const range: IBufferRange = { start, end }
        const targetLabel =
          link.kind === 'url'
            ? link.url
            : `${link.path}${link.line !== undefined ? `:${link.line}${link.column !== undefined ? `:${link.column}` : ''}` : ''}`

        result.push({
          range,
          text: link.text,
          decorations: { pointerCursor: true, underline: true },
          hover: (event) => showTooltip(event, targetLabel),
          leave: () => hideTooltip(),
          dispose: () => hideTooltip(),
          activate: (event) => {
            if (!isLinkActivationModifierPressed(event, isMac)) return
            event.preventDefault()
            hideTooltip()
            void activateLink(link)
          }
        })
      }

      callback(result.length > 0 ? result : undefined)
    }
  })

  return {
    dispose: () => {
      hideTooltip()
      providerDisposable.dispose()
    }
  }
}
