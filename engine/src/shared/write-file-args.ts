/**
 * The tool schema calls the payload `data`. Some older clients and model
 * adapters used `content`, so normalize that alias before any filesystem work.
 * Keeping this function side-effect free lets every invocation path enforce the
 * same contract (including XML tool-call fallbacks and direct tool execution).
 */
export interface NormalizedWriteFileArgs {
  path: string
  data?: unknown
  /** Versioned source bytes; never serialized through a format handler. */
  copyFrom?: { path: string; expectedHash: string }
  /** True when the legacy `content` property supplied the payload. */
  usedContentAlias: boolean
  expectedHash?: string
  createOnly?: boolean
  /** Explicit text-only tail formatting; omission preserves every byte. */
  trailingNewline?: 'preserve' | 'LF' | 'CRLF' | 'none'
}

export interface InvalidWriteFileArgs {
  code: 'WRITE_INVALID_ARGUMENTS'
  message: string
}

export type WriteFileArgsResult =
  | { ok: true; args: NormalizedWriteFileArgs }
  | { ok: false; error: InvalidWriteFileArgs }

const SHA256_HASH_PATTERN = /^sha256:[a-f0-9]{64}$/
const COPY_FROM_KEYS = ['path', 'expectedHash'] as const

function describeWriteHashProblem(field: string, value: unknown, allowMissing: boolean): string | undefined {
  if (typeof value !== 'string' || !value.trim()) {
    return allowMissing
      ? `${field} must be "missing" or sha256:<64 hex chars> from the latest receipt.`
      : `${field} is required (sha256:<64 hex chars> from the latest source receipt).`
  }
  if (value === 'missing') {
    return allowMissing
      ? undefined
      : `${field} "missing" is invalid; pass the source file's sha256:<64 hex chars> receipt.`
  }
  if (!value.startsWith('sha256:')) {
    return allowMissing
      ? `${field} must be "missing" or start with "sha256:" followed by 64 lowercase hex chars.`
      : `${field} must start with "sha256:" followed by 64 lowercase hex chars.`
  }
  const digest = value.slice('sha256:'.length)
  if (!/^[a-f0-9]+$/.test(digest)) {
    return /^[a-fA-F0-9]+$/.test(digest)
      ? `${field} must use lowercase hex chars after "sha256:".`
      : `${field} must contain only lowercase hex chars after "sha256:".`
  }
  if (digest.length !== 64) {
    return `${field} must have 64 hex chars after "sha256:" (got ${digest.length}); copy it from the latest receipt.`
  }
  return SHA256_HASH_PATTERN.test(value) ? undefined : `${field} must be sha256:<64 lowercase hex chars>.`
}

