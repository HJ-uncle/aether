import { useState, type JSX } from 'react'
import { formatDateTime, useT } from '@renderer/core/i18n'
import type { BrowserLocalDirectoryContent } from '@shared/browser'
import { Icon } from '@renderer/ui/icons'
import { FileGlyph } from '@renderer/features/explorer/FileGlyph'
import { formatSize } from '@renderer/core/editor/preview'
import { browserAction, openLocalBrowserEntry } from './browser-store'

export function BrowserLocalDirectory({ tabId, content }: { tabId: string; content: BrowserLocalDirectoryContent }): JSX.Element {
  const t = useT()
  const [query, setQuery] = useState('')
  const [opening, setOpening] = useState<string | null>(null)
  const needle = query.trim().toLocaleLowerCase()
  const entries = needle ? content.entries.filter(entry => entry.name.toLocaleLowerCase().includes(needle)) : content.entries
  const open = (path: string): void => {
    if (opening !== null) return
    setOpening(path)
    browserAction(async () => {
      try { await openLocalBrowserEntry(tabId, path) }
      finally { setOpening(null) }
    })
  }
  return <div className="browser-directory">
    <div className="browser-directory__toolbar">
      <button type="button" className="btn" aria-label={t('browser.local.dir.parentAria')} title={t('browser.local.dir.parentAria')}
        disabled={!content.parent || opening !== null} onClick={() => content.parent && open(content.parent)}>
        <Icon name="chevron-up" size={14} /><span>{t('browser.local.dir.parent')}</span>
      </button>
      <input className="field__input browser-directory__filter" type="search" aria-label={t('browser.local.dir.filterAria')}
        placeholder={t('browser.local.dir.filterPlaceholder')} value={query} onChange={event => setQuery(event.target.value)} />
      <span className="browser-directory__count">{t('browser.local.dir.count', { count: entries.length })}</span>
    </div>
    {content.truncated ? <div className="browser-local-preview__notice" role="status">{t('browser.local.dir.truncated')}</div> : null}
    <div className="browser-directory__list">
      <table aria-label={t('browser.local.dir.tableAria')} className="browser-directory__table">
        <thead><tr><th scope="col">{t('browser.local.dir.colName')}</th><th scope="col">{t('browser.local.dir.colSize')}</th><th scope="col">{t('browser.local.dir.colModified')}</th></tr></thead>
        <tbody>{entries.map(entry => <tr key={entry.path}>
          <td><button type="button" className="browser-directory__entry" title={entry.message ?? entry.name}
            disabled={entry.kind === 'unavailable' || opening !== null} onClick={() => open(entry.path)}>
            {entry.kind === 'directory' ? <Icon name="explorer" size={16} /> : entry.kind === 'unavailable'
              ? <Icon name="alert-circle" size={16} /> : <FileGlyph name={entry.path} />}
            <span>{entry.name}</span>
          </button>{entry.message ? <span className="browser-directory__reason">{entry.message}</span> : null}</td>
          <td>{entry.kind === 'directory' ? t('browser.common.folder') : entry.size === undefined ? '—' : formatSize(entry.size)}</td>
          <td>{entry.modifiedAt === undefined ? '—' : formatDateTime(entry.modifiedAt)}</td>
        </tr>)}</tbody>
      </table>
      {entries.length === 0 ? <div className="browser-empty" role="status">
        <Icon name="explorer" size={30} /><p>{needle ? t('browser.local.dir.emptyFiltered') : t('browser.local.dir.empty')}</p>
      </div> : null}
    </div>
  </div>
}
