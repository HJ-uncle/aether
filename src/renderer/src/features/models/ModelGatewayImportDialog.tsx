import { ErrorText } from '@renderer/ui/ErrorText'
import { useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type JSX } from 'react'
import { submitModelGatewayImport, type ModelGatewayImportResult } from '@renderer/core/engine/model-settings-request'
import { applyGatewayImportSelection } from '@renderer/core/engine/model-store'
import { assertEngineSource, getEngineSource, getExpectedEngine, subscribeEngineSource } from '@renderer/core/engine/source'
import { t, useT } from '@renderer/core/i18n'
import {
  buildModelGatewayImportRequest,
  formatModelGatewayImportError,
  gatewayHttpImportProblem,
  isImagesOnlyGateway,
  parseCodexGatewayConfig,
  parseModelGatewayFileText,
  type ModelGatewayCredentials,
  type ModelGatewayDocument,
  type ModelGatewayInput,
  type ModelGatewayModelSelection,
  type GatewayContextWindowEdits
} from '@renderer/core/engine/model-gateway-import'
import { ContextWindowInput } from './ContextWindowInput'
import { contextWindowText, parseContextWindow } from '@renderer/core/engine/model-form'
import { Dialog } from '@renderer/ui/Dialog'
import { gatewayModelKey, imageHostProblem, imageProtocolOptions } from '@renderer/core/engine/image-model-routing'
import type { EngineModel } from '@renderer/core/engine/models'
import { imageHeaderLimit } from '@renderer/core/engine/model-request-headers'
import { Select } from '@renderer/ui/Select'
import { groupModelsByKind, isImageModel } from '@shared/model-kind'
import { Icon } from '@renderer/ui/icons'
import type { ModelGatewayImportFile } from './model-gateway-import-file'
import './model-gateway-import.css'

function importNotice(result: ModelGatewayImportResult | null | undefined): string {
  // models 是账户的完整目录；只有各网关的处理明细属于本次导入。
  const noDetails = t('models.import.notice.noDetails')
  if (!Array.isArray(result?.gateways)) return noDetails
  const counts = { created: 0, existing: 0, tombstoned: 0 }
  for (const gateway of result.gateways) {
    for (const state of ['created', 'existing', 'tombstoned'] as const) {
      if (!Array.isArray(gateway?.[state])) return noDetails
      counts[state] += gateway[state].length
    }
  }
  const { created, existing, tombstoned } = counts
  if (existing && !created && !tombstoned) return t('models.import.notice.existingOnly', { count: existing })
  const messages: string[] = []
  if (created) messages.push(t('models.import.notice.created', { count: created }))
  if (existing) messages.push(t('models.import.notice.existing', { count: existing }))
  if (tombstoned) messages.push(t('models.import.notice.tombstoned', { count: tombstoned }))
  return messages.length ? t('models.import.notice.summary', { items: messages.join(t('models.import.notice.separator')) }) : noDetails
}

const formatLabel = (format: string): string => ({
  'openai-responses': 'OpenAI Responses',
  openai: 'OpenAI Chat Completions',
  anthropic: 'Anthropic Messages'
}[format] ?? format)

type ImportModel = ModelGatewayInput['models'][number]

