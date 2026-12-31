#!/usr/bin/env node
/**
 * Validate i18n JSON message catalogs across shared/main and renderer layers.
 *
 * Checks:
 *  1. Required locales (`zh-CN`, `en-US`) must have 100% matching namespaces,
 *     keys, non-empty string values, and identical `{placeholder}` tokens.
 *  2. Optional overlay locales (e.g. `zh-TW` while Phase 2 focuses on zh-CN/en-US)
 *     are validated whenever files/keys are present: valid JSON, no unknown keys,
 *     non-empty values, and identical `{placeholder}` tokens.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'

const ROOT = resolve(process.cwd())
const BASE_LOCALE = 'zh-CN'
const REQUIRED_LOCALES = ['zh-CN', 'en-US']
const OPTIONAL_LOCALES = ['zh-TW']
const CATALOG_ROOTS = [
  join(ROOT, 'src/shared/i18n/messages'),
  join(ROOT, 'src/renderer/src/core/i18n/messages')
]

const PLACEHOLDER_RE = /\{([a-zA-Z0-9_.-]+)\}/g

function extractPlaceholders(text) {
  const tokens = new Set()
  for (const match of text.matchAll(PLACEHOLDER_RE)) {
    tokens.add(match[1])
  }
  return [...tokens].sort()
}

function listJsonFiles(dir) {
  return readdirSync(dir)
    .filter((name) => name.endsWith('.json'))
    .sort()
}

function loadJson(filePath, errors) {
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf-8'))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      errors.push(`${relative(ROOT, filePath)}: catalog must be a flat JSON object`)
      return null
    }
    return parsed
  } catch (error) {
    errors.push(`${relative(ROOT, filePath)}: invalid JSON (${error instanceof Error ? error.message : String(error)})`)
    return null
  }
}

const errors = []
let checkedNamespaces = 0
let checkedKeys = 0
const optionalCoverage = Object.fromEntries(OPTIONAL_LOCALES.map((loc) => [loc, 0]))

for (const catalogRoot of CATALOG_ROOTS) {
  if (!existsSync(catalogRoot)) {
    errors.push(`${relative(ROOT, catalogRoot)}: missing catalog root`)
    continue
  }

  for (const locale of REQUIRED_LOCALES) {
    const localeDir = join(catalogRoot, locale)
    if (!existsSync(localeDir)) {
      errors.push(`${relative(ROOT, localeDir)}: missing required locale directory`)
    }
  }

  const baseDir = join(catalogRoot, BASE_LOCALE)
  if (!existsSync(baseDir)) continue
  const baseFiles = listJsonFiles(baseDir)

  for (const locale of REQUIRED_LOCALES) {
    if (locale === BASE_LOCALE) continue
    const localeDir = join(catalogRoot, locale)
    if (!existsSync(localeDir)) continue
    const localeFiles = listJsonFiles(localeDir)
    for (const file of baseFiles) {
      if (!localeFiles.includes(file)) {
        errors.push(`${relative(ROOT, join(localeDir, file))}: missing namespace file`)
      }
    }
    for (const file of localeFiles) {
      if (!baseFiles.includes(file)) {
        errors.push(`${relative(ROOT, join(localeDir, file))}: unexpected namespace file not present in ${BASE_LOCALE}`)
      }
    }
  }

  for (const locale of OPTIONAL_LOCALES) {
    const localeDir = join(catalogRoot, locale)
    if (!existsSync(localeDir)) continue
    for (const file of listJsonFiles(localeDir)) {
      if (!baseFiles.includes(file)) {
        errors.push(`${relative(ROOT, join(localeDir, file))}: unexpected namespace file not present in ${BASE_LOCALE}`)
      }
    }
  }

  for (const file of baseFiles) {
    checkedNamespaces++
    const basePath = join(baseDir, file)
    const baseCatalog = loadJson(basePath, errors)
    if (!baseCatalog) continue
    const baseKeys = Object.keys(baseCatalog)
    checkedKeys += baseKeys.length

    for (const key of baseKeys) {
      const value = baseCatalog[key]
      if (typeof value !== 'string' || value.trim().length === 0) {
        errors.push(`${relative(ROOT, basePath)}: key "${key}" must be a non-empty string`)
      }
    }

    const validateTarget = (locale, strict) => {
      const targetPath = join(catalogRoot, locale, file)
      if (!existsSync(targetPath)) return
      const targetCatalog = loadJson(targetPath, errors)
      if (!targetCatalog) return

      const targetKeys = new Set(Object.keys(targetCatalog))
      for (const key of baseKeys) {
        if (!targetKeys.has(key)) {
          if (strict) errors.push(`${relative(ROOT, targetPath)}: missing key "${key}"`)
          continue
        }
        const value = targetCatalog[key]
        if (typeof value !== 'string' || value.trim().length === 0) {
          errors.push(`${relative(ROOT, targetPath)}: key "${key}" must be a non-empty string`)
          continue
        }
        const basePlaceholders = extractPlaceholders(String(baseCatalog[key] ?? ''))
        const targetPlaceholders = extractPlaceholders(value)
        if (JSON.stringify(basePlaceholders) !== JSON.stringify(targetPlaceholders)) {
          errors.push(
            `${relative(ROOT, targetPath)}: placeholder mismatch for "${key}" ` +
              `(expected [${basePlaceholders.join(', ')}], got [${targetPlaceholders.join(', ')}])`
          )
        }
        if (!strict) optionalCoverage[locale]++
      }

      for (const key of targetKeys) {
        if (!Object.prototype.hasOwnProperty.call(baseCatalog, key)) {
          errors.push(`${relative(ROOT, targetPath)}: extra key "${key}" not present in ${BASE_LOCALE}`)
        }
      }
    }

    for (const locale of REQUIRED_LOCALES) {
      if (locale !== BASE_LOCALE) validateTarget(locale, true)
    }
    for (const locale of OPTIONAL_LOCALES) {
      validateTarget(locale, false)
    }
  }
}

if (errors.length > 0) {
  console.error(`[i18n:check] Found ${errors.length} issue(s):`)
  for (const error of errors) console.error(`  - ${error}`)
  process.exit(1)
}

const optionalSummary = OPTIONAL_LOCALES.map((loc) => `${loc}: ${optionalCoverage[loc]}/${checkedKeys}`).join(', ')
console.log(
  `[i18n:check] OK — verified ${checkedNamespaces} namespace(s), ${checkedKeys} base key(s) across ${REQUIRED_LOCALES.join(', ')} (optional overlay: ${optionalSummary}).`
)
