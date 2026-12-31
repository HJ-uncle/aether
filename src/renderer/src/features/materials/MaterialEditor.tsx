import { ErrorText } from '@renderer/ui/ErrorText'
import { useT } from '@renderer/core/i18n'
import { useEffect, useId, useMemo, useRef, useState, type DragEvent, type JSX } from 'react'
import { IMAGE_REFERENCE_ACCEPT, isImageReferenceMime } from '@shared/model-kind'
import {
  cleanMaterialName,
  MATERIAL_MAX_DESCRIPTION,
  MATERIAL_MAX_FILE_BYTES,
  MATERIAL_MAX_IMAGES,
  MATERIAL_MAX_NAME,
  type MaterialCard,
  type MaterialKind,
  type MaterialMedia,
  type MaterialOrigin
} from '@shared/project-material-contract'
import { Icon } from '@renderer/ui/icons'
import { DismissButton } from '@renderer/ui/InlineNotice'
import { Popover } from '@renderer/ui/Popover'
import { Select } from '@renderer/ui/Select'
import { readFinalResultAsset } from '../artifacts/useFinalResultAsset'
import { MaterialAssetPickerDialog } from './MaterialProjectImages'
import { MaterialSubjectGallery, MaterialVoice, OriginPrompt } from './MaterialPreview'
import { prepareMaterialMedia, saveMaterialCard, type MaterialScope } from './material-store'
import { assertMaterialTarget, MATERIAL_KIND_KEYS, materialError, materialKindLabel, sameMaterialTarget, verifyMaterialTarget, type CanvasMaterialSeed, type MaterialTarget } from './material-ui-scope'
import { MaterialTagEditor } from './MaterialTags'
import { EMPTY_MATERIAL_TAGS, saveMaterialTags, saveSharedMaterialTags } from './material-tags'
import type { MaterialTags } from './material-tags-contract'

type Prepared = Awaited<ReturnType<typeof prepareMaterialMedia>>

function blankCard(): MaterialCard {
  return { id: crypto.randomUUID(), version: 0, kind: 'character', name: '', aliases: [], description: '', details: '', images: [], defaultImageId: '', archived: false }
}

function initialCard(original?: MaterialCard): MaterialCard {
  if (!original) return blankCard()
  // Legacy cards split description and details; merge them into the unified description field on edit.
  const merged = [original.description, original.details].filter(Boolean).join('\n')
  return { ...original, description: merged, details: '' }
}

