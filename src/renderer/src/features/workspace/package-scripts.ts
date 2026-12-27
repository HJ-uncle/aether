export type PackageManager = 'pnpm' | 'yarn' | 'bun' | 'npm'

export interface PackageScriptRange {
  startLineNumber: number
  startColumn: number
  endLineNumber: number
  endColumn: number
}

export interface PackageScriptEntry {
  name: string
  command: string
  keyRange: PackageScriptRange
  valueRange: PackageScriptRange
  entryRange: PackageScriptRange
}

interface JsonToken {
  type: 'lbrace' | 'rbrace' | 'lbracket' | 'rbracket' | 'colon' | 'comma' | 'string' | 'primitive'
  value: string
  range: PackageScriptRange
}

/** 判定当前文件是否为 package.json（忽略大小写与路径分隔符）。 */
export function isPackageJsonPath(filePath: string, fileName?: string): boolean {
  const candidate = (fileName || filePath).replace(/\\/g, '/').split('/').pop() ?? ''
  return candidate.toLowerCase() === 'package.json'
}

/** 将 JSON 文本词法切分为带 1-based 行列区间的 token（容忍编辑中的不完整文本）。 */
function tokenizeJson(text: string): JsonToken[] {
  const tokens: JsonToken[] = []
  const len = text.length
  let index = 0
  let line = 1
  let col = 1

  const advance = (): string => {
    const ch = text[index++]
    if (ch === '\n') {
      line++
      col = 1
    } else if (ch === '\r') {
      if (text[index] === '\n') index++
      line++
      col = 1
    } else {
      col++
    }
    return ch
  }

  while (index < len) {
    const ch = text[index]
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      advance()
      continue
    }
    const startLine = line
    const startCol = col
    if (ch === '{' || ch === '}' || ch === '[' || ch === ']' || ch === ':' || ch === ',') {
      advance()
      const type =
        ch === '{' ? 'lbrace' :
        ch === '}' ? 'rbrace' :
        ch === '[' ? 'lbracket' :
        ch === ']' ? 'rbracket' :
        ch === ':' ? 'colon' : 'comma'
      tokens.push({
        type,
        value: ch,
        range: { startLineNumber: startLine, startColumn: startCol, endLineNumber: line, endColumn: col }
      })
      continue
    }
    if (ch === '"') {
      const startIndex = index
      advance() // opening quote
      let closed = false
      while (index < len) {
        const cur = text[index]
        if (cur === '\\') {
          advance()
          if (index < len) advance()
          continue
        }
        if (cur === '"') {
          advance()
          closed = true
          break
        }
        if (cur === '\n' || cur === '\r') break
        advance()
      }
      if (!closed) continue
      const raw = text.slice(startIndex, index)
      let decoded = raw.slice(1, -1)
      try {
        decoded = JSON.parse(raw) as string
      } catch {
        // 保留原始切片以容忍不完整转义
      }
      tokens.push({
        type: 'string',
        value: decoded,
        range: { startLineNumber: startLine, startColumn: startCol, endLineNumber: line, endColumn: col }
      })
      continue
    }
    // primitive (number / boolean / null) or unexpected token
    const startIndex = index
    while (index < len && !/[\s{}\[\]:,"]/.test(text[index])) {
      advance()
    }
    if (index === startIndex) {
      advance()
      continue
    }
    tokens.push({
      type: 'primitive',
      value: text.slice(startIndex, index),
      range: { startLineNumber: startLine, startColumn: startCol, endLineNumber: line, endColumn: col }
    })
  }
  return tokens
}

/** 跳过一个完整 JSON 值（对象、数组或基本类型），返回下一 token 下标。 */
function skipJsonValue(tokens: readonly JsonToken[], start: number): number {
  const first = tokens[start]
  if (!first) return start
  if (first.type !== 'lbrace' && first.type !== 'lbracket') return start + 1
  let depth = 0
  let i = start
  while (i < tokens.length) {
    const t = tokens[i].type
    if (t === 'lbrace' || t === 'lbracket') depth++
    else if (t === 'rbrace' || t === 'rbracket') {
      depth--
      if (depth === 0) return i + 1
    }
    i++
  }
  return i
}

/**
 * 解析 package.json 顶层 `"scripts"` 对象中的脚本名、命令文本与精确行列区间。
 * 不会误命中嵌套对象里的同名 `"scripts"` 键。
 */
