import { ErrorText } from '@renderer/ui/ErrorText'
import { useEffect, useRef, useState, type JSX } from 'react'
import { useT } from '@renderer/core/i18n'
import type { BrowserLocalFileContent, BrowserTabState } from '@shared/browser'
import { TextPreview } from '@renderer/core/editor/TextPreview'
import { formatSize } from '@renderer/core/editor/preview'
import { FilePreview } from '../editor/FilePreview'
import { Icon } from '@renderer/ui/icons'
import { FileGlyph } from '@renderer/features/explorer/FileGlyph'
import { Spinner } from '@renderer/ui/ui-primitives'
import { BrowserLocalDirectory } from './BrowserLocalDirectory'
import { DocumentMenuProvider, useDocumentContextMenu } from '@renderer/core/editor/useDocumentContextMenu'

/** A file tab reads only its own main-process grant; text never becomes page markup. */
export function BrowserLocalPreview({ tab }: { tab: BrowserTabState }): JSX.Element {
  return <DocumentMenuProvider value={{ identity: `${tab.tabId}:${tab.navigationId}`, path: tab.localFile?.path }}>
    <BrowserLocalPreviewContent tab={tab} />
  </DocumentMenuProvider>
}

function BrowserLocalPreviewContent({ tab }: { tab: BrowserTabState }): JSX.Element {
  const t = useT()
  const host = useRef<HTMLElement>(null)
  const { menu } = useDocumentContextMenu(host, { active: tab.localFile?.kind !== 'directory', hasContent: false,
    getContentRoot: () => host.current?.querySelector<HTMLElement>('.browser-local-preview__binary') ?? null })
  const [result, setResult] = useState<{ key: string; content?: BrowserLocalFileContent; error?: string } | null>(null)
  const [attempt, setAttempt] = useState(0)
  const key = `${tab.tabId}:${tab.navigationId}:${attempt}`
  useEffect(() => {
    let active = true
    void window.aether.browser.readLocalFile(tab.tabId).then(content => {
      if (active) setResult({ key, content })
    }).catch((reason: unknown) => {
      if (active) setResult({ key, error: reason instanceof Error ? reason.message : String(reason) })
    })
    return () => { active = false }
  }, [tab.tabId, key])
  const current = result?.key === key ? result : null
  const file = tab.localFile!
  const content = current?.content
  return <section ref={host} tabIndex={0} className="browser-local-preview" aria-label={t('browser.common.localPreviewTitle')}>
    <div className="browser-local-preview__info">
      {file.kind === 'directory' ? <Icon name="explorer" size={14} /> : <FileGlyph name={file.path} size={14} />}
      <span className="browser-local-preview__name" title={file.path}>{file.name}</span>
      <span>{file.kind === 'directory' ? t('browser.common.folder') : formatSize(content && content.kind !== 'directory' ? content.size : file.size)}</span>
      {content?.kind === 'text' ? <span>{t('browser.local.preview.readOnly', { encoding: content.encoding })}</span> : null}
    </div>
    {!current ? <div className="browser-empty" role="status"><Spinner size={20} /><span>{t('browser.local.preview.loading')}</span></div>
      : current.error ? <div className="browser-empty" role="alert">
        <Icon name="alert-circle" size={28} /><p><ErrorText message={current.error} /></p>
        <button type="button" className="btn" onClick={() => setAttempt(value => value + 1)}>{t('browser.local.preview.reload')}</button>
      </div>
      : content?.kind === 'directory' ? <BrowserLocalDirectory key={content.path} tabId={tab.tabId} content={content} />
      : content?.kind === 'text' ? <>
        {content.truncated ? <div className="browser-local-preview__notice" role="status">{t('browser.local.preview.truncated')}</div> : null}
        <div className="browser-local-preview__text"><TextPreview key={key} content={content.text} name={file.name} /></div>
      </> : content?.kind === 'binary' ? <div className="browser-local-preview__binary">
        {file.name.toLowerCase().endsWith('.svg')
          ? <img className="browser-local-preview__image" src={`data:image/svg+xml;base64,${content.base64}`} alt={file.name} />
          : <FilePreview key={key} name={file.name} path={file.path} groupId={`browser:${tab.tabId}`} base64={content.base64} size={content.size} />}
      </div> : null}
    {menu}
  </section>
}
