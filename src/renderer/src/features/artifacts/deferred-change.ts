import type { EngineFileChange } from '@shared/ipc'
import { t } from '@renderer/core/i18n'
import { sessionChangePathKey } from './file-changes'

type ReadChange = (sessionId: string, id: string) => Promise<EngineFileChange>

/** Immutable content identity for deferred diff hydration. Metadata-only updates
 * or freshly derived turn summaries with identical endpoints reuse hydrated bytes. */
export function deferredChangeContentKey(sessionId: string, change: EngineFileChange): string {
  const ids = change.changeIds?.length ? change.changeIds : [change.id]
  return JSON.stringify([
    sessionId,
    change.id,
    ids[0] ?? '',
    ids.at(-1) ?? '',
    sessionChangePathKey(change.path),
    change.kind,
    change.oldHash ?? null,
    change.newHash ?? null,
    change.truncated ?? false,
    change.isNew ?? null,
  ])
}

/** Merge previously hydrated endpoint bytes onto the latest metadata snapshot. */
export function hydrateDeferredChange(change: EngineFileChange, hydrated: EngineFileChange): EngineFileChange {
  return {
    ...change,
    deferredContent: false,
    ...(hydrated.snapshotPreview && { snapshotPreview: hydrated.snapshotPreview }),
    oldContent: hydrated.oldContent,
    newContent: hydrated.newContent,
    oldHash: change.oldHash ?? hydrated.oldHash,
    isNew: change.isNew ?? hydrated.isNew,
    truncated: change.truncated || hydrated.truncated,
  }
}

/** Projection IDs are not ledger IDs. Keep the projection's review metadata and
 * hydrate only the immutable endpoints, in the order supplied by the ledger. */
export async function resolveChangeContent(sessionId: string, change: EngineFileChange, read: ReadChange): Promise<EngineFileChange> {
  if (!change.deferredContent) return change
  if (!sessionId || change.sessionId && change.sessionId !== sessionId) throw new Error(t('artifacts.deferred.wrongSession'))
  const ids = change.changeIds ?? [change.id]
  const firstId = ids[0], lastId = ids.at(-1)
  if (!firstId || !lastId) throw new Error(t('artifacts.deferred.missingSource'))
  const load = async (id: string): Promise<EngineFileChange> => {
    const result = await read(sessionId, id)
    if (result.sessionId && result.sessionId !== sessionId || result.id !== id || result.deferredContent ||
      sessionChangePathKey(result.path) !== sessionChangePathKey(change.path) ||
      !(result.oldContent === null || typeof result.oldContent === 'string') ||
      !(result.newContent === null || typeof result.newContent === 'string')) throw new Error(t('artifacts.deferred.invalidRecord'))
    return result
  }
  const start = load(firstId)
  const [first, last] = await Promise.all([start, firstId === lastId ? start : load(lastId)])
  if (last.kind !== change.kind || change.oldHash && change.oldHash !== first.oldHash || change.newHash && change.newHash !== last.newHash) {
    throw new Error(t('artifacts.deferred.versionMismatch'))
  }
  const before = first.snapshotPreview?.before, after = last.snapshotPreview?.after
  return { ...change, deferredContent: false, oldContent: first.oldContent, newContent: last.newContent,
    ...(before || after ? { snapshotPreview: { before, after } } : {}),
    oldHash: change.oldHash ?? first.oldHash, isNew: change.isNew ?? first.isNew,
    truncated: change.truncated || first.truncated || last.truncated }
}

/** One subscription per selected diff. Unmounting or switching selection
 * invalidates both successful and failed responses, including same-ID rows. */
export function watchChangeContent(sessionId: string, change: EngineFileChange, read: ReadChange,
  receive: (value?: EngineFileChange) => void): () => void {
  let active = true
  const finish = (value?: EngineFileChange): void => { if (active) receive(value) }
  void resolveChangeContent(sessionId, change, read).then(finish, () => finish())
  return () => { active = false }
}
