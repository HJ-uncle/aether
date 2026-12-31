import { useEffect, useId, useMemo, useRef, useState, type JSX } from 'react'
import { Dialog } from '@renderer/ui/Dialog'
import { Icon } from '@renderer/ui/icons'
import type { GitPickItem } from './GitPickDialog'
import { useT } from '@renderer/core/i18n'
import './git-pick-dialog.css'
import './git-multi-pick-dialog.css'

/** Git multi-picker dialog with native checkboxes for keyboard selection. */
export function GitMultiPickDialog({
  open = true,
  title,
  description,
  items,
  searchPlaceholder,
  searchLabel,
  footerHint,
  onPick,
  onClose
}: {
  open?: boolean
  title: string
  description?: string
  items: GitPickItem[]
  searchPlaceholder?: string
  searchLabel?: string
  footerHint?: string
  onPick: (ids: string[]) => void
  onClose: () => void
}): JSX.Element {
  const t = useT()
  const resolvedSearchPlaceholder = searchPlaceholder ?? t('git.pick.searchPlaceholder')
  const resolvedSearchLabel = searchLabel ?? t('git.pick.searchLabel')
  const [keyword, setKeyword] = useState('')
  const [selected, setSelected] = useState<Set<string>>(() => new Set())
  const inputRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const id = useId()
  useEffect(() => {
    if (!open) return
    setKeyword('')
    setSelected(new Set())
    inputRef.current?.focus({ preventScroll: true })
  }, [open, title])
  const selectedIds = items.filter(item => selected.has(item.id)).map(item => item.id)
  const filtered = useMemo(() => {
    const query = keyword.trim().toLowerCase()
    return items.filter(
      (item) =>
        !query ||
        [item.id, item.label, item.hint, item.description].some((value) =>
          value?.toLowerCase().includes(query)
        )
    )
  }, [items, keyword])
  const focusOption = (index: number): void => {
    listRef.current?.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')[index]?.focus()
  }
  return (
    <Dialog
      open={open}
      title={title}
      width={560}
      className="git-dialog git-pickdlg git-multipick"
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>
            {t('git.common.cancel')}
          </button>
          <button
            type="button"
            className="btn btn--primary"
            disabled={selectedIds.length === 0}
            onClick={() => onPick(selectedIds)}
          >
            {t('git.multiPick.confirmCount', { count: selectedIds.length })}
          </button>
        </>
      }
    >
      <div className="git-pickdlg__body">
        {description ? <div id={`${id}-description`} className="git-pickdlg__description">{description}</div> : null}
        <div className="git-pickdlg__search ui-input-shell">
          <Icon name="search" size={16} />
          <input
            ref={inputRef}
            className="git-pickdlg__input ui-input-field"
            aria-label={resolvedSearchLabel}
            aria-controls={`${id}-list`}
            aria-describedby={description ? `${id}-description` : undefined}
            placeholder={resolvedSearchPlaceholder}
            autoComplete="off"
            spellCheck={false}
            value={keyword}
            onChange={(event) => setKeyword(event.target.value)}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || event.key !== 'ArrowDown') return
              event.preventDefault(); focusOption(0)
            }}
          />
          {keyword ? <button type="button" className="git-pickdlg__clear" aria-label={t('git.pick.clearSearch')}
            onClick={() => { setKeyword(''); inputRef.current?.focus() }}>
            <Icon name="close" size={14} />
          </button> : null}
        </div>
        <div className="git-multipick__selection">
          <span role="status">
            {t('git.multiPick.selectedProgress', { selected: selectedIds.length, total: items.length })}
          </span>
          <button
            type="button"
            className="btn"
            disabled={filtered.length === 0 || filtered.every(item => selected.has(item.id))}
            // Filtering should not discard choices already made in another search.
            onClick={() => setSelected(previous => new Set([...previous, ...filtered.map(item => item.id)]))}
          >
            {keyword ? t('git.multiPick.selectAllMatched') : t('git.multiPick.selectAll')}
          </button>
          <button type="button" className="btn" disabled={selectedIds.length === 0} onClick={() => setSelected(new Set())}>
            {t('git.multiPick.clear')}
          </button>
        </div>
        <div ref={listRef} id={`${id}-list`} role="group" aria-label={t('git.pick.optionsAria', { title })} className="git-pickdlg__list">
          {filtered.length === 0 ? (
            <div className="git-pickdlg__empty" role="status">{keyword ? t('git.pick.noMatches') : t('git.pick.empty')}</div>
          ) : (
            filtered.map((item, index) => (
              <label key={item.id} className={`git-pickdlg__item${item.description ? ' git-pickdlg__item--tall' : ''}${selected.has(item.id) ? ' is-selected' : ''}`}>
                <input
                  className="git-multipick__checkbox"
                  type="checkbox"
                  checked={selected.has(item.id)}
                  aria-label={item.label ?? item.id}
                  onKeyDown={(event) => {
                    if (event.nativeEvent.isComposing) return
                    if (event.key === 'ArrowDown') {
                      event.preventDefault(); focusOption(Math.min(index + 1, filtered.length - 1))
                    } else if (event.key === 'ArrowUp') {
                      event.preventDefault()
                      if (index === 0) inputRef.current?.focus()
                      else focusOption(index - 1)
                    }
                  }}
                  onChange={(event) =>
                    setSelected((previous) => {
                      const next = new Set(previous)
                      if (event.target.checked) next.add(item.id)
                      else next.delete(item.id)
                      return next
                    })
                  }
                />
                {item.icon ? <span className="git-pickdlg__item-icon"><Icon name={item.icon} size={16} /></span> : null}
                <span className="git-pickdlg__item-main">
                  <span className="git-pickdlg__item-row">
                    <span className="git-pickdlg__item-label" title={item.label ?? item.id}>{item.label ?? item.id}</span>
                    {item.hint ? <span className="git-pickdlg__item-hint" title={item.hint}>{item.hint}</span> : null}
                  </span>
                  {item.description ? <span className="git-pickdlg__item-desc" title={item.description}>{item.description}</span> : null}
                </span>
              </label>
            ))
          )}
        </div>
        {footerHint ? <div className="git-pickdlg__footer-hint">{footerHint}</div> : null}
      </div>
    </Dialog>
  )
}
