export type GeminiSchemaTarget = 'openai' | 'google'

export function isGeminiModel(model: string): boolean {
  return /gemini/i.test(model)
}

const SIBLING_COMBINATORS = new Set([
  'anyOf',
  'oneOf',
  'allOf',
  'not',
  'if',
  'then',
  'else',
  'dependencies',
  'dependentSchemas',
])

const GOOGLE_STRIPPED_KEYS = new Set([
  '$schema',
  '$id',
  '$defs',
  'definitions',
  'additionalProperties',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'uniqueItems',
  'patternProperties',
  'unevaluatedProperties',
  'prefixItems',
  'dependencies',
  'dependentSchemas',
  'not',
  'if',
  'then',
  'else',
])

const NODE_ANNOTATIONS = new Set(['description', 'title', 'default'])
const STRING_CONSTRAINTS = new Set(['minLength', 'maxLength', 'pattern', 'format', 'enum'])
const NUMBER_CONSTRAINTS = new Set(['minimum', 'maximum', 'multipleOf'])
const ARRAY_CONSTRAINTS = new Set(['items', 'minItems', 'maxItems'])
const OBJECT_CONSTRAINTS = new Set(['properties', 'required', 'minProperties', 'maxProperties'])

function appendHint(description: unknown, hint: string): string {
  const base = typeof description === 'string' ? description.trim() : ''
  if (!base) return hint
  if (base.includes(hint)) return base
  return `${base} ${hint}`
}

function genericArrayItems(target: GeminiSchemaTarget): Record<string, unknown> {
  const branches: Array<Record<string, unknown>> = [
    { type: 'string' },
    { type: 'number' },
    { type: 'boolean' },
    { type: 'object' },
  ]
  if (target === 'google') {
    return { anyOf: branches, nullable: true }
  }
  return { anyOf: [...branches, { type: 'null' }] }
}

function isNullSchema(node: unknown): boolean {
  if (!node || typeof node !== 'object' || Array.isArray(node)) return false
  const record = node as Record<string, unknown>
  return record.type === 'null' && Object.keys(record).every(key => key === 'type' || NODE_ANNOTATIONS.has(key))
}

function sanitizeConstNode(
  record: Record<string, unknown>,
  target: GeminiSchemaTarget,
): Record<string, unknown> {
  const { const: constVal, ...rest } = record
  const next: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(rest)) {
    if (SIBLING_COMBINATORS.has(key)) continue
    if (target === 'google' && GOOGLE_STRIPPED_KEYS.has(key)) continue
    next[key] = value
  }

  if (typeof constVal === 'string') {
    next.type = 'string'
    next.enum = [constVal]
    return next
  }
  if (typeof constVal === 'number') {
    next.type = Number.isInteger(constVal) ? 'integer' : 'number'
    next.minimum = constVal
    next.maximum = constVal
    next.description = appendHint(next.description, `Must be ${constVal}.`)
    return next
  }
  if (typeof constVal === 'boolean') {
    next.type = 'boolean'
    next.description = appendHint(next.description, `Must be ${String(constVal)}.`)
    return next
  }
  if (constVal === null) {
    if (target === 'google') {
      next.type = 'string'
      next.nullable = true
    } else {
      next.type = 'null'
    }
    return next
  }
  if (Array.isArray(constVal)) {
    next.type = 'array'
    if (!('items' in next)) next.items = genericArrayItems(target)
    next.description = appendHint(next.description, `Must equal ${JSON.stringify(constVal)}.`)
    return next
  }
  next.type = 'object'
  next.description = appendHint(next.description, `Must equal ${JSON.stringify(constVal)}.`)
  return next
}