export function MaterialEditor({ original, seed, scope, target, cards, initialTags, suggestions, onSaved, onCancel }: {
  original?: MaterialCard; seed?: CanvasMaterialSeed; scope: MaterialScope; target: MaterialTarget; cards: readonly MaterialCard[]
  initialTags?: MaterialTags; suggestions: readonly string[]
  onSaved: (card: MaterialCard, tags: MaterialTags) => void; onCancel: () => void
}): JSX.Element {
  const t = useT()
  const nameId = useId()
  const kindId = useId()
  const descId = useId()
  const imageInputRef = useRef<HTMLInputElement>(null)
  const voiceInputRef = useRef<HTMLInputElement>(null)
  const [card, setCard] = useState<MaterialCard>(() => initialCard(original))
  const [labels, setLabels] = useState<readonly string[]>(initialTags?.labels ?? [])
  const [savedCard, setSavedCard] = useState<MaterialCard | null>(null)
  const [tagRevision, setTagRevision] = useState(initialTags?.revision ?? 0)
  const [pending, setPending] = useState<Prepared[]>([])
  const [addMenuOpen, setAddMenuOpen] = useState(false)
  const [assetPickerOpen, setAssetPickerOpen] = useState(false)
  const [dragging, setDragging] = useState(false)
  const [error, setError] = useState(''), [busy, setBusy] = useState(seed ? t('materials.editor.verifyingCanvas') : ''), [seedAttempt, setSeedAttempt] = useState(0)
  const mounted = useRef(false), running = useRef(false)
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  function current(): boolean { if (!mounted.current) return false; assertMaterialTarget(target); return true }
  function patch(fields: Partial<MaterialCard>): void { setCard(previous => ({ ...previous, ...fields })) }
  function addPrepared(images: Prepared[]): void {
    setPending(previous => [...previous, ...images])
    setCard(previous => ({
      ...previous,
      images: [...previous.images, ...images.map(item => item.media)],
      defaultImageId: previous.defaultImageId || images[0].media.id
    }))
  }

  useEffect(() => {
    if (!seed) return
    let live = true
    running.current = true; setBusy(t('materials.editor.verifyingCanvas')); setError('')
    void (async () => {
      const { result, item } = seed
      if (!sameMaterialTarget(seed.target, target) || result.sessionId !== scope.sessionId || !result.items.includes(item) || item.kind !== 'image') throw new Error(t('materials.common.notCurrentSessionOutput'))
      if (!isImageReferenceMime(item.mimeType) || item.size > MATERIAL_MAX_FILE_BYTES) throw new Error(t('materials.common.unsupportedImageFormat'))
      await verifyMaterialTarget(target, scope)
      if (!live || !current()) return
      const asset = await readFinalResultAsset(result, item, target.source)
      if (!live || !current()) return
      const prepared = await prepareMaterialMedia(new File([asset.bytes], item.name, { type: asset.mimeType }), '',
        { sessionId: result.sessionId, runId: result.runId, assetId: item.assetId, prompt: seed.prompt })
      if (live && current()) addPrepared([prepared])
    })().catch(err => { if (live) setError(materialError(err)) }).finally(() => { if (live) { running.current = false; setBusy('') } })
    return () => { live = false }
  }, [seed, seedAttempt, scope, target])

  const work = async (label: string, operation: () => Promise<void>): Promise<void> => {
    if (running.current) return
    running.current = true; setBusy(label); setError('')
    try { await verifyMaterialTarget(target, scope); if (current()) await operation() }
    catch (err) { if (mounted.current) setError(materialError(err)) }
    finally { running.current = false; if (mounted.current) setBusy('') }
  }

  const addImages = async (getEntries: () => Promise<readonly { file: File; origin?: MaterialOrigin }[]>): Promise<void> => work(t('materials.editor.preparingImages'), async () => {
    const entries = await getEntries()
    if (!entries.length || !current()) return
    if (card.images.length + entries.length > MATERIAL_MAX_IMAGES) throw new Error(t('materials.editor.maxImagesSave', { max: MATERIAL_MAX_IMAGES }))
    if (entries.some(entry => !isImageReferenceMime(entry.file.type))) throw new Error(t('materials.editor.chooseSupportedImage'))
    const images: Prepared[] = []
    for (const entry of entries) {
      if (!current()) return
      images.push(await prepareMaterialMedia(entry.file, '', entry.origin))
    }
    if (current()) addPrepared(images)
  })

  const save = (): Promise<void> => work(t('materials.editor.saving'), async () => {
    if (!card.images.length || !card.images.some(image => image.id === card.defaultImageId)) throw new Error(t('materials.editor.requireOneImage'))
    // Preserve legacy aliases, voiceId, and existing per-image labels untouched for backward compatibility.
    const clean: MaterialCard = {
      ...card,
      name: cleanMaterialName(card.name),
      aliases: original ? original.aliases : [],
      description: card.description.trim(),
      details: '',
      voiceId: original?.voiceId,
      voice: card.voice
    }
    const media = [...card.images, ...(clean.voice ? [clean.voice] : [])]
    const blobs = pending.flatMap(item => {
      const used = media.find(image => image.id === item.media.id)
      return used ? [{ media: used, blob: item.blob }] : []
    })
    const saved = savedCard ?? await saveMaterialCard(scope, clean, blobs)
    if (!current()) return
    setSavedCard(saved)
    const tags = scope.library === 'shared'
      ? savedCard ? await saveMaterialTags(scope, saved.id, tagRevision, labels)
        : await saveSharedMaterialTags(scope, saved, tagRevision, labels)
      : EMPTY_MATERIAL_TAGS
    setTagRevision(tags.revision)
    if (current()) onSaved(saved, tags)
  })

  const removeImage = (id: string): void => {
    const images = card.images.filter(image => image.id !== id)
    patch({ images, defaultImageId: id === card.defaultImageId ? images[0]?.id ?? '' : card.defaultImageId })
    setPending(previous => previous.filter(item => item.media.id !== id))
  }

  const reuse = (image: MaterialMedia): void => {
    try {
      assertMaterialTarget(target)
      if (card.images.length >= MATERIAL_MAX_IMAGES) throw new Error(t('materials.editor.maxImagesReached', { max: MATERIAL_MAX_IMAGES }))
      if (card.images.some(existing => existing.sha256 === image.sha256)) throw new Error(t('materials.editor.imageAlreadyOnCard'))
      patch({ images: [...card.images, image], defaultImageId: card.defaultImageId || image.id })
      setError('')
    } catch (err) { setError(materialError(err)) }
  }

  const atLimit = card.images.length >= MATERIAL_MAX_IMAGES
  const canAdd = !busy && !atLimit
  const pendingBlobs = useMemo(() => new Map(pending.map(item => [item.media.id, item.blob])), [pending])
  const existingSha256s = useMemo(() => new Set(card.images.map(image => image.sha256)), [card.images])
  const primaryImage = card.images.find(image => image.id === card.defaultImageId) ?? card.images[0]
  const nameLength = [...card.name].length

  const onDragOver = (event: DragEvent<HTMLDivElement>): void => {
    if (!canAdd) return
    event.preventDefault()
    event.stopPropagation()
    if (!dragging) setDragging(true)
  }

  const onDragLeave = (event: DragEvent<HTMLDivElement>): void => {
    if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return
    setDragging(false)
  }

  const onDrop = (event: DragEvent<HTMLDivElement>): void => {
    event.preventDefault()
    event.stopPropagation()
    setDragging(false)
    if (!canAdd) return
    const files = Array.from(event.dataTransfer.files ?? [])
    if (files.length) void addImages(async () => files.map(file => ({ file })))
  }

  const addRailTrigger = !atLimit ? (
    <Popover
      open={addMenuOpen}
      onOpenChange={setAddMenuOpen}
      disabled={!canAdd}
      placement="down"
      align="end"
      width={156}
      flush
      label={t('materials.editor.addAltPopoverLabel')}
      trigger={({ open }) => (
        <button
          type="button"
          className={`material-add-tile${open ? ' is-active' : ''}`}
          aria-label={t('materials.editor.addAltAria')}
          aria-expanded={open}
          disabled={!canAdd}
          title={t('materials.editor.addAltTitle')}
        >
          <Icon name="plus" size={16} />
        </button>
      )}
    >
      <div className="material-add-menu" role="menu">
        <button
          type="button"
          role="menuitem"
          className="material-add-menu__item"
          onClick={() => { setAddMenuOpen(false); imageInputRef.current?.click() }}
        >
          <Icon name="upload-outline" size={13} />
          <span>{t('materials.common.addFromLocal')}</span>
        </button>
        <button
          type="button"
          role="menuitem"
          className="material-add-menu__item"
          onClick={() => { setAddMenuOpen(false); setAssetPickerOpen(true) }}
        >
          <Icon name="library" size={13} />
          <span>{t('materials.common.addFromAssets')}</span>
        </button>
      </div>
    </Popover>
  ) : null

  return <form className="material-form" onSubmit={e => { e.preventDefault(); void save() }}>
    <div className="material-scroll">
      <fieldset className="material-form__fields" disabled={Boolean(busy) || Boolean(savedCard)}>
        <div className="material-param-grid">
          <div className="material-field">
            <div className="material-field__label">
              <label htmlFor={nameId}>{t('materials.editor.nameLabel')} <span className="material-required" aria-hidden="true">*</span></label>
              <span className={`material-char-count${nameLength > MATERIAL_MAX_NAME ? ' is-over' : ''}`}>{nameLength}/{MATERIAL_MAX_NAME}</span>
            </div>
            <input
              id={nameId}
              className="material-input"
              autoFocus
              required
              maxLength={MATERIAL_MAX_NAME}
              value={card.name}
              onChange={e => patch({ name: e.target.value })}
              placeholder={t('materials.editor.namePlaceholder')}
            />
          </div>
          <div className="material-field">
            <label htmlFor={kindId}>{t('materials.editor.kindLabel')}</label>
            <Select
              id={kindId}
              className="material-select"
              ariaLabel={t('materials.editor.kindLabel')}
              value={card.kind}
              options={MATERIAL_KIND_KEYS.map(value => ({ value, label: materialKindLabel(value) }))}
              disabled={Boolean(busy)}
              width={180}
              onChange={value => patch({ kind: value as MaterialKind })}
            />
          </div>
        </div>
        {scope.library === 'shared' && <MaterialTagEditor labels={labels} suggestions={suggestions} disabled={Boolean(busy)} onChange={setLabels} />}

        <section className="material-subject-section" aria-label={t('materials.common.referenceSubject')}>
          <div className="material-section-title">
            <h4>{t('materials.common.referenceSubject')} <span className="material-required" aria-hidden="true">*</span></h4>
            <span className="material-badge">{t('materials.editor.imageCountBadge', { count: card.images.length, max: MATERIAL_MAX_IMAGES })}</span>
          </div>

          <input
            ref={imageInputRef}
            className="material-file-input"
            type="file"
            aria-label={t('materials.common.referenceImage')}
            accept={IMAGE_REFERENCE_ACCEPT}
            multiple
            disabled={!canAdd}
            onChange={e => {
              const files = Array.from(e.currentTarget.files ?? [])
              e.currentTarget.value = ''
              void addImages(async () => files.map(file => ({ file })))
            }}
          />

          <div
            className={`material-dropzone${card.images.length ? ' material-dropzone--filled' : ''}${dragging ? ' is-dragging' : ''}`}
            onDragOver={onDragOver}
            onDragLeave={onDragLeave}
            onDrop={onDrop}
          >
            {card.images.length === 0 ? (
              <div className="material-dropzone__empty">
                <div className="material-dropzone__icon" aria-hidden="true">
                  <Icon name="image" size={26} />
                </div>
                <strong>{t('materials.editor.dropzoneTitle')}</strong>
                <div className="material-dropzone__actions">
                  <button type="button" className="btn btn--sm btn--primary" disabled={!canAdd} onClick={() => imageInputRef.current?.click()}>
                    <Icon name="upload-outline" size={13} />{t('materials.common.addFromLocal')}
                  </button>
                  <button type="button" className="btn btn--sm" disabled={!canAdd} onClick={() => setAssetPickerOpen(true)}>
                    <Icon name="library" size={13} />{t('materials.common.addFromAssets')}
                  </button>
                </div>
                <span className="material-hint">{t('materials.editor.dropzoneHint')}</span>
              </div>
            ) : (
              <>
                <MaterialSubjectGallery
                  scope={scope}
                  target={target}
                  images={card.images}
                  primaryId={card.defaultImageId}
                  pendingBlobs={pendingBlobs}
                  editable
                  disabled={Boolean(busy)}
                  addTrigger={addRailTrigger}
                  onSelectPrimary={id => patch({ defaultImageId: id })}
                  onRemove={removeImage}
                />
                {primaryImage && <OriginPrompt media={primaryImage} />}
              </>
            )}
          </div>

          <div className="material-audio-block">
            <input
              ref={voiceInputRef}
              className="material-file-input"
              type="file"
              aria-label={t('materials.common.referenceAudio')}
              accept="audio/*"
              disabled={Boolean(busy)}
              onChange={e => {
                const file = e.target.files?.[0]; e.target.value = ''
                if (!file) return
                void work(t('materials.editor.preparingAudio'), async () => {
                  const item = await prepareMaterialMedia(file, t('materials.common.referenceAudio'))
                  if (current()) {
                    if (!item.media.mime.startsWith('audio/')) throw new Error(t('materials.editor.chooseAudioFile'))
                    setPending(previous => [...previous.filter(p => p.media.id !== card.voice?.id), item])
                    patch({ voice: item.media })
                  }
                })
              }}
            />
            {!card.voice ? (
              <div className="material-audio-row">
                <button type="button" className="btn btn--sm" disabled={Boolean(busy)} onClick={() => voiceInputRef.current?.click()}>
                  <Icon name="plus" size={12} />{t('materials.editor.addAudio')}
                </button>
                <span className="material-hint">{t('materials.editor.audioOptionalHint')}</span>
              </div>
            ) : (
              <div className="material-audio-card">
                <div className="material-audio-card__head">
                  <span className="material-badge"><Icon name="music" size={11} />{t('materials.common.referenceAudio')}</span>
                  <div className="material-row">
                    <button type="button" className="btn btn--sm" disabled={Boolean(busy)} onClick={() => voiceInputRef.current?.click()}>{t('materials.editor.replaceAudio')}</button>
                    <button type="button" className="btn btn--sm" disabled={Boolean(busy)} onClick={() => {
                      setPending(previous => previous.filter(p => p.media.id !== card.voice?.id))
                      patch({ voice: undefined })
                    }}>{t('materials.editor.removeAudio')}</button>
                  </div>
                </div>
                <MaterialVoice key={card.voice.id} scope={scope} target={target} media={card.voice} blob={pendingBlobs.get(card.voice.id)} />
                <span className="material-hint">{t('materials.common.localPreviewOnlyHint')}</span>
              </div>
            )}
          </div>
        </section>

        <div className="material-field">
          <label htmlFor={descId}>{t('materials.common.description')}</label>
          <textarea
            id={descId}
            className="material-input"
            rows={3}
            maxLength={MATERIAL_MAX_DESCRIPTION}
            value={card.description}
            onChange={e => patch({ description: e.target.value })}
            placeholder={t('materials.editor.descPlaceholder')}
          />
        </div>
      </fieldset>
    </div>

    <div className="material-pane-footer">
      {!original && <p className="material-hint">{t('materials.editor.sharedSaveHint')}</p>}
      {busy && <div className="material-banner" role="status"><span>{busy}</span></div>}
      {error && <div className="material-error-bar" role="alert"><span className="material-error"><ErrorText message={error} /></span><div className="ui-inline-notice__actions">{seed && !card.images.length && <button type="button" className="btn btn--sm" onClick={() => setSeedAttempt(n => n + 1)}>{t('materials.editor.retryCanvasSeed')}</button>}<DismissButton onDismiss={() => setError('')} /></div></div>}
      <div className="material-footer-actions material-footer-actions--end">
        <button type="button" className="btn btn--sm" disabled={Boolean(busy)} onClick={onCancel}>{t('materials.editor.cancelEdit')}</button>
        <button type="submit" className="btn btn--sm btn--primary" disabled={Boolean(busy)}>{t('materials.editor.save')}</button>
      </div>
    </div>

    <MaterialAssetPickerDialog
      open={assetPickerOpen}
      scope={scope}
      target={target}
      cards={cards}
      existingSha256s={existingSha256s}
      disabled={!canAdd}
      onClose={() => setAssetPickerOpen(false)}
      onReuse={reuse}
      onFile={getEntry => void addImages(async () => [await getEntry()])}
    />
  </form>
}
