import type { AppSettings } from '../../../../shared/ipc'
import type { ImageDelegation } from '@shared/image-delegation'
import type { MediaCapabilities } from './model-settings-request'
import {
  isAudioMusicModel,
  isAudioTranscriptionModel,
  isAudioTtsModel,
  isImageModel,
  isMediaConnectionRef,
  isVideoModel,
  type ImageEngineFeature
} from '../../../../shared/model-kind'
import type { EngineModel } from './models'
import { t } from '../i18n'

export type MediaDelegateSlot = 'image' | 'video' | 'audio-tts' | 'audio-transcription' | 'audio-music'
export type ComposerMediaDelegateSlot = 'image' | 'video' | 'audio-tts' | 'audio-music'
export const COMPOSER_MEDIA_DELEGATE_SLOTS: readonly ComposerMediaDelegateSlot[] = ['image', 'video', 'audio-tts', 'audio-music']

export type ComposerMediaSlotSelection =
  | { kind: 'default' }
  | { kind: 'explicit'; connectionId: string }
  | { kind: 'off' }

export type ComposerMediaSelections = Partial<Record<ComposerMediaDelegateSlot, ComposerMediaSlotSelection>>

export const COMPOSER_MEDIA_SLOT_LABELS: Record<ComposerMediaDelegateSlot, string> = {
  get image() { return t('core.mediaDelegate.slotImage') },
  get video() { return t('core.mediaDelegate.slotVideo') },
  get 'audio-tts'() { return t('core.mediaDelegate.slotAudioTts') },
  get 'audio-music'() { return t('core.mediaDelegate.slotAudioMusic') }
}

export const MEDIA_DELEGATE_ENGINE_FEATURE: Record<MediaDelegateSlot, ImageEngineFeature> = {
  image: 'delegatedImageGeneration',
  video: 'delegatedVideoGeneration',
  'audio-tts': 'delegatedAudioGeneration',
  'audio-transcription': 'delegatedAudioTranscription',
  'audio-music': 'delegatedAudioMusicGeneration'
}

export type MediaDelegateFailureReason =
  | 'loading'
  | 'missing'
  | 'disabled'
  | 'credential'
  | 'wrong-slot'
  | 'tool-calling-unsupported'
  | 'engine-unsupported'

export function mediaDelegateErrorMessage(slot: ComposerMediaDelegateSlot, reason: MediaDelegateFailureReason): string {
  const label = COMPOSER_MEDIA_SLOT_LABELS[slot]
  switch (reason) {
    case 'loading':
      return t('core.mediaDelegate.errLoading', { label })
    case 'missing':
      return t('core.mediaDelegate.errMissing', { label })
    case 'disabled':
      return t('core.mediaDelegate.errDisabled', { label })
    case 'credential':
      return t('core.mediaDelegate.errCredential', { label })
    case 'wrong-slot':
      return t('core.mediaDelegate.errWrongSlot', { label })
    case 'tool-calling-unsupported':
      return t('core.mediaDelegate.errToolCalling', { label })
    case 'engine-unsupported':
      return t('core.mediaDelegate.errEngineUnsupported', { label })
  }
}

export class UnavailableMediaDelegateError extends Error {
  readonly slot: ComposerMediaDelegateSlot
  readonly reason: MediaDelegateFailureReason
  constructor(slot: ComposerMediaDelegateSlot, reason: MediaDelegateFailureReason, message?: string) {
    super(message ?? mediaDelegateErrorMessage(slot, reason))
    this.slot = slot
    this.reason = reason
  }
}

export type MediaDelegateSettingsKey =
  | 'imageDelegates'
  | 'videoDelegates'
  | 'audioTtsDelegates'
  | 'audioTranscriptionDelegates'
  | 'audioMusicDelegates'

export const MEDIA_DELEGATE_SETTINGS_KEY: Record<MediaDelegateSlot, MediaDelegateSettingsKey> = {
  image: 'imageDelegates',
  video: 'videoDelegates',
  'audio-tts': 'audioTtsDelegates',
  'audio-transcription': 'audioTranscriptionDelegates',
  'audio-music': 'audioMusicDelegates'
}

