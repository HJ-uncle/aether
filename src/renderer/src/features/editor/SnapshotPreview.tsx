import { useState, type JSX } from 'react'
import { previewKindFor } from '@renderer/core/editor/preview'
import { useT } from '@renderer/core/i18n'
import { PreviewHeaderTargets } from '../documents/preview-controls'
import { FilePreview } from './FilePreview'
import './snapshot-preview.css'

type Snapshot = { base64: string; size: number }
type View = 'before' | 'after' | 'both'
interface SnapshotPreviewProps {
  path: string
  oldPath?: string
  before?: Snapshot
  after?: Snapshot
  active?: boolean
}

/** Only immutable bytes belong here. Never reopen a historical path on disk. */
export function SnapshotPreview({ path, oldPath, before, after, active = true }: SnapshotPreviewProps): JSX.Element {
  const t = useT()
  const [choice, setChoice] = useState<View>()
  const view = !before ? 'after' : !after ? 'before' : choice ?? (previewKindFor(path) === 'image' ? 'both' : 'after')
  const labels = { before: t('editor.snapshot.before'), after: t('editor.snapshot.after'), both: t('editor.snapshot.both') }
  const pane = (side: 'before' | 'after', file: string, snapshot?: Snapshot): JSX.Element | null => {
    if (!snapshot || (view !== 'both' && view !== side)) return null
    return <section key={side} aria-label={labels[side]} className="snapshot-preview__pane" data-side={side}>
      {view === 'both' || !before || !after ? <strong>{labels[side]}</strong> : null}
      <FilePreview name={file.split(/[\\/]/).pop() || file} path={file} groupId={`snapshot-${side}`}
        base64={snapshot.base64} size={snapshot.size} active={active} />
    </section>
  }
  return <div className="snapshot-preview">
    {before && after ? <div className="snapshot-preview__choices" role="group" aria-label={t('editor.snapshot.view')}>
      {(['before', 'after', 'both'] as const).map(mode => <button key={mode} type="button"
        aria-pressed={view === mode} onClick={() => setChoice(mode)}>{labels[mode]}</button>)}
    </div> : null}
    <div className="snapshot-preview__panes">
      <PreviewHeaderTargets.Provider value={undefined}>
        {pane('before', oldPath || path, before)}
        {pane('after', path, after)}
      </PreviewHeaderTargets.Provider>
    </div>
  </div>
}