function ImportModelRow({ model, host, issue, checked, disabled, onToggle, onHost, initialHost, imagesOnly, removed, contextWindow, onContextWindow }: {
  model: ImportModel; host: string | null; initialHost?: string | null; issue: string | null; checked: boolean; disabled: boolean; imagesOnly: boolean; removed: boolean
  contextWindow: string
  onToggle: (checked: boolean) => void; onHost: (host: string | null) => void
  onContextWindow: (value: string) => void
}): JSX.Element {
  const translate = useT()
  const labelId = useId(), issueId = useId(), image = isImageModel(model)
  return <div className="model-gateway-import__model-row">
    <label className="model-gateway-import__choice">
      <input type="checkbox" checked={checked} onChange={event => onToggle(event.currentTarget.checked)} />
      <span>{model.displayName || model.modelId}{model.displayName && model.displayName !== model.modelId ? <> <span className="field__hint">{model.modelId}</span></> : null}
        {removed ? <> <span className="model-gateway-import__restore">{checked ? translate('models.import.removedWillRestore') : translate('models.import.removedCheckRestore')}</span></> : null}
      </span>
    </label>
    {image && imagesOnly && <span className="field__hint">Images API</span>}
    {!image ? <div className="model-gateway-import__context">
      <ContextWindowInput value={contextWindow} ariaLabel={translate('models.import.contextWindowAria', { modelId: model.modelId })}
        disabled={disabled || !checked} onChange={onContextWindow} />
    </div> : null}
    {image && !imagesOnly && <Select className="model-gateway-import__route" panelClassName="model-form__popover" align="end"
      ariaLabel={translate('models.import.imageRouteAria', { modelId: model.modelId })} value={host === null ? 'images' : 'responses'} triggerLabel={host === null ? 'Images API' : translate('models.import.routeResponses')}
      options={imageProtocolOptions} disabled={disabled || !checked} onChange={value => onHost(value === 'images' ? null : host ?? initialHost ?? '')} />}
    {image && checked && host !== null && <div className="model-gateway-import__host">
      <label htmlFor={labelId}>{translate('models.import.hostModelLabel')}</label>
      <input id={labelId} className="field__input" aria-label={translate('models.import.hostModelAria', { modelId: model.modelId })} aria-describedby={issue ? issueId : undefined}
        aria-invalid={Boolean(issue && host) || undefined} required disabled={disabled} value={host} placeholder={translate('models.import.hostModelPlaceholder')} onChange={event => onHost(event.target.value)} />
      {issue && <span id={issueId} className="field__hint">{issue}</span>}
    </div>}
  </div>
}

interface ModelGatewayImportDialogProps {
  file: ModelGatewayImportFile
  savedModels: readonly EngineModel[]
  removedGatewayModels: readonly EngineModel[]
  onChooseFile: () => void
  onChooseCatalog: () => void
  onClose: () => void
  onImported: (message: string) => void
}

