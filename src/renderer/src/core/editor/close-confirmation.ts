import type { ConfirmOptions } from '../../ui/ConfirmDialog'
import { t } from '../i18n'

export interface ClosableDocument {
  path: string
  name: string
  content: string
  savedContent: string
  isBinary: boolean
}

export interface CloseConfirmationHost {
  read: (path: string) => ClosableDocument | undefined
  save: (path: string) => Promise<void>
  confirm: (options: ConfirmOptions) => Promise<boolean>
  error: (message: string) => void
}

export const UNSAVED_FILE_SUMMARY_LIMIT = 5

export function formatUnsavedFileSummary(
  names: readonly string[],
  maxVisible = UNSAVED_FILE_SUMMARY_LIMIT
): { visible: string[]; extraCount: number; summary: string } {
  const visible = names.slice(0, maxVisible)
  const extraCount = Math.max(0, names.length - maxVisible)
  const summary = extraCount > 0 ? t('core.editorClose.summary', { names: visible.join(', '), count: names.length }) : visible.join('、')
  return { visible, extraCount, summary }
}

function dirty(document: ClosableDocument): boolean {
  return !document.isBinary && document.content !== document.savedContent
}

/** 所有关闭入口先完成整个集合的决策，避免批量保存到一半失败时已丢掉其它标签。 */
export async function confirmDocumentClose(
  paths: readonly string[],
  host: CloseConfirmationHost
): Promise<boolean> {
  const documents = new Map<string, ClosableDocument>()
  for (const path of paths) {
    const document = host.read(path)
    if (document) documents.set(document.path, { ...document })
  }
  const unsaved = [...documents.values()].filter(dirty)
  if (unsaved.length === 0) return true

  let saved = false
  let saveRequest: Promise<boolean> | undefined
  const { summary } = formatUnsavedFileSummary(unsaved.map((document) => `「${document.name}」`))
  const approved = await host.confirm({
    title: unsaved.length === 1 ? t('core.editorClose.titleSingle') : t('core.editorClose.titleMany', { count: unsaved.length }),
    body: t('core.editorClose.body', { summary }),
    confirmText: t('core.editorClose.discardAndClose'),
    danger: true,
    tertiary: {
      text: unsaved.length === 1 ? t('core.editorClose.saveAndClose') : t('core.editorClose.saveAllAndClose'),
      run: () => {
        // 双击保存按钮不能发出两份并发写盘请求。
        saveRequest ??= (async () => {
          try {
            for (const path of documents.keys()) {
              const latest = host.read(path)
              if (latest && dirty(latest)) await host.save(path)
            }
          } catch {
            host.error(t('core.editorClose.saveFailed'))
            return false
          }
          if ([...documents.keys()].some((path) => {
            const latest = host.read(path)
            return latest && dirty(latest)
          })) {
            host.error(t('core.editorClose.changedDuringSave'))
            return false
          }
          saved = true
          return true
        })()
        return saveRequest
      }
    }
  })
  if (!approved) return false

  // 弹窗/写盘期间也可能收到外部模型编辑。用户只批准丢弃当时那一版，不能顺带丢弃新输入。
  for (const [path, snapshot] of documents) {
    const latest = host.read(path)
    if (latest && dirty(latest) && (saved || !dirty(snapshot) || latest.content !== snapshot.content)) {
      host.error(t('core.editorClose.changedDuringConfirm'))
      return false
    }
  }
  return true
}
