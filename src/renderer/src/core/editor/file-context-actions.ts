import { writeClipboardText } from '../clipboard'
import { fileIdentity } from './file-identity'
import { ipcErrorMessage } from '../ipc-error'
import { toast } from '../toast'

/** 工作区外的文件保留绝对路径；不可把盘符大小写差异误判成工作区外。 */
import { t } from '../i18n'
export function relativeFilePath(root: string | null, filePath: string): string {
  if (!root) return filePath
  const base = root.replace(/\\/g, '/').replace(/\/+$/, '')
  const normalized = filePath.replace(/\\/g, '/')
  const baseKey = fileIdentity(root).replace(/\/+$/, '')
  const fileKey = fileIdentity(normalized).replace(/\/+$/, '')
  if (fileKey === baseKey) return '.'
  return fileKey.startsWith(`${baseKey}/`) ? normalized.slice(base.length + 1) : filePath
}

export async function copyFilePaths(paths: readonly string[], root?: string | null): Promise<void> {
  try {
    const text = paths.map((path) =>
      root === undefined ? path : relativeFilePath(root, path)).join('\n')
    await writeClipboardText(text)
    toast.success(paths.length === 1 ? t('core.fileContext.pathCopied') : t('core.fileContext.pathsCopied', { count: paths.length }))
  } catch (error) {
    toast.error(t('core.fileContext.copyPathFailed', { error: ipcErrorMessage(error) }))
  }
}

export async function revealFile(filePath: string): Promise<void> {
  try {
    await window.aether.fs.reveal(filePath)
  } catch (error) {
    toast.error(t('core.fileContext.revealFailed', { error: ipcErrorMessage(error) }))
  }
}
