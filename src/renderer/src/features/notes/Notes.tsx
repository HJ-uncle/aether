import { memo, useEffect, useImperativeHandle, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type Ref } from 'react'
import { Icon, type IconName } from '@renderer/ui/icons'
import { ContextMenu, type ContextMenuItem } from '@renderer/ui/ContextMenu'
import { readClipboardText } from '@renderer/core/clipboard'
import { formatDateTime, useI18n, useT } from '@renderer/core/i18n'
import { useFrame } from './useFrame'
import { useNotebook, type Note } from './useNotebook'
import { insertNote } from './insert'
import { useNotePolish } from './polish'
import { computeNoteInlineDiff } from './diff'
import './notes.css'

function Tool({ name, label, action, pressed, disabled }: {
  name: IconName; label: string; action: () => void; pressed?: boolean; disabled?: boolean
}) {
  const t = useT()
  return <button type="button" aria-label={label} title={name === 'sparkles' ? t('notes.tool.polishTitle') : label} aria-pressed={pressed} disabled={disabled} onClick={action}>
    <Icon name={name} size={16} />
  </button>
}

type Preview = { start: number; end: number; original: string; result: string }

const Summary = memo(function Summary({ text, modified, pinned }: { text: string; modified: number; pinned: boolean }) {
  const { t, locale } = useI18n()
  const [title, body] = text.slice(0, 220).trimStart().split(/\n(.+)/s)
  return <>
    <strong>{pinned && <Icon name="pin" size={12} />}{title || t('notes.newNote')}</strong>
    {body?.trim() && <span>{body.trim()}</span>}
    {text && <time>{formatDateTime(modified, { month: 'numeric', day: 'numeric' }, locale)}</time>}
  </>
})