/** 文件、凭据和选择只存在于本弹窗的内存中，关闭即由 React 卸载清空。 */
export function ModelGatewayImportDialog({ file, savedModels, removedGatewayModels, onChooseFile, onChooseCatalog, onClose, onImported }: ModelGatewayImportDialogProps): JSX.Element {
  const translate = useT()
  const [parsedDocument, setDocument] = useState<ModelGatewayDocument | null>(null)
  const [credentials, setCredentials] = useState<ModelGatewayCredentials>({})
  const [insecureConsent, setInsecureConsent] = useState<Record<string, boolean>>({})
  const [selectionEdits, setSelectionEdits] = useState<ReadonlyMap<string, boolean>>(() => new Map())
  const [overwriteGateways, setOverwriteGateways] = useState<ReadonlySet<string>>(() => new Set())
  const [hostEdits, setHostEdits] = useState(() => new Map<string, string | null>())
  const [contextWindowEdits, setContextWindowEdits] = useState<GatewayContextWindowEdits>(new Map())
  const [headerDrafts, setHeaderDrafts] = useState(() => new Map<string, Array<{ id: number; name: string; value: string }>>())
  const nextHeaderId = useRef(0)
  const knownModels = useMemo(() => [...savedModels, ...removedGatewayModels], [savedModels, removedGatewayModels])
  const savedByKey = useMemo(() => new Map(knownModels.filter(model => model.provider.startsWith('gateway:'))
    .map(model => [gatewayModelKey(model.provider.slice('gateway:'.length), model.modelId), model])), [knownModels])
  const removedKeys = useMemo(() => new Set(removedGatewayModels.map(model => gatewayModelKey(model.provider.slice('gateway:'.length), model.modelId))), [removedGatewayModels])
  const document = useMemo(() => parsedDocument && ({ ...parsedDocument, gateways: parsedDocument.gateways.map(gateway => ({ ...gateway,
    models: gateway.models.map(model => {
      const saved = savedByKey.get(gatewayModelKey(gateway.key, model.modelId))
      return model.modelKind === undefined && saved && isImageModel(saved) ? { ...model, modelKind: 'image' as const } : model
    }) })) }), [parsedDocument, savedByKey])
  const [codexConfig, setCodexConfig] = useState(false)
  const [statusState, setStatusState] = useState<{ key: string; params?: Record<string, string | number> }>({ key: 'models.import.status.reading' })
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const saveInFlight = useRef(false)
  const source = useSyncExternalStore(subscribeEngineSource, getEngineSource)
  const [destination, setDestination] = useState(() => ({ file, source: getEngineSource(), engine: getExpectedEngine() }))
  const engineChanged = source !== destination.source

  useEffect(() => {
    const engine = getExpectedEngine()
    setDestination({ file, source: getEngineSource(), engine })
    setError(null)
    setDocument(null)
    setCredentials({})
    setInsecureConsent({})
    setSelectionEdits(new Map())
    setOverwriteGateways(new Set())
    setHostEdits(new Map())
    setContextWindowEdits(new Map())
    setHeaderDrafts(new Map())
    setCodexConfig(false)
    if (file.reading) {
      setStatusState({ key: 'models.import.status.reading' })
      return
    }
    if (file.catalog?.status === 'choose') {
      setStatusState({ key: 'models.import.status.catalogChoose', params: { name: file.catalog.name } })
      return
    }
    if (file.error) {
      setStatusState({ key: 'models.import.status.unparsed' })
      setError(file.error)
      return
    }
    if (!file.text?.trim()) {
      setStatusState({ key: 'models.import.status.empty' })
      return
    }

    try {
      const codex = file.fileName.toLowerCase() === 'config.toml' || file.fileName.toLowerCase().endsWith('.toml')
      const parsed = codex ? parseCodexGatewayConfig(file.text, file.catalog?.status === 'loaded' ? file.catalog.models : undefined) : undefined
      const document = parsed?.document ?? parseModelGatewayFileText(file.text)
      setDocument(document)
      setCodexConfig(Boolean(parsed))
      if (parsed) setCredentials(parsed.credentials)
      setStatusState(parsed && file.catalog?.status === 'loaded'
        ? { key: 'models.import.status.codexCatalogLoaded', params: { name: file.catalog.name, count: document.gateways[0].models.length } }
        : parsed ? { key: 'models.import.status.codexLoaded' }
          : { key: 'models.import.status.parsed', params: { count: document.gateways.length } })
    } catch (cause) {
      setStatusState({ key: 'models.import.status.unparsed' })
      setError(formatModelGatewayImportError(cause instanceof Error ? cause.message : String(cause)))
    }
  }, [file])

  const patchCredential = (key: string, field: 'apiKey' | 'extraHeaders', name: string, value: string): void => {
    setCredentials(previous => {
      const current = previous[key] ?? {}
      if (field === 'apiKey') return { ...previous, [key]: { ...current, apiKey: value } }
      return { ...previous, [key]: { ...current, extraHeaders: { ...current.extraHeaders, [name]: value } } }
    })
    setError(null)
  }

  function updateHeaderDrafts(key: string, update: (rows: Array<{ id: number; name: string; value: string }>) => Array<{ id: number; name: string; value: string }>): void {
    setHeaderDrafts(previous => new Map(previous).set(key, update(previous.get(key) ?? [])))
    setError(null)
  }

  function initialHost(key: string, model: ImportModel): string | null {
    return model.imageHostModel === undefined ? savedByKey.get(gatewayModelKey(key, model.modelId))?.imageHostModel ?? null : model.imageHostModel
  }
  function chosenHost(key: string, model: ImportModel): string | null {
    const edited = hostEdits.get(gatewayModelKey(key, model.modelId))
    return edited === undefined ? initialHost(key, model) : edited
  }
  const selection: ModelGatewayModelSelection = Object.fromEntries((document?.gateways ?? []).map(gateway => {
    const selectable = (gateway.apiFormat === 'openai-responses' || isImagesOnlyGateway(gateway)) &&
      !(destination.engine.mode === 'remote' && gateway.baseUrl.startsWith('http:'))
    return [gateway.key, selectable ? gateway.models.filter(model => {
      const key = gatewayModelKey(gateway.key, model.modelId)
      return selectionEdits.get(key) ?? !removedKeys.has(key)
    }).map(model => model.modelId) : []]
  }))
  const selectedGateways = document?.gateways.filter(gateway => selection[gateway.key]?.length) ?? []
  const overwriteCandidates = new Map<string, EngineModel[]>()
  for (const model of document ? savedModels : []) {
    if (!model.provider.startsWith('gateway:')) continue
    const key = model.provider.slice('gateway:'.length)
    if (Object.hasOwn(selection, key) && selection[key].includes(model.modelId)) continue
    const candidates = overwriteCandidates.get(key)
    if (candidates) candidates.push(model)
    else overwriteCandidates.set(key, [model])
  }
  const overwriteIds = [...overwriteGateways].flatMap(key => overwriteCandidates.get(key)?.map(model => model.id) ?? [])

  const setChecks = (gatewayKey: string, ids: readonly string[], checked: boolean): void => {
    setSelectionEdits(previous => {
      const next = new Map(previous)
      for (const id of ids) next.set(gatewayModelKey(gatewayKey, id), checked)
      return next
    })
    setError(null)
  }
  const importProblem = selectedGateways.map(gateway => gatewayHttpImportProblem(gateway, destination.engine.mode, insecureConsent)
    ?? gateway.models.filter(model => selection[gateway.key].includes(model.modelId) && isImageModel(model))
      .map(model => imageHostProblem(model.modelId, chosenHost(gateway.key, model), gateway.models)).find(Boolean)).find(Boolean)
  const contextWindowProblem = (document?.gateways ?? []).flatMap(gateway => gateway.models.filter(model => selection[gateway.key]?.includes(model.modelId) && !isImageModel(model)).map(model => {
    const key = gatewayModelKey(gateway.key, model.modelId)
    const saved = savedByKey.get(key)
    const value = contextWindowEdits.get(key) ?? (saved?.capabilityOverrides?.contextWindow ? contextWindowText(saved.capabilityOverrides.contextWindow) : '')
    try { parseContextWindow(value); return null }
    catch (cause) { return translate('models.import.contextWindowError', { modelId: model.modelId, error: cause instanceof Error ? cause.message : translate('models.import.invalidContextWindow') }) }
  })).find(Boolean)
  const canImport = Boolean(document && selectedGateways.length && !importProblem && !contextWindowProblem && !engineChanged && destination.file === file)

  const importSelected = async (): Promise<void> => {
    if (!document || !canImport || saveInFlight.current || destination.source !== getEngineSource()) return
    saveInFlight.current = true
    setBusy(true)
    setError(null)
    try {
      assertEngineSource(destination.source)
      const body = buildModelGatewayImportRequest(document, credentials, selection, insecureConsent, destination.engine.mode,
        hostEdits, headerDrafts, contextWindowEdits, codexConfig ? 'codex-toml' : undefined)
      const restoreKeys = new Set(Object.entries(body.models)
        .flatMap(([key, ids]) => ids.map(id => gatewayModelKey(key, id)))
        .filter(key => removedKeys.has(key)))
      // 引擎契约：原子导入网关和所选模型；不以多条 /models POST 模拟此接口。
      const response = await submitModelGatewayImport(body, destination.engine, destination.source, knownModels)
      assertEngineSource(destination.source)
      if (response.ok) {
        const messages = [importNotice(response.data)]
        if (overwriteIds.length || restoreKeys.size) {
          try {
            const result = applyGatewayImportSelection(destination.source, body.models, overwriteIds, restoreKeys, response.data?.models)
            if (result.removed) messages.push(translate('models.import.result.overwritten', { count: result.removed }))
            if (result.restored) messages.push(translate('models.import.result.restored', { count: result.restored }))
            if (result.overwriteSkipped) messages.push(translate('models.import.result.overwriteSkipped'))
            if (result.restoreSkipped) messages.push(translate('models.import.result.restoreSkipped'))
          } catch {
            messages.push(translate('models.import.result.localSyncFailed'))
          }
        }
        // 写入成功即关闭这份草稿；后续列表读取失败不能变成重新提交的入口。
        onImported(messages.join(' '))
        return
      }
      if ([404, 40400, 501, 50100].includes(response.code)) {
        setError(translate('models.import.error.unsupported'))
      } else {
        setError(formatModelGatewayImportError(response.message || translate('models.import.error.failed'), 'submitted'))
      }
    } catch (cause) {
      setError(formatModelGatewayImportError(cause instanceof Error ? cause.message : String(cause)))
    }
    saveInFlight.current = false
    setBusy(false)
  }

  return (
    <Dialog
      title={translate('models.import.title')}
      className="model-gateway-import"
      width={800}
      closeDisabled={busy}
      onClose={onClose}
      footer={<>
        <button type="button" className="btn" disabled={busy} onClick={onClose}>{translate('models.import.cancel')}</button>
        <button type="button" className="btn btn--primary" disabled={!canImport || busy} title={importProblem || contextWindowProblem || undefined} onClick={() => void importSelected()}>
          {busy ? translate('models.import.importing') : overwriteIds.length ? translate('models.import.submitOverwrite') : translate('models.import.submit')}
        </button>
      </>}
    >
      <div className="model-gateway-import__content">
        <div className="model-gateway-import__file" aria-label={translate('models.import.currentFileAria')}>
          <span className="model-gateway-import__file-icon" aria-hidden="true"><Icon name="file" size={18} /></span>
          <div className="model-gateway-import__file-copy">
            <strong title={file.fileName}>{file.fileName}</strong>
            <span role="status">{translate(statusState.key, statusState.params)}</span>
          </div>
          <button type="button" className="btn btn--sm" disabled={busy} onClick={onChooseFile}>{translate('models.import.reselect')}</button>
        </div>
        {file.catalog?.status === 'choose' && !file.reading ? (
          <div className="model-gateway-import__catalog-recovery">
            <span role="status">{file.catalog.message}</span>
            <button type="button" className="btn btn--sm" onClick={onChooseCatalog}>{translate('models.import.chooseCatalog')}</button>
          </div>
        ) : null}
        {document?.gateways.map(gateway => {
          const imagesOnly = isImagesOnlyGateway(gateway)
          const supported = gateway.apiFormat === 'openai-responses' || imagesOnly
          const groups = groupModelsByKind(gateway.models)
          const protocol = imagesOnly ? translate('models.import.protocol.imagesOnly')
            : groups.some(group => group.kind === 'chat') ? translate('models.import.protocol.chat', { format: formatLabel(gateway.apiFormat) })
              : translate('models.import.protocol.imagePurpose')
          const auth = gateway.auth.type === 'none' ? translate('models.import.auth.headersOnly') : gateway.auth.type === 'api-key' ? 'x-api-key' : 'Bearer'
          const plain = gateway.baseUrl.startsWith('http:')
          const remoteHttp = plain && destination.engine.mode === 'remote'
          const locked = busy || engineChanged
          const additions = headerDrafts.get(gateway.key) ?? []
          return (
            <section key={gateway.key} className="model-gateway-import__gateway">
              <strong className="model-gateway-import__name">{gateway.name} <span>{gateway.key}</span></strong>
              <div className="field__hint model-gateway-import__endpoint">
                <span>{translate('models.import.apiPrefix', { url: gateway.baseUrl })}</span><span>{translate('models.import.protocolAndAuth', { protocol, auth })}</span>
              </div>
              {!supported ? <div className="notice">{translate('models.import.unsupportedGateway')}</div> : null}
              {supported && remoteHttp ? <div className="field__hint" role="status">{gatewayHttpImportProblem(gateway, 'remote', {})}</div> : null}
              {supported && plain && !remoteHttp ? (
                <label className="field__hint model-gateway-import__consent">
                  <input
                    type="checkbox"
                    aria-label={translate('models.import.httpConsentAria', { name: gateway.name })}
                    checked={insecureConsent[gateway.key] ?? false}
                    disabled={busy || engineChanged}
                    onChange={event => {
                      const checked = event.currentTarget.checked
                      setInsecureConsent(previous => ({ ...previous, [gateway.key]: checked }))
                      setError(null)
                    }}
                  />
                  <span>{translate('models.import.httpConsentLabel')}</span>
                </label>
              ) : null}
              <fieldset disabled={!supported || remoteHttp || engineChanged || busy} className="model-gateway-import__models">
                <legend>{translate('models.import.selectModels')}</legend>
                <div className="model-gateway-import__selection-summary">
                  <span>{translate('models.import.selectedCount', { selected: selection[gateway.key]?.length ?? 0, total: gateway.models.length })}</span>
                  {gateway.models.length > 1 && <button type="button" className="btn btn--sm" onClick={() => {
                    const all = selection[gateway.key]?.length === gateway.models.length
                    setChecks(gateway.key, gateway.models.map(model => model.modelId), !all)
                  }}>{selection[gateway.key]?.length === gateway.models.length ? translate('models.import.deselectAll') : translate('models.import.selectAll')}</button>}
                </div>
                <div className="model-gateway-import__model-list">
                  {gateway.models.length ? groups.map(group => {
                    const groupLabel = translate(`models.kind.${group.kind}`)
                    return (
                    <div key={group.kind} role="group" aria-label={groupLabel} className="model-gateway-import__model-group">
                      <div className="model-gateway-import__group-title">{groupLabel} <span>{group.models.length}</span></div>
                      {group.models.map(model => {
                        const host = chosenHost(gateway.key, model)
                        const key = gatewayModelKey(gateway.key, model.modelId)
                        const saved = savedByKey.get(key)
                        const contextWindow = contextWindowEdits.get(key) ?? (saved?.capabilityOverrides?.contextWindow ? contextWindowText(saved.capabilityOverrides.contextWindow) : '')
                        return <ImportModelRow key={model.modelId} model={model} host={host} initialHost={initialHost(gateway.key, model)} imagesOnly={imagesOnly} issue={imageHostProblem(model.modelId, host, gateway.models)}
                          contextWindow={contextWindow} onContextWindow={value => { setContextWindowEdits(previous => new Map(previous).set(key, value)); setError(null) }}
                          checked={selection[gateway.key]?.includes(model.modelId) ?? false} disabled={!supported || remoteHttp || engineChanged || busy}
                          removed={removedKeys.has(gatewayModelKey(gateway.key, model.modelId))}
                          onToggle={checked => setChecks(gateway.key, [model.modelId], checked)}
                          onHost={value => { setHostEdits(previous => new Map(previous).set(gatewayModelKey(gateway.key, model.modelId), value)); setError(null) }}
                        />
                      })}
                    </div>
                    )
                  }) : <div className="field__hint">{translate('models.import.noModelsDeclared')}</div>}
                </div>
              </fieldset>
              {!codexConfig && supported && !remoteHttp && gateway.auth.type !== 'none' ? (
                <label className="field__hint">
                  {translate('models.import.apiKeyLabel')}
                  <input
                    className="field__input"
                    style={{ display: 'block', width: '100%', marginTop: 4 }}
                    type="password"
                    autoComplete="off"
                    aria-label={`${gateway.name} API Key`}
                    value={credentials[gateway.key]?.apiKey ?? ''}
                    disabled={locked}
                    onChange={event => patchCredential(gateway.key, 'apiKey', '', event.target.value)}
                  />
                </label>
              ) : null}
              {!codexConfig && supported && !remoteHttp ? gateway.auth.requiredHeaders?.map(name => (
                <label key={name} className="field__hint">
                  {translate('models.import.requiredHeaderLabel', { name })}
                  <input
                    className="field__input"
                    style={{ display: 'block', width: '100%', marginTop: 4 }}
                    type="password"
                    autoComplete="off"
                    aria-label={`${gateway.name} ${name}`}
                    value={credentials[gateway.key]?.extraHeaders?.[name] ?? ''}
                    disabled={locked}
                    onChange={event => patchCredential(gateway.key, 'extraHeaders', name, event.target.value)}
                  />
                </label>
              )) : null}
              {imagesOnly && !remoteHttp && <>
                <span className="field__hint">{translate('models.import.headersHint')}</span>
                {additions.map((row, index) => <div key={row.id} className="model-gateway-import__header">
                  <input className="field__input" aria-label={translate('models.import.headerNameAria', { name: gateway.name, index: index + 1 })} placeholder={translate('models.import.headerNamePlaceholder')}
                    value={row.name} disabled={locked} autoComplete="off" spellCheck={false}
                    onChange={event => updateHeaderDrafts(gateway.key, rows => rows.map(item => item.id === row.id ? { ...item, name: event.target.value } : item))} />
                  <input className="field__input" aria-label={translate('models.import.headerValueAria', { name: gateway.name, index: index + 1 })} placeholder={translate('models.import.headerValuePlaceholder')}
                    type="password" autoComplete="off" value={row.value} disabled={locked}
                    onChange={event => updateHeaderDrafts(gateway.key, rows => rows.map(item => item.id === row.id ? { ...item, value: event.target.value } : item))} />
                  <button type="button" className="btn btn--sm" aria-label={translate('models.import.removeHeaderAria', { name: gateway.name, index: index + 1 })} disabled={locked}
                    onClick={() => updateHeaderDrafts(gateway.key, rows => rows.filter(item => item.id !== row.id))}>{translate('models.import.removeHeader')}</button>
                </div>)}
                <button type="button" className="btn btn--sm model-gateway-import__add-header"
                  disabled={locked || additions.length + (gateway.auth.requiredHeaders?.length ?? 0) >= imageHeaderLimit}
                  onClick={() => {
                    const row = { id: nextHeaderId.current++, name: '', value: '' }
                    updateHeaderDrafts(gateway.key, rows => [...rows, row])
                  }}>{translate('models.import.addHeader')}</button>
              </>}
            </section>
          )
        })}
        {overwriteCandidates.size ? <section className="model-gateway-import__gateway">
          <fieldset disabled={busy || engineChanged || destination.file !== file} className="model-gateway-import__models">
            <legend>{translate('models.import.overwriteLegend')}</legend>
            <div className="field__hint">{translate('models.import.overwriteDesc')}</div>
            <div className="model-gateway-import__model-list">
              {[...overwriteCandidates].map(([key, candidates]) => <label key={key} className="model-gateway-import__choice">
                <input type="checkbox" aria-label={translate('models.import.overwriteGatewayAria', { key })} checked={overwriteGateways.has(key)} onChange={event => {
                  const checked = event.currentTarget.checked
                  setOverwriteGateways(previous => {
                    const next = new Set(previous)
                    if (checked) next.add(key)
                    else next.delete(key)
                    return next
                  })
                  setError(null)
                }} />
                <span>{key} <span className="field__hint">{translate('models.import.overwriteGatewayHint', { count: candidates.length })}</span>
                  <br /><span className="field__hint">{candidates[0].baseUrl}</span>
                </span>
              </label>)}
            </div>
          </fieldset>
        </section> : null}
        {engineChanged ? <div role="status" className="notice">{translate('models.import.engineChanged')}</div> : null}
        {error ? <div role="alert" className="notice notice--error"><ErrorText message={error} /></div> : null}
        {contextWindowProblem ? <div role="alert" className="notice notice--error">{contextWindowProblem}</div> : null}
      </div>
    </Dialog>
  )
}
