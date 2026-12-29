import { t } from '@renderer/core/i18n'
import type { PendingInteraction } from '../../core/engine/pending'
import type { PermissionPresentation, PermissionSection } from './permission-presentation'
import { permissionValueNode, permissionValueTree } from './permission-value-tree'

type Data = Record<string, unknown>
const record = (value: unknown): Data | undefined => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Data : undefined
const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every(item => typeof item === 'string')
const LABEL_KEYS: Record<string, string> = {
  command: 'interactions.tool.field.command', cmd: 'interactions.tool.field.command', script: 'interactions.tool.field.script', args: 'interactions.tool.field.args', path: 'interactions.tool.field.path', file: 'interactions.tool.field.file', filePath: 'interactions.tool.field.filePath', file_path: 'interactions.tool.field.filePath',
  cwd: 'interactions.tool.field.cwd', workdir: 'interactions.tool.field.cwd', workingDirectory: 'interactions.tool.field.cwd', source: 'interactions.tool.field.source', target: 'interactions.tool.field.target', destination: 'interactions.tool.field.destination',
  url: 'interactions.tool.field.url', method: 'interactions.tool.field.method', id: 'interactions.tool.field.id', name: 'interactions.field.name'
}
const fileTools = new Set(['read_file', 'write_file', 'edit_file', 'delete_file', 'create_dir'])

export function isCommandExecutionTool(toolName: string): boolean {
  return ['execute_cmd', 'execute_command', 'run_command'].includes(toolName)
}

function scalar(value: unknown): string | undefined {
  if (value === null) return 'null'
  return ['string', 'number', 'boolean'].includes(typeof value) ? String(value) || t('interactions.common.empty') : undefined
}
function appendValue(presentation: PermissionPresentation, id: string, label: string, value: unknown, code = false): void {
  presentation.sections.push(typeof value === 'string'
    ? { id, label, text: value, ...(code ? { code: true } : {}) }
    : { id, label, tree: [permissionValueNode(label, value)] })
}