export function parsePackageJsonScripts(text: string): PackageScriptEntry[] {
  const tokens = tokenizeJson(text)
  if (tokens[0]?.type !== 'lbrace') return []
  const entries: PackageScriptEntry[] = []

  let i = 1
  while (i < tokens.length && tokens[i].type !== 'rbrace') {
    const keyTok = tokens[i]
    if (keyTok.type !== 'string') {
      i++
      continue
    }
    if (tokens[i + 1]?.type !== 'colon') {
      i++
      continue
    }
    const valIndex = i + 2
    const valTok = tokens[valIndex]
    if (!valTok) break

    if (keyTok.value === 'scripts' && valTok.type === 'lbrace') {
      let j = valIndex + 1
      while (j < tokens.length && tokens[j].type !== 'rbrace') {
        const scriptKey = tokens[j]
        if (scriptKey.type === 'comma') {
          j++
          continue
        }
        if (scriptKey.type === 'string' && tokens[j + 1]?.type === 'colon') {
          const scriptVal = tokens[j + 2]
          if (scriptVal?.type === 'string') {
            if (scriptKey.value.length > 0 && !/[\r\n\0]/.test(scriptKey.value)) {
              entries.push({
                name: scriptKey.value,
                command: scriptVal.value,
                keyRange: scriptKey.range,
                valueRange: scriptVal.range,
                entryRange: {
                  startLineNumber: scriptKey.range.startLineNumber,
                  startColumn: scriptKey.range.startColumn,
                  endLineNumber: scriptVal.range.endLineNumber,
                  endColumn: scriptVal.range.endColumn
                }
              })
            }
            j += 3
            if (tokens[j]?.type === 'comma') j++
            continue
          }
          j = skipJsonValue(tokens, j + 2)
          if (tokens[j]?.type === 'comma') j++
          continue
        }
        j++
      }
      break
    }

    i = skipJsonValue(tokens, valIndex)
    if (tokens[i]?.type === 'comma') i++
  }

  return entries
}

function positionInRange(lineNumber: number, column: number, range: PackageScriptRange): boolean {
  if (lineNumber < range.startLineNumber || lineNumber > range.endLineNumber) return false
  if (lineNumber === range.startLineNumber && column < range.startColumn) return false
  if (lineNumber === range.endLineNumber && column > range.endColumn) return false
  return true
}

/** 查找光标/悬停位置对应的 package.json 脚本条目（命中脚本名或脚本命令均可）。 */
export function findPackageScriptAtPosition(
  text: string,
  lineNumber: number,
  column: number
): PackageScriptEntry | null {
  const entries = parsePackageJsonScripts(text)
  for (const entry of entries) {
    if (positionInRange(lineNumber, column, entry.entryRange)) return entry
  }
  return null
}

/** 从 package.json 顶层 `"packageManager"` 字段推断包管理器（如 `"pnpm@9.0.0"`）。 */
export function detectPackageManagerFromPackageJson(text: string): PackageManager | null {
  try {
    const parsed = JSON.parse(text) as { packageManager?: unknown }
    if (typeof parsed?.packageManager !== 'string') return null
    const lower = parsed.packageManager.trim().toLowerCase()
    if (lower.startsWith('pnpm@') || lower === 'pnpm') return 'pnpm'
    if (lower.startsWith('yarn@') || lower === 'yarn') return 'yarn'
    if (lower.startsWith('bun@') || lower === 'bun') return 'bun'
    if (lower.startsWith('npm@') || lower === 'npm') return 'npm'
  } catch {
    // 忽略编辑中的非合法 JSON
  }
  return null
}

/** 从目录文件名列表中根据 lockfile 推断包管理器。 */
export function detectPackageManagerFromFilenames(names: readonly string[]): PackageManager | null {
  const set = new Set(names.map((name) => name.toLowerCase()))
  if (set.has('pnpm-lock.yaml') || set.has('pnpm-workspace.yaml')) return 'pnpm'
  if (set.has('yarn.lock')) return 'yarn'
  if (set.has('bun.lock') || set.has('bun.lockb')) return 'bun'
  if (set.has('package-lock.json') || set.has('npm-shrinkwrap.json')) return 'npm'
  return null
}

const SAFE_BARE_SCRIPT_NAME = /^[A-Za-z0-9_.:@/-]+$/

/** 构造在终端执行的脚本命令；拒绝包含控制字符的脚本名，并对非常规字符安全加引号。 */
export function formatPackageScriptCommand(pm: PackageManager, scriptName: string): string | null {
  if (!scriptName || /[\r\n\0\u0000-\u001f\u007f]/.test(scriptName)) return null
  const arg = SAFE_BARE_SCRIPT_NAME.test(scriptName)
    ? scriptName
    : `"${scriptName.replace(/(["\\$`])/g, '\\$1')}"`
  return `${pm} run ${arg}`
}

/** 构造供 Monaco Hover 显示的受信任白名单 Markdown（仅放行单条运行命令）。 */
export function buildPackageScriptHoverMarkdown(
  entry: PackageScriptEntry,
  commandId: string
): { value: string; isTrusted: { enabledCommands: string[] } } {
  const encodedArgs = encodeURIComponent(JSON.stringify([entry.name]))
  const safePreview = entry.command.replace(/\r?\n/g, ' ').replace(/`/g, "'").slice(0, 200)
  return {
    value: `[运行脚本](command:${commandId}?${encodedArgs} "在终端中运行 ${entry.name}")\n\n\`${safePreview}\``,
    isTrusted: { enabledCommands: [commandId] }
  }
}