function buildTypedBranch(
  typeName: string,
  constraints: Record<string, unknown>,
  target: GeminiSchemaTarget,
): Record<string, unknown> {
  const branch: Record<string, unknown> = { type: typeName }
  const allowed = typeName === 'string'
    ? STRING_CONSTRAINTS
    : typeName === 'integer' || typeName === 'number'
      ? NUMBER_CONSTRAINTS
      : typeName === 'array'
        ? ARRAY_CONSTRAINTS
        : typeName === 'object'
          ? OBJECT_CONSTRAINTS
          : undefined

  if (allowed) {
    for (const [key, value] of Object.entries(constraints)) {
      if (!allowed.has(key)) continue
      if (key === 'properties' && value && typeof value === 'object' && !Array.isArray(value)) {
        const props: Record<string, unknown> = {}
        for (const [propName, propSchema] of Object.entries(value as Record<string, unknown>)) {
          props[propName] = sanitizeGeminiToolSchema(propSchema, target)
        }
        branch.properties = props
      } else if (key === 'items') {
        branch.items = sanitizeGeminiToolSchema(value, target)
      } else if (key === 'enum' && Array.isArray(value)) {
        const strings = value.filter((item): item is string => typeof item === 'string')
        if (strings.length === value.length && strings.length > 0) {
          branch.enum = strings
        }
      } else {
        branch[key] = value
      }
    }
  }

  if (typeName === 'array' && !('items' in branch)) {
    branch.items = genericArrayItems(target)
  }
  return branch
}

function sanitizeArrayTypeNode(
  record: Record<string, unknown>,
  target: GeminiSchemaTarget,
): Record<string, unknown> {
  const rawTypes = (record.type as unknown[]).filter((item): item is string => typeof item === 'string')
  const uniqueTypes = [...new Set(rawTypes)]
  const isNullable = uniqueTypes.includes('null')
  const nonNullTypes = uniqueTypes.filter(typeName => typeName !== 'null')

  const annotations: Record<string, unknown> = {}
  const constraints: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(record)) {
    if (key === 'type' || SIBLING_COMBINATORS.has(key)) continue
    if (target === 'google' && GOOGLE_STRIPPED_KEYS.has(key)) continue
    if (NODE_ANNOTATIONS.has(key)) {
      annotations[key] = value
    } else {
      constraints[key] = value
    }
  }

  if (nonNullTypes.length === 0) {
    return target === 'google'
      ? { ...annotations, type: 'string', nullable: true }
      : { ...annotations, type: 'null' }
  }

  if (nonNullTypes.length === 1 && !isNullable) {
    return { ...annotations, ...buildTypedBranch(nonNullTypes[0], constraints, target) }
  }

  if (nonNullTypes.length === 1 && isNullable) {
    const branch = buildTypedBranch(nonNullTypes[0], constraints, target)
    if (target === 'google') {
      return { ...annotations, ...branch, nullable: true }
    }
    return { ...annotations, anyOf: [branch, { type: 'null' }] }
  }

  const branches = nonNullTypes.map(typeName => buildTypedBranch(typeName, constraints, target))
  if (target === 'google') {
    return { ...annotations, anyOf: branches, ...(isNullable ? { nullable: true } : {}) }
  }
  return { ...annotations, anyOf: isNullable ? [...branches, { type: 'null' }] : branches }
}

function normalizeUnionForGoogle(
  branches: unknown[],
  annotations: Record<string, unknown>,
  hasNull: boolean,
): Record<string, unknown> {
  if (branches.length === 0) {
    return { ...annotations, type: 'string', nullable: true }
  }
  if (branches.length === 1 && hasNull && branches[0] && typeof branches[0] === 'object' && !Array.isArray(branches[0])) {
    const single = branches[0] as Record<string, unknown>
    return {
      ...single,
      ...annotations,
      nullable: true,
    }
  }
  return {
    ...annotations,
    anyOf: branches,
    ...(hasNull ? { nullable: true } : {}),
  }
}

/**
 * Sanitize JSON Schema for Gemini function declarations.
 *
 * Gemini's OpenAPI 3.0 `Schema` protobuf (used directly by Google's native API
 * and indirectly by Vertex AI / OpenAI-compatible Gemini gateways) rejects or
 * silently drops schemas containing:
 * - JSON Schema array `type` (e.g. `type: ['string', 'null']`), which causes
 *   gateways to drop the entire tool `parameters` declaration;
 * - standalone `oneOf` unions (Gemini only supports `anyOf`), which causes
 *   gateways to drop `oneOf` and fall back to `type: "STRING"`;
 * - `const` literals (Gemini has no `const`; string constants become single-item
 *   `enum`, numeric constants become `minimum`/`maximum` + hint);
 * - sibling combinators (`anyOf`/`oneOf`/`allOf`/`not`/`if`/`then`/`else`/
 *   `dependencies`) alongside `type` or `properties`;
 * - `type: 'array'` without `items`;
 * - `type: 'null'` on the native Google API (must be `nullable: true`).
 */
