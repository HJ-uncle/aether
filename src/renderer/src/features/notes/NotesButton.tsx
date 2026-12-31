import { lazy, Suspense, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Icon, IconProvider } from '@renderer/ui/icons'
import { toast } from '@renderer/core/toast'
import { useT } from '@renderer/core/i18n'
import { insertNote } from './insert'
import { loadQuickNotes, recordNoteUsed, setActiveNoteId, type Note } from './useNotebook'
import './notes.css'

const Notes = lazy(() => import('./Notes'))

export function NotesButton() {
  const t = useT()
  const [open, setOpen] = useState(false)
  const [hoverPos, setHoverPos] = useState<{ left: number; bottom: number } | null>(null)
  const [quickNotes, setQuickNotes] = useState<Note[]>([])
  const button = useRef<HTMLButtonElement>(null)
  const panel = useRef<() => void>(null)
  const closeTimer = useRef<number | undefined>(undefined)

  useEffect(() => () => clearTimeout(closeTimer.current), [])

  function cancelClose() {
    clearTimeout(closeTimer.current)
  }

  function scheduleClose() {
    clearTimeout(closeTimer.current)
    closeTimer.current = window.setTimeout(() => setHoverPos(null), 160)
  }

  function openHover() {
    if (open) return
    cancelClose()
    const rect = button.current?.getBoundingClientRect()
    if (!rect) return
    setQuickNotes(loadQuickNotes(5))
    const left = Math.max(8, Math.min(rect.left, window.innerWidth - 276))
    const bottom = window.innerHeight - rect.top + 8
    setHoverPos({ left, bottom })
  }

  function openNote(id?: string) {
    cancelClose()
    setHoverPos(null)
    if (id) setActiveNoteId(id)
    setOpen(true)
  }

  function quickInsert(item: Note) {
    const result = insertNote(item.text)
    if (result.ok) {
      recordNoteUsed(item.id)
      setHoverPos(null)
    } else {
      toast.info(result.reason ?? t('notes.button.openComposerFirst'))
    }
  }

  return <>
    <button ref={button} type="button" className="notes-trigger" title={t('notes.title')} aria-label={t('notes.title')}
      aria-expanded={open}
      onMouseEnter={openHover}
      onMouseLeave={scheduleClose}
      onClick={() => {
        cancelClose()
        setHoverPos(null)
        if (!open) setOpen(true)
        else if (panel.current) panel.current()
        else setOpen(false)
      }}><Icon name="sticky-note" size={14} /></button>
    {!open && hoverPos && createPortal(
      <div className="notes-hover-card" style={{ left: hoverPos.left, bottom: hoverPos.bottom }}
        role="region" aria-label={t('notes.button.quickNotes')}
        onMouseEnter={cancelClose}
        onMouseLeave={scheduleClose}>
        <div className="notes-hover-card__head">
          <span>{t('notes.button.quickNotes')}</span>
          <button type="button" className="notes-hover-card__all" onClick={() => openNote()}>{t('notes.button.all')}</button>
        </div>
        {quickNotes.length ? (
          <div className="notes-hover-card__list">
            {quickNotes.map(item => {
              const [title, body] = item.text.slice(0, 160).trimStart().split(/\n(.+)/s)
              return (
                <div className="notes-hover-card__row" key={item.id}>
                  <button type="button" className="notes-hover-card__item" onClick={() => openNote(item.id)}>
                    <strong>{item.pinned && <Icon name="pin" size={11} />}{title || t('notes.newNote')}</strong>
                    {body?.trim() && <span>{body.trim()}</span>}
                  </button>
                  <button type="button" className="notes-hover-card__insert" title={t('notes.insertToComposer')}
                    aria-label={t('notes.button.insertAria', { title: title || t('notes.title') })}
                    onClick={() => quickInsert(item)}>
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <path d="M3 12h13m-5-5 5 5-5 5M20 5v14" />
                    </svg>
                  </button>
                </div>
              )
            })}
          </div>
        ) : (
          <button type="button" className="notes-hover-card__empty" onClick={() => openNote()}>
            {t('notes.button.emptyHint')}
          </button>
        )}
      </div>,
      document.body
    )}
    {open && createPortal(<Suspense fallback={null}><IconProvider variant="outline">
      <Notes panel={panel} close={inserted => { setOpen(false); if (!inserted) button.current?.focus() }} />
    </IconProvider></Suspense>, document.body)}
  </>
}
