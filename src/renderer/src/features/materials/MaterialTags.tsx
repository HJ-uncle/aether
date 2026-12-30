import { ErrorText } from '@renderer/ui/ErrorText'
import { useT } from '@renderer/core/i18n'
import { useId, useState, type KeyboardEvent, type JSX } from 'react'
import { Icon } from '@renderer/ui/icons'
import { MATERIAL_MAX_TAGS_PER_CARD, MATERIAL_TAG_MAX_LENGTH, materialTagKey, normalizeMaterialTags } from './material-tags-contract'

export function MaterialTagEditor({ labels, suggestions, disabled, onChange }: {
  labels: readonly string[]; suggestions: readonly string[]; disabled: boolean; onChange: (labels: readonly string[]) => void
}): JSX.Element {
  const t = useT()
  const id = useId(), [draft, setDraft] = useState(''), [error, setError] = useState('')
  const add = (label = draft): void => {
    try {
      if (!label.trim()) return
      onChange(normalizeMaterialTags([...labels, label]).labels)
      setDraft(''); setError('')
    } catch (cause) { setError(cause instanceof Error ? cause.message : t('materials.tags.invalid')) }
  }
  const keyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key === 'Enter' || event.key === ',') { event.preventDefault(); add() }
    else if (event.key === 'Backspace' && !draft && labels.length) { event.preventDefault(); onChange(labels.slice(0, -1)) }
  }
  const keys = new Set(labels.map(materialTagKey))
  const suggested = [...new Map(suggestions.map(label => [materialTagKey(label), label] as const)).values()]
    .filter(label => !keys.has(materialTagKey(label)) && materialTagKey(label).includes(materialTagKey(draft)))
    .slice(0, 8)
  return <div className="material-field">
    <label htmlFor={id}>{t('materials.tags.customLabel')} <span className="material-hint">{t('materials.tags.optionalLimit', { max: MATERIAL_MAX_TAGS_PER_CARD })}</span></label>
    {!!labels.length && <div className="material-tags" role="group" aria-label={t('materials.tags.selectedAria')}>
      {labels.map(label => <span className="material-tag" key={materialTagKey(label)}>{label}
        <button type="button" disabled={disabled} aria-label={t('materials.tags.removeAria', { label })} onClick={() => onChange(labels.filter(item => item !== label))}><Icon name="close" size={11} /></button>
      </span>)}
    </div>}
    <div className="material-tag-input">
      <input id={id} className="material-input" value={draft} disabled={disabled} maxLength={MATERIAL_TAG_MAX_LENGTH * 2}
        placeholder={t('materials.tags.inputPlaceholder')} autoComplete="off" onChange={event => { setDraft(event.target.value); setError('') }} onKeyDown={keyDown} />
      <button type="button" className="btn btn--sm" disabled={disabled || !draft.trim()} onClick={() => add()}>{t('materials.tags.add')}</button>
    </div>
    {/* Electron 的 datalist 原生自动填充弹窗会在调整位置时崩溃；候选由界面自身呈现。 */}
    {!!suggested.length && <div className="material-tag-suggestions" role="group" aria-label={t('materials.tags.suggestionsAria')}>
      {suggested.map(label => <button key={materialTagKey(label)} type="button" className="material-kind-tab"
        disabled={disabled} onClick={() => add(label)}>{label}</button>)}
    </div>}
    <span className="material-hint">{t('materials.tags.editorHint')}</span>
    {error && <span className="material-error" role="alert"><ErrorText message={error} /></span>}
  </div>
}