export function sanitizeGeminiToolSchema(schema: unknown, target: GeminiSchemaTarget = 'openai'): unknown {
  if (!schema || typeof schema !== 'object') return schema
  if (Array.isArray(schema)) return schema.map(item => sanitizeGeminiToolSchema(item, target))

  const record = schema as Record<string, unknown>

  if ('const' in record) {
    return sanitizeConstNode(record, target)
  }

  if (Array.isArray(record.type)) {
    return sanitizeArrayTypeNode(record, target)
  }

  if (target === 'google' && record.type === 'null') {
    const next: Record<string, unknown> = { type: 'string', nullable: true }
    for (const [key, value] of Object.entries(record)) {
      if (NODE_ANNOTATIONS.has(key)) next[key] = value
    }
    return next
  }

  const hasStructuredFields = 'type' in record || 'properties' in record
  const next: Record<string, unknown> = {}
  let googleUnionHasNull = false

  for (const [key, value] of Object.entries(record)) {
    if (target === 'google' && GOOGLE_STRIPPED_KEYS.has(key)) {
      continue
    }
    if (hasStructuredFields && SIBLING_COMBINATORS.has(key)) {
      continue
    }
    if (!hasStructuredFields && (key === 'not' || key === 'if' || key === 'then' || key === 'else')) {
      continue
    }
    if (key === 'properties' && value && typeof value === 'object' && !Array.isArray(value)) {
      const props: Record<string, unknown> = {}
      for (const [propName, propSchema] of Object.entries(value as Record<string, unknown>)) {
        props[propName] = sanitizeGeminiToolSchema(propSchema, target)
      }
      next[key] = props
    } else if (key === 'items') {
      next[key] = typeof value === 'object' && value !== null ? sanitizeGeminiToolSchema(value, target) : value
    } else if (key === 'additionalProperties') {
      next[key] = typeof value === 'object' && value !== null ? sanitizeGeminiToolSchema(value, target) : value
    } else if ((key === 'anyOf' || key === 'oneOf') && Array.isArray(value)) {
      const branches = target === 'google'
        ? value.filter(item => {
            if (isNullSchema(item)) {
              googleUnionHasNull = true
              return false
            }
            return true
          })
        : value
      const sanitizedBranches = branches.map(item => sanitizeGeminiToolSchema(item, target))
      // Gemini's Schema protobuf supports `anyOf`, not `oneOf`.
      if (Array.isArray(next.anyOf)) {
        next.anyOf = [...next.anyOf, ...sanitizedBranches]
      } else {
        next.anyOf = sanitizedBranches
      }
    } else if (key === 'allOf' && Array.isArray(value)) {
      next[key] = value.map(item => sanitizeGeminiToolSchema(item, target))
    } else if (key === 'enum' && Array.isArray(value)) {
      const hasNull = value.includes(null)
      const nonNull = value.filter(item => item !== null)
      if (nonNull.length > 0 && nonNull.every(item => typeof item === 'string')) {
        next.enum = nonNull
        if (hasNull) {
          if (target === 'google') next.nullable = true
          else next.description = appendHint(next.description, 'May also be null.')
        }
      } else if (value.length > 0) {
        // Gemini protobuf Schema.enum only accepts string items.
        next.description = appendHint(next.description, `Allowed values: ${value.map(item => JSON.stringify(item)).join(', ')}.`)
      }
    } else {
      next[key] = value
    }
  }

  if (next.type === 'array' && !('items' in next)) {
    next.items = genericArrayItems(target)
  }

  if (target === 'google' && !hasStructuredFields && Array.isArray(next.anyOf)) {
    const { anyOf, ...rest } = next
    return normalizeUnionForGoogle(anyOf, rest, googleUnionHasNull)
  }

  return next
}