function scopedDelegateRef(map: Record<string, string> | undefined, source: string): string | undefined {
  const value = map && Object.hasOwn(map, source) ? map[source] : undefined
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

/** A model choice is a connection in one engine/account, never an upstream name. */
export function imageDelegateRef(
  settings: Pick<AppSettings, 'imageDelegates'>,
  source: string
): string | undefined {
  return scopedDelegateRef(settings.imageDelegates, source)
}

export function mediaDelegateRef(
  slot: MediaDelegateSlot,
  settings: Partial<Pick<AppSettings, MediaDelegateSettingsKey>>,
  source: string
): string | undefined {
  return scopedDelegateRef(settings[MEDIA_DELEGATE_SETTINGS_KEY[slot]], source)
}

export function canDelegateImages(
  model: Pick<EngineModel, 'modelKind' | 'isEnabled' | 'credentialStatus'>
): boolean {
  return (
    model.modelKind === 'image' &&
    model.isEnabled === true &&
    model.credentialStatus !== 'unavailable'
  )
}

export function canDelegateVideo(
  model: Pick<EngineModel, 'modelKind' | 'isEnabled' | 'credentialStatus'>
): boolean {
  return (
    model.modelKind === 'video' &&
    model.isEnabled === true &&
    model.credentialStatus !== 'unavailable'
  )
}

export function canDelegateAudioTts(
  model: Pick<EngineModel, 'modelId' | 'modelKind' | 'mediaConfig' | 'isEnabled' | 'credentialStatus'> & { provider?: string }
): boolean {
  return (
    model.modelKind === 'audio' &&
    isAudioTtsModel(model) &&
    model.isEnabled === true &&
    model.credentialStatus !== 'unavailable'
  )
}

export function canDelegateAudioTranscription(
  model: Pick<EngineModel, 'modelId' | 'modelKind' | 'mediaConfig' | 'isEnabled' | 'credentialStatus'> & { provider?: string }
): boolean {
  return (
    model.modelKind === 'audio' &&
    isAudioTranscriptionModel(model) &&
    model.isEnabled === true &&
    model.credentialStatus !== 'unavailable'
  )
}

export function canDelegateAudioMusic(
  model: Pick<EngineModel, 'modelId' | 'modelKind' | 'mediaConfig' | 'isEnabled' | 'credentialStatus'> & { provider?: string }
): boolean {
  return (
    model.modelKind === 'audio' &&
    isAudioMusicModel(model) &&
    model.isEnabled === true &&
    model.credentialStatus !== 'unavailable'
  )
}

export function mediaDelegateSlotOf(
  model: Pick<EngineModel, 'modelId' | 'modelKind' | 'mediaConfig'> & { provider?: string }
): MediaDelegateSlot | null {
  if (isImageModel(model)) return 'image'
  if (isVideoModel(model)) return 'video'
  if (isAudioTranscriptionModel(model)) return 'audio-transcription'
  if (isAudioMusicModel(model)) return 'audio-music'
  if (isAudioTtsModel(model)) return 'audio-tts'
  return null
}

export function canDelegateMediaSlot(
  model: Pick<EngineModel, 'modelId' | 'modelKind' | 'mediaConfig' | 'isEnabled' | 'credentialStatus'> & { provider?: string },
  slot: MediaDelegateSlot
): boolean {
  if (slot === 'image') return canDelegateImages(model)
  if (slot === 'video') return canDelegateVideo(model)
  if (slot === 'audio-tts') return canDelegateAudioTts(model)
  if (slot === 'audio-music') return canDelegateAudioMusic(model)
  return canDelegateAudioTranscription(model)
}

function matchesMediaSlot(
  model: Pick<EngineModel, 'modelId' | 'modelKind' | 'mediaConfig'> & { provider?: string },
  slot: MediaDelegateSlot
): boolean {
  if (slot === 'image') return isImageModel(model)
  if (slot === 'video') return isVideoModel(model)
  if (slot === 'audio-tts') return isAudioTtsModel(model)
  if (slot === 'audio-music') return isAudioMusicModel(model)
  return isAudioTranscriptionModel(model)
}

type ImagePreference = Pick<AppSettings, 'imageDelegates'>
type MediaDelegatePreference = Partial<Pick<AppSettings, MediaDelegateSettingsKey>>
type MediaCandidate = Pick<
  EngineModel,
  'id' | 'modelId' | 'provider' | 'createdAt' | 'modelKind' | 'mediaConfig' | 'isEnabled' | 'credentialStatus'
>

function compareKey(a: string, b: string): number {
  return a === b ? 0 : a < b ? -1 : 1
}
function byAddition(a: MediaCandidate, b: MediaCandidate): number {
  const time = (m: MediaCandidate): number =>
    Number.isFinite(m.createdAt) ? m.createdAt : Infinity
  // A new import or a rename must not steal the default. Catalog order differs by store and after a bulk import.
  return (
    time(a) - time(b) ||
    compareKey(a.modelId, b.modelId) ||
    compareKey(a.provider, b.provider) ||
    compareKey(a.id, b.id)
  )
}

/** Never authorize by model name, a malformed key or an ambiguous connection ID. */
export function uniqueMediaConnections<T extends MediaCandidate>(models: readonly T[]): T[] {
  const seen = new Set<string>(), duplicate = new Set<string>()
  for (const { id } of models) {
    if (seen.has(id)) duplicate.add(id)
    seen.add(id)
  }
  return models.filter(model => isMediaConnectionRef(model.id) && !duplicate.has(model.id))
}

/** Every configured media role has one default. Only an explicit user choice is written to settings. */
export function resolveDefaultMediaModel<T extends MediaCandidate>(
  slot: MediaDelegateSlot,
  settings: MediaDelegatePreference,
  source: string,
  models: readonly T[]
): T | undefined {
  const preferred = mediaDelegateRef(slot, settings, source)
  let first: T | undefined, preferredUnavailable: T | undefined, firstUsable: T | undefined
  for (const model of uniqueMediaConnections(models)) {
    if (!matchesMediaSlot(model, slot)) continue
    if (canDelegateMediaSlot(model, slot)) {
      if (model.id === preferred) return model
      if (!firstUsable || byAddition(model, firstUsable) < 0) firstUsable = model
    } else if (model.id === preferred) preferredUnavailable = model
    if (!first || byAddition(model, first) < 0) first = model
  }
  return firstUsable ?? preferredUnavailable ?? first
}

/** When all entries are disabled settings still has a default, but callers must never invoke it. */
export function resolveMediaDelegate<T extends MediaCandidate>(
  slot: MediaDelegateSlot,
  settings: MediaDelegatePreference,
  source: string,
  models: readonly T[]
): T | undefined {
  const model = resolveDefaultMediaModel(slot, settings, source, models)
  return model && canDelegateMediaSlot(model, slot) ? model : undefined
}

/** Every configured image group has one default. Only an explicit user choice is written to settings. */
export function resolveDefaultImageModel<T extends MediaCandidate>(
  settings: ImagePreference,
  source: string,
  models: readonly T[]
): T | undefined {
  return resolveDefaultMediaModel('image', settings, source, models)
}

/** When all entries are disabled settings still has a default, but chat and canvas must never call it. */
export function resolveImageDelegate<T extends MediaCandidate>(
  settings: ImagePreference,
  source: string,
  models: readonly T[]
): T | undefined {
  return resolveMediaDelegate('image', settings, source, models)
}

export function resolveDefaultVideoModel<T extends MediaCandidate>(
  settings: Pick<AppSettings, 'videoDelegates'>,
  source: string,
  models: readonly T[]
): T | undefined {
  return resolveDefaultMediaModel('video', settings, source, models)
}

export function resolveVideoDelegate<T extends MediaCandidate>(
  settings: Pick<AppSettings, 'videoDelegates'>,
  source: string,
  models: readonly T[]
): T | undefined {
  return resolveMediaDelegate('video', settings, source, models)
}

export function resolveDefaultAudioTtsModel<T extends MediaCandidate>(
  settings: Pick<AppSettings, 'audioTtsDelegates'>,
  source: string,
  models: readonly T[]
): T | undefined {
  return resolveDefaultMediaModel('audio-tts', settings, source, models)
}

export function resolveAudioTtsDelegate<T extends MediaCandidate>(
  settings: Pick<AppSettings, 'audioTtsDelegates'>,
  source: string,
  models: readonly T[]
): T | undefined {
  return resolveMediaDelegate('audio-tts', settings, source, models)
}

export function resolveDefaultAudioTranscriptionModel<T extends MediaCandidate>(
  settings: Pick<AppSettings, 'audioTranscriptionDelegates'>,
  source: string,
  models: readonly T[]
): T | undefined {
  return resolveDefaultMediaModel('audio-transcription', settings, source, models)
}

export function resolveAudioTranscriptionDelegate<T extends MediaCandidate>(
  settings: Pick<AppSettings, 'audioTranscriptionDelegates'>,
  source: string,
  models: readonly T[]
): T | undefined {
  return resolveMediaDelegate('audio-transcription', settings, source, models)
}

export function resolveDefaultAudioMusicModel<T extends MediaCandidate>(
  settings: Pick<AppSettings, 'audioMusicDelegates'>,
  source: string,
  models: readonly T[]
): T | undefined {
  return resolveDefaultMediaModel('audio-music', settings, source, models)
}

export function resolveAudioMusicDelegate<T extends MediaCandidate>(
  settings: Pick<AppSettings, 'audioMusicDelegates'>,
  source: string,
  models: readonly T[]
): T | undefined {
  return resolveMediaDelegate('audio-music', settings, source, models)
}

export function isComposerMediaDelegateSlot(slot: MediaDelegateSlot | null): slot is ComposerMediaDelegateSlot {
  return slot === 'image' || slot === 'video' || slot === 'audio-tts' || slot === 'audio-music'
}

export function composerMediaSelectionOf(
  selections: ComposerMediaSelections | undefined,
  slot: ComposerMediaDelegateSlot
): ComposerMediaSlotSelection {
  const entry = selections?.[slot]
  if (!entry) return { kind: 'default' }
  if (entry.kind === 'off') return { kind: 'off' }
  // An invalid explicit choice is still explicit. Let lookup describe it, never fall back.
  if (entry.kind === 'explicit') return entry
  return { kind: 'default' }
}

export interface ExplicitMediaDelegateLookup<T extends MediaCandidate> {
  model?: T
  matched?: T
  reason?: Exclude<MediaDelegateFailureReason, 'tool-calling-unsupported'>
}

/** Explicit session media overrides must match the exact connection ID without silently switching to another connection. */
export function resolveExplicitMediaDelegate<T extends MediaCandidate>(
  slot: ComposerMediaDelegateSlot,
  connectionId: string,
  catalog: { models: readonly T[]; loaded: boolean }
): ExplicitMediaDelegateLookup<T> {
  if (!isMediaConnectionRef(connectionId)) return { reason: 'missing' }
  const records = catalog.models.filter(model => model.id === connectionId)
  if (records.length !== 1) return { reason: catalog.loaded ? 'missing' : 'loading' }
  const matched = records[0]
  if (!matchesMediaSlot(matched, slot)) return { matched, reason: 'wrong-slot' }
  if (matched.credentialStatus === 'unavailable') return { matched, reason: 'credential' }
  if (matched.isEnabled === false) return { matched, reason: 'disabled' }
  if (!canDelegateMediaSlot(matched, slot)) return { matched, reason: 'engine-unsupported' }
  return { model: matched, matched }
}

type ImageDelegationCandidate<T extends MediaCandidate> =
  | { selection: 'default' | 'explicit'; model: T }
  | { selection: ImageDelegation['selection']; state: Exclude<ImageDelegation['state'], 'ready'> }

/** Ordinary chat can explain an unavailable image tool without rejecting unrelated text. */
export function chatImageCandidate<T extends MediaCandidate>(
  selection: ComposerMediaSlotSelection,
  settings: MediaDelegatePreference,
  source: string,
  catalog: { models: readonly T[]; loaded: boolean; error?: string | null },
  canCallTools?: boolean
): ImageDelegationCandidate<T> | undefined {
  if (selection.kind === 'off') return { selection: 'off', state: 'off' }
  // Failed refreshes keep the last rows and mark the catalog loaded. Neither the old ref nor absence is confirmed.
  if (catalog.error) return { selection: selection.kind, state: 'probe-failed' }
  const id = selection.kind === 'explicit' ? selection.connectionId
    : resolveDefaultMediaModel('image', settings, source, catalog.models)?.id
  if (!catalog.loaded && id === undefined && selection.kind === 'default' && !mediaDelegateRef('image', settings, source)) return undefined
  const { model, reason } = resolveExplicitMediaDelegate('image', id ?? '', catalog)
  if (!model) {
    const state = reason === 'credential' ? 'credential-unavailable'
      : reason === 'disabled' || reason === 'engine-unsupported' ? reason
        : reason === 'loading' || !catalog.loaded ? 'probe-failed' : 'missing'
    return { selection: selection.kind, state }
  }
  if (canCallTools === false) return { selection: selection.kind, state: 'tool-calling-unsupported' }
  return { selection: selection.kind, model }
}

/** Only a positively verified engine can receive a connection reference. */
export function chatImageRoute(
  candidate: ImageDelegationCandidate<MediaCandidate> | undefined,
  features: MediaCapabilities | undefined
): { imageDelegation?: ImageDelegation; imageGenerationModelRef?: string } {
  if (!candidate) return {}
  const { selection } = candidate
  if ('state' in candidate) return { imageDelegation: { selection, state: candidate.state } }
  if (features === undefined) return {} // The menu is still checking the engine.
  if (!features?.has('delegatedImageGeneration')) {
    return { imageDelegation: { selection, state: features ? 'engine-unsupported' : 'probe-failed' } }
  }
  return { imageDelegation: { selection, state: 'ready' }, imageGenerationModelRef: candidate.model.id }
}

export function imageDelegationHint({ state }: ImageDelegation): string {
  switch (state) {
    case 'ready': return ''
    case 'off': return t('conversation.imageDelegation.off')
    case 'missing': return t('conversation.imageDelegation.missing')
    case 'disabled': return t('conversation.imageDelegation.disabled')
    case 'credential-unavailable': return t('conversation.imageDelegation.credential')
    case 'tool-calling-unsupported': return t('conversation.imageDelegation.toolCalling')
    case 'engine-unsupported': return t('conversation.imageDelegation.engine')
    case 'probe-failed': return t('conversation.imageDelegation.probeFailed')
  }
}

export type ComposerMediaCandidateResult<T extends MediaCandidate> =
  | { mode: 'explicit'; model: T }
  | { mode: 'default'; model?: T }
  | { mode: 'off' | 'omitted' }

export function resolveComposerMediaCandidate<T extends MediaCandidate>(params: {
  slot: ComposerMediaDelegateSlot
  selection: ComposerMediaSlotSelection
  settings: MediaDelegatePreference
  source: string
  catalog: { models: readonly T[]; loaded: boolean }
  isImageMainModel: boolean
  isDirectMediaMainModel?: boolean
  canCallTools: boolean | undefined
}): ComposerMediaCandidateResult<T> {
  const { slot, selection, settings, source, catalog, isImageMainModel, isDirectMediaMainModel, canCallTools } = params
  if (isImageMainModel || isDirectMediaMainModel) return { mode: 'omitted' }
  if (selection.kind === 'off') return { mode: 'off' }
  if (selection.kind === 'explicit') {
    if (canCallTools === false) throw new UnavailableMediaDelegateError(slot, 'tool-calling-unsupported')
    const lookup = resolveExplicitMediaDelegate(slot, selection.connectionId, catalog)
    if (!lookup.model) throw new UnavailableMediaDelegateError(slot, lookup.reason ?? 'missing')
    return { mode: 'explicit', model: lookup.model }
  }
  if (canCallTools === false) return { mode: 'omitted' }
  return { mode: 'default', model: resolveMediaDelegate(slot, settings, source, catalog.models) }
}

export function composerMediaScopeKey(
  epoch: number,
  source: string,
  sessionId: string | null | undefined,
  canonicalWorkspaceKey: string
): string {
  return JSON.stringify([epoch, source, sessionId || 'home', canonicalWorkspaceKey])
}