/** Normalize and validate the minimum arguments required by `write_file`. */
export function normalizeWriteFileArgs(rawArgs: unknown): WriteFileArgsResult {
  if (!rawArgs || typeof rawArgs !== 'object' || Array.isArray(rawArgs)) {
    return { ok: false, error: { code: 'WRITE_INVALID_ARGUMENTS', message: 'write_file requires an object with path and either data or copyFrom.' } }
  }

  const input = rawArgs as Record<string, unknown>
  if (typeof input.path !== 'string' || input.path.trim().length === 0) {
    return { ok: false, error: { code: 'WRITE_INVALID_ARGUMENTS', message: 'path must be a non-empty string.' } }
  }

  const hasData = Object.prototype.hasOwnProperty.call(input, 'data')
  const hasContent = Object.prototype.hasOwnProperty.call(input, 'content')
  const hasCopy = Object.prototype.hasOwnProperty.call(input, 'copyFrom')
  let copyFrom: NormalizedWriteFileArgs['copyFrom']
  if (hasCopy) {
    if (hasData || hasContent) return { ok: false, error: { code: 'WRITE_INVALID_ARGUMENTS', message: 'copyFrom is mutually exclusive with data and legacy content.' } }
    const source = input.copyFrom
    if (!source || typeof source !== 'object' || Array.isArray(source)) {
      return { ok: false, error: { code: 'WRITE_INVALID_ARGUMENTS', message: 'copyFrom must be an object with {path, expectedHash}.' } }
    }
    const sourceRecord = source as Record<string, unknown>
    const extraCopyKey = Object.keys(sourceRecord).find(key => !(COPY_FROM_KEYS as readonly string[]).includes(key))
    if (extraCopyKey !== undefined) {
      return { ok: false, error: { code: 'WRITE_INVALID_ARGUMENTS', message: `copyFrom has unsupported argument "${extraCopyKey}".` } }
    }
    if (typeof sourceRecord.path !== 'string' || !sourceRecord.path.trim()) {
      return { ok: false, error: { code: 'WRITE_INVALID_ARGUMENTS', message: 'copyFrom.path must be a non-empty string.' } }
    }
    const sourceHashProblem = describeWriteHashProblem('copyFrom.expectedHash', sourceRecord.expectedHash, false)
    if (sourceHashProblem !== undefined) {
      return { ok: false, error: { code: 'WRITE_INVALID_ARGUMENTS', message: sourceHashProblem } }
    }
    copyFrom = { path: sourceRecord.path, expectedHash: sourceRecord.expectedHash as string }
  }
  // Prefer the current contract when both keys are present. If a serializer
  // emitted data: undefined, the legacy value is still a safe compatibility
  // fallback; an undefined payload must never reach a file handler.
  const usedContentAlias = !hasData || input.data === undefined
  const data = usedContentAlias ? (hasContent ? input.content : undefined) : input.data
  if (!copyFrom && data === undefined) {
    return { ok: false, error: { code: 'WRITE_INVALID_ARGUMENTS', message: 'data (or copyFrom) is required and must not be undefined.' } }
  }

  if (input.expectedHash !== undefined) {
    const hashProblem = describeWriteHashProblem('expectedHash', input.expectedHash, true)
    if (hashProblem !== undefined) {
      return { ok: false, error: { code: 'WRITE_INVALID_ARGUMENTS', message: hashProblem } }
    }
  }
  if (input.createOnly !== undefined && typeof input.createOnly !== 'boolean') {
    return { ok: false, error: { code: 'WRITE_INVALID_ARGUMENTS', message: `createOnly must be a boolean (got ${typeof input.createOnly}).` } }
  }
  if (input.createOnly === true && input.expectedHash !== undefined && input.expectedHash !== 'missing') {
    return { ok: false, error: { code: 'WRITE_INVALID_ARGUMENTS', message: 'createOnly cannot be combined with an existing file version.' } }
  }
  if (input.trailingNewline !== undefined && !['preserve', 'LF', 'CRLF', 'none'].includes(input.trailingNewline as string)) {
    return { ok: false, error: { code: 'WRITE_INVALID_ARGUMENTS', message: `trailingNewline must be preserve, LF, CRLF or none (got ${JSON.stringify(input.trailingNewline)}).` } }
  }
  if (copyFrom && input.trailingNewline !== undefined && input.trailingNewline !== 'preserve') {
    return { ok: false, error: { code: 'WRITE_INVALID_ARGUMENTS', message: 'copyFrom preserves every source byte; trailingNewline must be omitted or preserve.' } }
  }

  return { ok: true, args: { path: input.path, ...(copyFrom ? { copyFrom } : { data }), usedContentAlias: usedContentAlias && hasContent,
    ...(input.expectedHash === undefined ? copyFrom ? { expectedHash: 'missing' } : {} : { expectedHash: input.expectedHash as string }),
    ...(input.createOnly === undefined ? {} : { createOnly: input.createOnly as boolean }),
    ...(input.trailingNewline === undefined ? {} : { trailingNewline: input.trailingNewline as NormalizedWriteFileArgs['trailingNewline'] }) } }
}