/** High-frequency builtin parameters are recognized only for their exact tool names. */
export function appendToolPresentation(presentation: PermissionPresentation, pending: PendingInteraction): void {
  const args = record(pending.args) ?? {}, consumed = new Set<string>()
  const takeField = (key: string, label: string, format: (value: unknown) => string | undefined = scalar): void => {
    if (!Object.hasOwn(args, key)) return
    const value = format(args[key])
    if (value === undefined) return
    consumed.add(key)
    presentation.fields.push({ label, value })
  }
  const takeSection = (key: string, id: string, label: string, code = false): void => {
    if (!Object.hasOwn(args, key)) return
    consumed.add(key)
    appendValue(presentation, id, label, args[key], code)
  }
  const boolean = (value: unknown): string | undefined => typeof value === 'boolean' ? value ? t('interactions.common.yes') : t('interactions.common.no') : undefined
  const milliseconds = (value: unknown): string | undefined => typeof value === 'number' ? t('interactions.common.milliseconds', { value }) : undefined
  if (isCommandExecutionTool(pending.toolName)) {
    presentation.kind = 'tool'
    if (args.unsandboxed === true && !pending.sourceChange) {
      consumed.add('unsandboxed')
      const justification = typeof args.escalationReason === 'string' ? args.escalationReason.trim() : ''
      if (justification) consumed.add('escalationReason')
      presentation.sandboxEscalation = justification || t('interactions.tool.sandboxNoReason')
      presentation.title = t('interactions.tool.sandboxTitle')
      presentation.confirmLabel = t('interactions.tool.sandboxConfirm')
    }
    if (typeof args.command === 'string') {
      consumed.add('command')
      presentation.sections.push({ id: 'command', label: t('interactions.tool.field.program'), text: args.command, code: true })
    }
    if (Object.hasOwn(args, 'args')) {
      consumed.add('args')
      // argv is not a shell command: keep each original argument, including empty strings and whitespace.
      presentation.sections.push(strings(args.args)
        ? { id: 'command-arguments', label: t('interactions.tool.field.commandArgs'), items: [...args.args], code: true, ...(!args.args.length ? { text: t('interactions.tool.noArgs') } : {}) }
        : { id: 'command-arguments', label: t('interactions.tool.field.commandArgs'), tree: [permissionValueNode('args', args.args)] })
    }
    takeField('cwd', t('interactions.tool.field.cwd'))
    takeField('timeoutMs', t('interactions.tool.field.timeout'), milliseconds)
    takeField('background', t('interactions.tool.field.runMode'), value => typeof value === 'boolean' ? value ? t('interactions.tool.runModeBackground') : t('interactions.tool.runModeForeground') : undefined)
  } else if (fileTools.has(pending.toolName)) {
    presentation.kind = 'tool'
    takeField('path', pending.toolName === 'create_dir' ? t('interactions.tool.field.dirPath') : t('interactions.tool.field.filePath'))
    if (['read_file', 'write_file', 'edit_file'].includes(pending.toolName) && Object.hasOwn(args, 'files')) {
      consumed.add('files')
      const files = args.files
      const batchLabel = pending.toolName === 'write_file' ? t('interactions.tool.batchWrite') : pending.toolName === 'edit_file' ? t('interactions.tool.batchEdit') : t('interactions.tool.batchRead')
      presentation.sections.push({ id: 'files', label: batchLabel,
        tree: Array.isArray(files) ? files.map((file, index) => {
          const node = permissionValueNode(t('interactions.tool.fileIndex', { index: index + 1 }), file)
          const fileLabels: Record<string, string> = {
            path: t('interactions.tool.field.filePath'),
            data: t('interactions.tool.field.writeContent'),
            content: t('interactions.tool.field.writeContentAlias'),
            copyFrom: t('interactions.tool.field.copyFrom'),
            expectedHash: t('interactions.tool.field.expectedHash'),
            createOnly: t('interactions.tool.field.createOnly'),
            trailingNewline: t('interactions.tool.field.trailingNewline'),
            edits: t('interactions.tool.field.edits')
          }
          if (node.children) node.children = node.children.map(child => ({ ...child, label: Object.hasOwn(fileLabels, child.label) ? fileLabels[child.label] : child.label }))
          return node
        }) : [permissionValueNode('files', files)] })
    }
    if (pending.toolName === 'delete_file' && Object.hasOwn(args, 'paths')) {
      consumed.add('paths')
      const paths = args.paths
      presentation.sections.push(strings(paths)
        ? { id: 'paths', label: t('interactions.tool.batchDeleteCount', { count: paths.length }), items: [...paths], code: true, ...(!paths.length ? { text: t('interactions.tool.noFiles') } : {}) }
        : { id: 'paths', label: t('interactions.tool.batchDelete'), tree: [permissionValueNode('paths', paths)] })
    }
    if (pending.toolName === 'read_file') {
      takeField('mode', t('interactions.tool.field.readMode'))
      takeField('start_line', t('interactions.tool.field.startLine'))
      takeField('end_line', t('interactions.tool.field.endLine'))
      takeField('start_column', t('interactions.tool.field.startColumn'))
    }
    if (pending.toolName === 'write_file' || pending.toolName === 'edit_file')
      takeField('expectedHash', t('interactions.tool.field.expectedHash'), value => value === 'missing' ? t('interactions.tool.requireFileMissing') : scalar(value))
    if (pending.toolName === 'write_file') {
      takeField('createOnly', t('interactions.tool.field.createOnly'), boolean)
      takeField('trailingNewline', t('interactions.tool.field.trailingNewline'), value => {
        if (typeof value !== 'string') return undefined
        const endings: Record<string, string> = { preserve: t('interactions.tool.newlinePreserve'), LF: 'LF', CRLF: 'CRLF', none: t('interactions.tool.newlineNone') }
        return Object.hasOwn(endings, value) ? endings[value] : value
      })
      takeSection('copyFrom', 'copy-source', t('interactions.tool.field.copyFrom'))
      takeSection('data', 'write-content', t('interactions.tool.field.writeContent'), true)
      takeSection('content', 'write-content-alias', t('interactions.tool.field.writeContentAlias'), true)
    }
    if (pending.toolName === 'edit_file' && Object.hasOwn(args, 'edits')) {
      consumed.add('edits')
      if (Array.isArray(args.edits) && args.edits.length) {
        args.edits.forEach((value, index) => {
          const edit = record(value)
          const editLabel = t('interactions.tool.editIndex', { index: index + 1 })
          const section: PermissionSection = { id: `edit-${index + 1}`, label: editLabel }
          if (edit && typeof edit.oldText === 'string' && typeof edit.newText === 'string') {
            section.previous = edit.oldText
            section.text = edit.newText
            section.code = true
            const other = Object.fromEntries(Object.entries(edit).filter(([key]) => !['oldText', 'newText'].includes(key)))
            if (Object.keys(other).length) section.tree = permissionValueTree(other)
          } else section.tree = [permissionValueNode(editLabel, value)]
          presentation.sections.push(section)
        })
      } else appendValue(presentation, 'file-edits', t('interactions.tool.field.editContent'), args.edits)
    }
    if (pending.toolName === 'delete_file') {
      presentation.destructive = true
      presentation.confirmLabel = t('interactions.common.confirmDelete')
      presentation.sections.push({ id: 'file-operation', label: t('interactions.tool.section.operation'), text: t('interactions.tool.deleteFileNotice') })
    }
    if (pending.toolName === 'create_dir')
      presentation.sections.push({ id: 'file-operation', label: t('interactions.tool.section.operation'), text: t('interactions.tool.createDirNotice') })
  } else if (pending.toolName === 'http_request') {
    presentation.kind = 'tool'
    takeField('url', t('interactions.tool.field.url'))
    takeField('method', t('interactions.tool.field.method'))
    takeField('timeout', t('interactions.tool.field.timeout'), value => value === 0 ? t('interactions.common.unlimited') : milliseconds(value))
    takeField('followRedirects', t('interactions.tool.field.followRedirects'), boolean)
    takeField('responseType', t('interactions.tool.field.responseType'))
    takeSection('headers', 'http-headers', t('interactions.tool.field.headers'))
    takeSection('body', 'http-body', t('interactions.tool.field.body'), true)
    takeSection('auth', 'http-auth', t('interactions.tool.field.auth'))
  }

  const extra: Data = Object.create(null)
  let commandCount = presentation.sections.some(section => section.id === 'command') ? 1 : 0
  for (const [key, value] of Object.entries(args)) {
    if (consumed.has(key)) continue
    const label = Object.hasOwn(LABEL_KEYS, key) ? t(LABEL_KEYS[key]) : undefined, formatted = scalar(value)
    if (!label || formatted === undefined) { extra[key] = value; continue }
    if (['command', 'cmd', 'script'].includes(key) && typeof value === 'string') {
      commandCount += 1
      presentation.sections.push({ id: commandCount === 1 ? 'command' : `command-${commandCount}`, label, text: value, code: true })
    } else if (typeof value === 'string' && (value.length > 180 || /[\r\n]/.test(value)))
      appendValue(presentation, key, label, value)
    else presentation.fields.push({ label, value: formatted })
  }
  if (Object.keys(extra).length)
    presentation.sections.push({ id: 'arguments', label: t('interactions.tool.section.otherArgs'), tree: permissionValueTree(extra) })
}
