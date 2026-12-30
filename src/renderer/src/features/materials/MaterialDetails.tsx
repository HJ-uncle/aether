import { ErrorText } from '@renderer/ui/ErrorText'
import { useT } from '@renderer/core/i18n'
import { useId, useState, type JSX } from 'react'
import { MATERIAL_MAX_NAME, type MaterialCard, type MaterialMedia } from '@shared/project-material-contract'
import { Dialog } from '@renderer/ui/Dialog'
import { DismissButton } from '@renderer/ui/InlineNotice'
import { Icon } from '@renderer/ui/icons'
import { MaterialImagePreview, MaterialSubjectGallery, MaterialVoice, OriginPrompt } from './MaterialPreview'
import type { MaterialScope } from './material-store'
import { materialError, materialKindLabel, type MaterialTarget } from './material-ui-scope'
import type { MaterialTags } from './material-tags-contract'

export interface MaterialAddProps {
  firstImageNumber: number
  addProblem: (images: readonly MaterialMedia[]) => string
  onAdd: (scope: MaterialScope, card: MaterialCard, imageIds: readonly string[]) => Promise<void>
}

export function MaterialDetails({ scope, target, card, tags, firstImageNumber, addProblem, onAdd, onEdit, onArchive, onSwitchPrimary, onCopy }: MaterialAddProps & {
  scope: MaterialScope
  target: MaterialTarget
  card: MaterialCard
  tags?: MaterialTags
  onEdit?: () => void
  onArchive?: () => Promise<void>
  onSwitchPrimary?: (imageId: string) => Promise<void>
  onCopy?: (name: string, aliases: readonly string[]) => Promise<void>
}): JSX.Element {
  const t = useT()
  const [localPrimaryId, setLocalPrimaryId] = useState(card.defaultImageId)
  const [preview, setPreview] = useState<MaterialMedia | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [confirmArchive, setConfirmArchive] = useState(false)
  const [copyDraft, setCopyDraft] = useState<{ name: string; keepAliases: boolean } | null>(null)
  const copyNameId = useId()
  const closeCopy = (): void => { setCopyDraft(null); setError('') }

  const activePrimaryId = onSwitchPrimary ? card.defaultImageId : localPrimaryId
  const primary = card.images.find(image => image.id === activePrimaryId) ?? card.images[0]
  const chosen = primary ? [primary] : []
  const issue = !chosen.length ? t('materials.details.noPrimaryImage') : card.archived ? t('materials.details.archivedCannotAdd') : addProblem(chosen)
  const mergedDescription = [card.description, card.details].filter(Boolean).join('\n')
  const alternateCount = Math.max(0, card.images.length - 1)

  const action = async (operation: () => Promise<void>): Promise<void> => {
    if (busy) return
    setBusy(true); setError('')
    try { await operation() } catch (e) { setError(materialError(e)) } finally { setBusy(false) }
  }

  const handleSwitchPrimary = (imageId: string): void => {
    if (card.archived || imageId === activePrimaryId) return
    if (onSwitchPrimary) void action(() => onSwitchPrimary(imageId))
    else { setLocalPrimaryId(imageId); setError('') }
  }

  return <article className="material-detail" data-material-id={card.id} data-material-version={card.version}>
    <div className="material-scroll">
      <section className="material-card">
        <header className="material-card__head">
          <div className="material-card__identity">
            <div className="material-card__pills">
              <span className={`material-kind-pill material-kind-pill--${card.kind}`}>{materialKindLabel(card.kind)}</span>
              <span className="material-badge">v{card.version}</span>
              {card.archived && <span className="material-badge material-badge--warn">{t('materials.details.archived')}</span>}
            </div>
            <h3>{card.name}</h3>
            {card.aliases.length > 0 && <p className="material-card__sub">{t('materials.details.aliasesLabel')}{card.aliases.join(t('materials.common.listSeparator'))}</p>}
            {scope.library === 'shared' && <div className="material-tags" role="group" aria-label={t('materials.details.tagsAria')}>
              {tags?.labels.length ? tags.labels.map(label => <span className="material-tag" key={label}>{label}</span>) : <span className="material-hint">{t('materials.common.untagged')}</span>}
            </div>}
          </div>
          {!card.archived && (onEdit || onCopy) && <div className="material-row">
            {onEdit && <button type="button" className="btn btn--sm" disabled={busy} onClick={onEdit}><Icon name="file-edit-outline" size={13} />{t('materials.details.edit')}</button>}
            {onCopy && <button type="button" className="btn btn--sm" disabled={busy} onClick={() => {
              setError(''); setCopyDraft({ name: card.name, keepAliases: true })
            }}>{t('materials.common.copyToShared')}</button>}
          </div>}
        </header>

        <div className="material-section-title">
          <h4>{t('materials.common.referenceSubject')}</h4>
          <span className="material-badge">{alternateCount > 0 ? t('materials.details.imageSummaryWithAlts', { count: alternateCount }) : t('materials.details.imageSummarySingle')}</span>
        </div>

        <MaterialSubjectGallery
          scope={scope}
          target={target}
          images={card.images}
          primaryId={activePrimaryId}
          disabled={busy || card.archived}
          onSelectPrimary={handleSwitchPrimary}
          onPreview={setPreview}
        />

        {alternateCount > 0 && !card.archived && (
          <p className="material-hint">
            {onSwitchPrimary
              ? t('materials.details.switchPrimaryPersistHint')
              : t('materials.details.switchPrimaryTurnHint')}
          </p>
        )}

        {primary && <OriginPrompt media={primary} />}

        {mergedDescription && (
          <div className="material-desc-box">
            <span className="material-desc-box__label">{t('materials.common.description')}</span>
            <p className="material-desc-box__text">{mergedDescription}</p>
          </div>
        )}
      </section>

      {(card.voice || card.voiceId) && <section className="material-card" aria-label={t('materials.common.referenceAudio')}>
        <div className="material-section-title">
          <h4>{t('materials.common.referenceAudio')}</h4>
          <span className="material-badge">{t('materials.details.localPreviewBadge')}</span>
        </div>
        {card.voice && <MaterialVoice scope={scope} target={target} media={card.voice} />}
        {card.voiceId && <p className="material-note">{t('materials.details.voiceIdLabel')}{card.voiceId}</p>}
        <small className="material-hint">{t('materials.common.localPreviewOnlyHint')}</small>
      </section>}
    </div>

    <div className="material-pane-footer">
      {!card.archived && primary && <div className="material-banner" aria-live="polite">
        <div className="material-banner__stack">
          <strong>{card.name} · v{card.version}</strong>
          <span>{t('materials.details.expectedPrimary', { index: firstImageNumber, name: primary.label || primary.name })}</span>
        </div>
      </div>}
      {issue && <div className="material-banner material-banner--warn">{issue}</div>}
      {error && !copyDraft && <div className="material-error-bar" role="alert"><span className="material-error"><ErrorText message={error} /></span><DismissButton onDismiss={() => setError('')} /></div>}

      <div className="material-footer-actions">
        {onArchive ? <button type="button" className="btn btn--sm btn--danger-ghost" disabled={busy} onClick={() => setConfirmArchive(true)}><Icon name="archive" size={13} />{t('materials.common.archiveMaterial')}</button> : <span />}
        {!card.archived && primary && <button type="button" className="btn btn--sm btn--primary" disabled={busy || Boolean(issue)} onClick={() => void action(() => onAdd(scope, card, [primary.id]))}>{t('materials.details.addToTurn')}</button>}
      </div>
    </div>

    {copyDraft && onCopy && <Dialog title={t('materials.common.copyToShared')} width={440} open closeDisabled={busy} onClose={closeCopy}>
      <form className="material-field" onSubmit={event => {
        event.preventDefault()
        const { name, keepAliases } = copyDraft
        void action(() => onCopy(name, keepAliases ? card.aliases : []))
      }}>
        <p>{t('materials.details.copyDescription')}</p>
        <label htmlFor={copyNameId}>{t('materials.details.copyNameLabel')}</label>
        <input id={copyNameId} className="material-input" autoFocus required value={copyDraft.name} disabled={busy}
          maxLength={MATERIAL_MAX_NAME * 2} onChange={event => { setCopyDraft({ ...copyDraft, name: event.target.value }); setError('') }} />
        {card.aliases.length > 0 && <label className="material-row">
          <input type="checkbox" checked={copyDraft.keepAliases} disabled={busy}
            onChange={event => { setCopyDraft({ ...copyDraft, keepAliases: event.target.checked }); setError('') }} />
          {t('materials.details.keepAliases')}
        </label>}
        {error && <p className="material-error" role="alert"><ErrorText message={error} /></p>}
        <div className="material-footer-actions material-footer-actions--end">
          <button type="button" className="btn btn--sm" disabled={busy} onClick={closeCopy}>{t('materials.common.cancel')}</button>
          <button type="submit" className="btn btn--sm btn--primary" disabled={busy || !copyDraft.name.trim()}>{busy ? t('materials.details.copying') : t('materials.details.confirmCopy')}</button>
        </div>
      </form>
    </Dialog>}
    {confirmArchive && onArchive && <Dialog title={t('materials.common.archiveMaterial')} open closeDisabled={busy} onClose={() => setConfirmArchive(false)}
      footer={<><button type="button" className="btn" disabled={busy} onClick={() => setConfirmArchive(false)}>{t('materials.common.cancel')}</button><button type="button" className="btn btn--danger" disabled={busy} onClick={() => { setConfirmArchive(false); void action(onArchive) }}>{t('materials.details.confirmArchive')}</button></>}>
      <p>{scope.library === 'shared' ? t('materials.details.archiveConfirmShared', { name: card.name }) : t('materials.details.archiveConfirmLegacy', { name: card.name })}</p></Dialog>}
    {preview && <Dialog title={t('materials.details.viewPrimaryDialog')} width={760} open onClose={() => setPreview(null)}><MaterialImagePreview scope={scope} target={target} media={preview} /><OriginPrompt media={preview} /></Dialog>}
  </article>
}