export default function Notes({ panel, close }: { panel: Ref<() => void>; close: (inserted: boolean) => void }) {
  const { t, locale } = useI18n()
  const { frame, handle } = useFrame()
  const book = useNotebook()
  const { note } = book
  const [query, setQuery] = useState('')
  const [list, setList] = useState<boolean>()
  const compact = frame.width < 490
  const visible = compact ? list === true && !book.error : list !== false
  const editor = useRef<HTMLTextAreaElement>(null)
  const confirmBtn = useRef<HTMLButtonElement>(null)
  const [message, setMessage] = useState('')
  const [deleteTarget, setDeleteTarget] = useState<{ id: string; source: 'row' | 'header' | 'clear' } | null>(null)
  const [preview, setPreview] = useState<Preview>()
  const [showDiff, setShowDiff] = useState(true)
  const diffSegments = useMemo(
    () => (preview?.result && showDiff ? computeNoteInlineDiff(preview.original, preview.result) : null),
    [preview, showDiff]
  )
  const [menu, setMenu] = useState<{ x: number; y: number; items: ContextMenuItem[]; keepFocus?: boolean } | null>(null)
  const request = useRef<AbortController | null>(null)
  const polish = useNotePolish()
  const blank = !note.text.trim()
  const term = query.trim().toLowerCase()
  const matches = term ? book.notes.filter(n => n.text.toLowerCase().includes(term)) : book.notes
  useEffect(() => () => request.current?.abort(), [])
  useEffect(() => {
    if (!message) return
    const timer = setTimeout(() => setMessage(''), 5000)
    return () => clearTimeout(timer)
  }, [message])
  useEffect(() => {
    if (!deleteTarget) return
    const frameId = requestAnimationFrame(() => confirmBtn.current?.focus({ preventScroll: true }))
    return () => cancelAnimationFrame(frameId)
  }, [deleteTarget])
  function dismiss() { if (book.flush()) close(false) }
  useImperativeHandle(panel, () => dismiss)
  function reset() {
    request.current?.abort()
    setPreview(undefined)
    setDeleteTarget(null)
    setMessage('')
  }
  function requestDelete(target: Note, source: 'row' | 'header') {
    if (deleteTarget?.id === target.id && deleteTarget.source === source) {
      setDeleteTarget(null)
      return
    }
    if (target.id === note.id) reset()
    setDeleteTarget({ id: target.id, source })
  }
  function confirmDelete(targetId: string) {
    if (!book.remove(targetId)) return
    if (targetId === note.id) reset()
    else setDeleteTarget(null)
  }
  function confirmClear(targetId: string) {
    if (targetId === note.id) {
      reset()
      book.update({ text: '' })
      requestAnimationFrame(() => editor.current?.focus())
    } else {
      setDeleteTarget(null)
    }
  }
  function select(id?: string) {
    if (!book.select(id)) return
    reset()
    if (!id) setQuery('')
    if (compact) setList(undefined)
    requestAnimationFrame(() => editor.current?.focus())
  }
  function range() {
    const el = editor.current
    const selected = el && el.selectionStart !== el.selectionEnd
    const start = selected ? el.selectionStart : 0
    const end = selected ? el.selectionEnd : note.text.length
    return { start, end, text: note.text.slice(start, end) }
  }
  async function run() {
    reset()
    const { start, end, text } = range()
    if (!text.trim()) return setMessage(t('notes.editor.selectTextToPolish'))
    const controller = new AbortController()
    request.current = controller
    setPreview({ start, end, original: text, result: '' })
    try {
      const result = await polish(text, controller.signal)
      if (controller.signal.aborted) return
      if (result.trim() === text.trim()) {
        setPreview(undefined)
        setMessage(t('notes.editor.polishUnchanged'))
        editor.current?.focus()
        return
      }
      setPreview({ start, end, original: text, result })
    } catch (error) {
      if (controller.signal.aborted) return
      setPreview(undefined)
      setMessage(error instanceof Error ? error.message : t('notes.editor.polishFailed'))
    }
  }
  function accept(append: boolean) {
    if (!preview?.result) return
    const { start, end, result } = preview
    const text = append ? `${note.text}\n\n${result}` : note.text.slice(0, start) + result + note.text.slice(end)
    book.update({ text })
    reset()
    requestAnimationFrame(() => {
      const pos = append ? text.length : start + result.length
      editor.current?.focus()
      editor.current?.setSelectionRange(pos, pos)
      if (append && editor.current) editor.current.scrollTop = editor.current.scrollHeight
    })
  }
  function insert(text = range().text, targetId = note.id) {
    if (!book.flush()) return
    const result = insertNote(text)
    if (result.ok) {
      book.markUsed(targetId)
      close(true)
    }
    else setMessage(result.reason ?? t('notes.editor.openComposerOrCopy'))
  }
  async function copy(text = range().text, targetId = note.id) {
    try {
      await navigator.clipboard.writeText(text)
      book.markUsed(targetId)
      setMessage(t('notes.editor.copied'))
    }
    catch { setMessage(t('notes.editor.copyFailed')) }
  }
  function openRowMenu(event: ReactMouseEvent, item: Note) {
    event.preventDefault()
    const hasText = Boolean(item.text.trim())
    const items: ContextMenuItem[] = [
      { id: 'insert', label: t('notes.insertToComposer'), disabled: !hasText || !!preview, onSelect: () => insert(item.text, item.id) },
      { id: 'copy', label: t('notes.menu.copyAll'), disabled: !hasText, onSelect: () => void copy(item.text, item.id) },
      { id: 'pin', label: item.pinned ? t('notes.unpin') : t('notes.pin'), onSelect: () => book.updateById(item.id, { pinned: !item.pinned }) },
      { id: 'duplicate', label: t('notes.menu.duplicate'), separatorBefore: true, disabled: !hasText, onSelect: () => {
        if (book.createWithText(item.text)) {
          reset()
          requestAnimationFrame(() => editor.current?.focus())
        }
      } },
      { id: 'delete', label: t('notes.delete'), danger: true, separatorBefore: true, onSelect: () => requestDelete(item, 'row') },
    ]
    setMenu({ x: event.clientX, y: event.clientY, items })
  }
  function openEditorMenu(event: ReactMouseEvent<HTMLTextAreaElement>) {
    event.preventDefault()
    const el = editor.current
    if (!el) return
    const start = el.selectionStart
    const end = el.selectionEnd
    const hasSelection = start !== end
    const selectedText = hasSelection ? note.text.slice(start, end) : ''
    const canEdit = !preview
    const replaceRange = (replacement: string) => {
      const next = note.text.slice(0, start) + replacement + note.text.slice(end)
      setDeleteTarget(null)
      book.update({ text: next })
      requestAnimationFrame(() => {
        const pos = start + replacement.length
        el.focus()
        el.setSelectionRange(pos, pos)
      })
    }
    const paste = async () => {
      try {
        const clip = await readClipboardText()
        if (clip) replaceRange(clip)
      } catch {
        setMessage(t('notes.editor.pasteFailed'))
      }
    }
    const items: ContextMenuItem[] = hasSelection ? [
      { id: 'insert-sel', label: t('notes.menu.insertSelection'), disabled: !selectedText.trim() || !!preview, onSelect: () => insert(selectedText, note.id) },
      { id: 'polish-sel', label: t('notes.menu.polishSelection'), disabled: !selectedText.trim() || !!preview, onSelect: () => void run() },
      { id: 'copy-sel', label: t('notes.menu.copy'), hint: 'Ctrl+C', separatorBefore: true, onSelect: () => void copy(selectedText, note.id) },
      { id: 'cut-sel', label: t('notes.menu.cut'), hint: 'Ctrl+X', disabled: !canEdit, onSelect: () => {
        void copy(selectedText, note.id)
        replaceRange('')
      } },
      { id: 'paste', label: t('notes.menu.paste'), hint: 'Ctrl+V', disabled: !canEdit, onSelect: () => void paste() },
      { id: 'split', label: t('notes.menu.splitToNewNote'), separatorBefore: true, disabled: !selectedText.trim(), onSelect: () => {
        if (book.createWithText(selectedText)) {
          reset()
          requestAnimationFrame(() => editor.current?.focus())
        }
      } },
      { id: 'select-all', label: t('notes.menu.selectAll'), hint: 'Ctrl+A', separatorBefore: true, onSelect: () => { el.focus(); el.select() } },
    ] : [
      { id: 'insert-all', label: t('notes.menu.insertAll'), disabled: blank || !!preview, onSelect: () => insert(note.text, note.id) },
      { id: 'polish-all', label: t('notes.menu.polishAll'), disabled: blank || !!preview, onSelect: () => void run() },
      { id: 'copy-all', label: t('notes.menu.copyAll'), separatorBefore: true, disabled: blank, onSelect: () => void copy(note.text, note.id) },
      { id: 'paste', label: t('notes.menu.paste'), hint: 'Ctrl+V', disabled: !canEdit, onSelect: () => void paste() },
      { id: 'select-all', label: t('notes.menu.selectAll'), hint: 'Ctrl+A', separatorBefore: true, disabled: blank, onSelect: () => { el.focus(); el.select() } },
      { id: 'clear', label: t('notes.menu.clearBody'), danger: true, separatorBefore: true, disabled: blank || !canEdit, onSelect: () => {
        reset()
        setDeleteTarget({ id: note.id, source: 'clear' })
      } },
    ]
    // 文本框失焦会隐藏选区，右键菜单需要保持编辑器焦点让选中区域持续可见。
    setMenu({ x: event.clientX, y: event.clientY, items, keepFocus: true })
  }
  return <section className="notes" style={frame} role="dialog" aria-label={t('notes.title')} onKeyDown={event => {
    if (event.key !== 'Escape' || event.nativeEvent.isComposing) return
    event.stopPropagation()
    if (deleteTarget) setDeleteTarget(null)
    else if (preview) reset()
    else if (term) setQuery('')
    else dismiss()
  }}>
    <div className="notes-frame">
    <header {...handle('')}>
      <Tool name="layout-panel-left" label={t('notes.tool.list')} pressed={visible} action={() => setList(visible ? (compact ? undefined : false) : (compact ? true : undefined))} />
      {!compact && <strong>{t('notes.title')}</strong>}
      <Tool name="sticky-note-plus" label={t('notes.newNote')} action={() => select()} />
      <span className="notes-gap" />
      {!(compact && visible) && <>
      <Tool name="pin-outline" label={note.pinned ? t('notes.unpin') : t('notes.pin')} pressed={note.pinned} action={() => book.update({ pinned: !note.pinned })} />
      <Tool name="trash" label={t('notes.tool.delete')} pressed={deleteTarget?.source === 'header'} action={() => requestDelete(note, 'header')} />
      {!preview && <>
        <Tool name="sparkles" label={t('notes.tool.polish')} disabled={blank} action={run} />
        <Tool name="copy" label={t('notes.tool.copySelectionOrAll')} disabled={blank} action={() => void copy()} />
        <button className="notes-main" disabled={blank} onClick={() => insert()} aria-label={t('notes.insertToComposer')} title={t('notes.tool.insertTitle')}>{t('notes.tool.insert')}</button>
      </>}
      </>}
      <Tool name="close" label={t('notes.tool.close')} action={dismiss} />
    </header>
    {(deleteTarget?.source === 'header' || deleteTarget?.source === 'clear') && (
      <div className="notes-delete-popover" role="alertdialog" aria-label={deleteTarget.source === 'clear' ? t('notes.confirm.clearAria') : t('notes.confirm.deleteAria')}>
        <strong>{deleteTarget.source === 'clear' ? t('notes.confirm.clearQuestion') : t('notes.confirm.deleteQuestion')}</strong>
        <button type="button" onClick={() => setDeleteTarget(null)}>{t('notes.cancel')}</button>
        <button ref={confirmBtn} type="button" className="notes-danger" onClick={() => deleteTarget.source === 'clear' ? confirmClear(deleteTarget.id) : confirmDelete(deleteTarget.id)}>
          {deleteTarget.source === 'clear' ? t('notes.confirm.clear') : t('notes.confirm.delete')}
        </button>
      </div>
    )}
    <div className="notes-body">
      {visible && <aside>
        <label><Icon name="search" size={15} /><input type="search" placeholder={t('notes.list.search')} aria-label={t('notes.list.search')} value={query} onChange={e => { setDeleteTarget(null); setQuery(e.target.value) }} /></label>
        <div className="notes-scroll">
          {[true,false].map(pinned => {
            const items = matches.filter(n => n.pinned === pinned)
            return items.map(n => deleteTarget?.source === 'row' && deleteTarget.id === n.id ? (
              <div className="notes-row notes-row--confirm" key={n.id} role="alertdialog" aria-label={t('notes.confirm.deleteAria')}>
                <strong>{t('notes.confirm.deleteShortQuestion')}</strong>
                <button type="button" onClick={() => setDeleteTarget(null)}>{t('notes.cancel')}</button>
                <button ref={confirmBtn} type="button" className="notes-danger" onClick={() => confirmDelete(n.id)}>{t('notes.delete')}</button>
              </div>
            ) : <div className="notes-row" key={n.id} onContextMenu={event => openRowMenu(event, n)}>
              <button className="notes-item" aria-current={note.id === n.id} onClick={() => select(n.id)} title={formatDateTime(n.modified, { dateStyle: 'long', timeStyle: 'short' }, locale)}>
                <Summary text={n.text} modified={n.modified} pinned={pinned} />
              </button>
              {n.text.trim() && !preview && <button className="notes-quick" title={t('notes.list.insertNoteTitle')} aria-label={t('notes.list.insertNoteAria', { title: n.text.slice(0, 40).split('\n')[0] })} onClick={() => insert(n.text, n.id)}>
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M3 12h13m-5-5 5 5-5 5M20 5v14" />
                </svg>
              </button>}
            </div>)
          })}
          {!matches.length && <p>{t('notes.list.empty')}</p>}
        </div>
      </aside>}
      <div className="notes-paper" hidden={compact && visible}>
        <textarea key={note.id} autoFocus ref={editor} aria-label={t('notes.editor.bodyAria')} readOnly={!!preview} value={note.text}
          onContextMenu={openEditorMenu}
          onKeyDown={event => {
            if ((event.ctrlKey || event.metaKey) && event.key === 'Enter' && !event.nativeEvent.isComposing && !preview && !blank) {
              event.preventDefault()
              event.stopPropagation()
              if (!event.repeat) insert()
            }
          }}
          placeholder={t('notes.editor.placeholder')} onChange={e => { setDeleteTarget(null); book.update({ text: e.target.value }) }} />
        {book.warning && <p role="alert">{book.warning}</p>}
        {book.error && <p role="alert">{book.error} <button onClick={book.flush}>{t('notes.retry')}</button></p>}

        {preview && <div className="notes-preview" role="status">
          {!preview.result ? t('notes.preview.polishing') : diffSegments ? diffSegments.map((segment, index) => (
            segment.type === 'ins' ? <ins key={index}>{segment.text}</ins>
            : segment.type === 'del' ? <del key={index}>{segment.text}</del>
            : <span key={index}>{segment.text}</span>
          )) : preview.result}
        </div>}
        {preview && <div className="notes-actions">
          <button onClick={reset}>{t('notes.cancel')}</button>
          {preview.result && (
            <button type="button" className="notes-diff-toggle" aria-pressed={showDiff} onClick={() => setShowDiff(value => !value)}>
              {t('notes.preview.compareDiff')}
            </button>
          )}
          <span className="notes-gap" />
          <button disabled={!preview.result} onClick={() => accept(true)}>{t('notes.preview.append')}</button>
          <button className="notes-main" disabled={!preview.result} onClick={() => accept(false)}>{t('notes.preview.replace')}</button>
        </div>}
      </div>
    </div>
    {message && <p role="status">{message}</p>}
    </div>
    {menu && <ContextMenu x={menu.x} y={menu.y} items={menu.items} keepFocus={menu.keepFocus} onClose={() => setMenu(null)} />}
    {['n','s','e','w','ne','nw','se','sw'].map(edge => <div key={edge} className={`notes-edge edge-${edge}`} style={{ cursor: `${edge}-resize` }} {...handle(edge)} />)}
  </section>
}
