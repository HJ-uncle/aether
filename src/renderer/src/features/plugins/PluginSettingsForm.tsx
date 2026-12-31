import { useCallback, useEffect, useMemo, useRef, useState, type JSX } from 'react'
import { useT } from '@renderer/core/i18n'
import {
  getDevPluginSettings,
  getPluginSettings,
  subscribePluginSettingsChanges,
  updateDevPluginSettings,
  updatePluginSettings,
  type PluginSettingPropertyMeta,
  type PluginSettingsSnapshot,
} from '@renderer/core/engine/plugins'
import { getEngineSource } from '@renderer/core/engine/source'
import { toast } from '@renderer/core/toast'
import { InlineNotice } from '@renderer/ui/InlineNotice'
import { Select } from '@renderer/ui/Select'
import { Toggle } from '../settings/SettingsGroup'

export function PluginSettingsForm({
  pluginId,
  pluginName,
  devSessionId,
  disabled = false,
  onSaved,
}: {
  pluginId: string
  pluginName?: string
  devSessionId?: string
  disabled?: boolean
  onSaved?: (snapshot: PluginSettingsSnapshot) => void
}): JSX.Element | null {
  const t = useT()
  const source = getEngineSource()
  const mounted = useRef(true)
  const [snapshot, setSnapshot] = useState<PluginSettingsSnapshot | null>(null)
  const [draftValues, setDraftValues] = useState<Record<string, unknown>>({})
  const [secretInputs, setSecretInputs] = useState<Record<string, string>>({})
  const [clearSecrets, setClearSecrets] = useState<string[]>([])
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [conflictNotice, setConflictNotice] = useState('')
  const dirtyRef = useRef(false)

  const current = useCallback(() => mounted.current && source === getEngineSource(), [source])
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  const load = useCallback(async (silent = false): Promise<void> => {
    if (!silent) setLoading(true)
    setError('')
    try {
      const next = devSessionId
        ? await getDevPluginSettings(devSessionId)
        : await getPluginSettings(pluginId)
      if (!current()) return
      setSnapshot(next)
      setDraftValues({ ...next.values })
      setSecretInputs({})
      setClearSecrets([])
      setConflictNotice('')
    } catch (cause) {
      if (current()) setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      if (current() && !silent) setLoading(false)
    }
  }, [current, devSessionId, pluginId])

  useEffect(() => { void load(false) }, [load])

  const fields = useMemo<Array<[string, PluginSettingPropertyMeta]>>(() => {
    if (!snapshot?.schema?.properties) return []
    return Object.entries(snapshot.schema.properties)
  }, [snapshot])

  const hasDirtyValues = useMemo(() => {
    if (!snapshot) return false
    return fields.some(([key, meta]) => {
      if (meta['x-secret']) return false
      return JSON.stringify(draftValues[key]) !== JSON.stringify(snapshot.values[key])
    })
  }, [draftValues, fields, snapshot])

  const hasDirtySecrets = useMemo(() => {
    return Object.values(secretInputs).some(value => value.trim().length > 0) || clearSecrets.length > 0
  }, [secretInputs, clearSecrets])

  const isDirty = hasDirtyValues || hasDirtySecrets
  dirtyRef.current = isDirty

  useEffect(() => {
    if (devSessionId) return
    return subscribePluginSettingsChanges(event => {
      if (event.pluginId !== pluginId || !current()) return
      if (dirtyRef.current) {
        setConflictNotice(t('plugins.settingsForm.conflict'))
        return
      }
      void load(true)
    })
  }, [current, devSessionId, load, pluginId, t])

  if (loading) {
    return <p className="work-plugins__note" role="status">{t('plugins.settingsForm.loading')}</p>
  }
  if (!snapshot?.schema || fields.length === 0) {
    return null
  }

  const requiredSet = new Set(snapshot.schema.required ?? [])
  const configuredSecrets = new Set(snapshot.secretKeysConfigured)

  const handleSave = async (): Promise<void> => {
    if (saving || disabled || !snapshot) return
    setSaving(true)
    setError('')
    try {
      const nextValues: Record<string, unknown> = {}
      for (const [key, meta] of fields) {
        if (meta['x-secret']) continue
        const raw = draftValues[key]
        if (raw === undefined || raw === '') {
          if (meta.type === 'string' && raw === '') nextValues[key] = ''
          else if (meta.default !== undefined) nextValues[key] = meta.default
          continue
        }
        if (meta.type === 'number' || meta.type === 'integer') {
          const num = typeof raw === 'number' ? raw : Number(raw)
          if (!Number.isFinite(num) || (meta.type === 'integer' && !Number.isInteger(num))) {
            throw new Error(t(meta.type === 'integer' ? 'plugins.settingsForm.error.invalidInteger' : 'plugins.settingsForm.error.invalidNumber', { label: meta.title ?? key }))
          }
          nextValues[key] = num
        } else if (meta.type === 'boolean') {
          nextValues[key] = Boolean(raw)
        } else {
          nextValues[key] = String(raw)
        }
      }

      const secretsPayload: Record<string, string> = {}
      for (const [key, value] of Object.entries(secretInputs)) {
        if (value.trim()) secretsPayload[key] = value
      }

      const payload = {
        expectedSettingsVersion: snapshot.settingsVersion,
        mode: 'patch' as const,
        values: nextValues,
        ...(Object.keys(secretsPayload).length ? { secrets: secretsPayload } : {}),
        ...(clearSecrets.length ? { clearSecrets } : {}),
      }

      const updated = devSessionId
        ? await updateDevPluginSettings(devSessionId, payload)
        : await updatePluginSettings(pluginId, payload)

      if (!current()) return
      setSnapshot(updated)
      setDraftValues({ ...updated.values })
      setSecretInputs({})
      setClearSecrets([])
      setConflictNotice('')
      onSaved?.(updated)
      toast.success(updated.hotReloaded
        ? t('plugins.settingsForm.toast.savedHot')
        : t('plugins.settingsForm.toast.savedRestart', { keys: updated.restartedKeys.join(t('plugins.common.listSep')) }))
    } catch (cause) {
      if (current()) setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      if (current()) setSaving(false)
    }
  }

  return (
    <section className="plugin-settings-form" aria-label={pluginName ? t('plugins.settingsForm.ariaNamed', { name: pluginName }) : t('plugins.settingsForm.title')} style={{ display: 'flex', flexDirection: 'column', gap: 12, marginTop: 14 }}>
      <header style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
        <div>
          <h3 style={{ margin: 0, fontSize: 14 }}>{t('plugins.settingsForm.title')}</h3>
          <p className="work-plugins__note" style={{ margin: '4px 0 0' }}>
            {t('plugins.settingsForm.subtitle')}
          </p>
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          {conflictNotice ? (
            <button type="button" className="btn btn--ghost" disabled={saving} onClick={() => { void load(false) }}>{t('plugins.common.refresh')}</button>
          ) : null}
          <button type="button" className="btn btn--primary" disabled={saving || disabled || !isDirty} onClick={() => { void handleSave() }}>
            {saving ? t('plugins.settingsForm.saving') : t('plugins.settingsForm.save')}
          </button>
        </div>
      </header>

      {conflictNotice ? <InlineNotice tone="info">{conflictNotice}</InlineNotice> : null}
      {error ? <InlineNotice tone="error" onDismiss={() => setError('')}>{error}</InlineNotice> : null}

      <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        {fields.map(([key, meta]) => {
          const label = meta.title ?? key
          const required = requiredSet.has(key)
          const hotReload = meta['x-hotReload'] !== false

          if (meta['x-secret']) {
            const configured = configuredSecrets.has(key) && !clearSecrets.includes(key)
            return (
              <div key={key} className="work-plugins__field">
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                  <span>
                    {label}{required ? ' *' : ''}
                    <span className="extension-native__badge" style={{ marginLeft: 8 }}>{configured ? t('plugins.settingsForm.secretConfigured') : t('plugins.settingsForm.secretUnset')}</span>
                  </span>
                  {configured ? (
                    <button
                      type="button"
                      className="btn btn--sm btn--ghost"
                      disabled={saving || disabled}
                      onClick={() => {
                        setClearSecrets(prev => prev.includes(key) ? prev : [...prev, key])
                        setSecretInputs(prev => { const next = { ...prev }; delete next[key]; return next })
                      }}
                    >
                      {t('plugins.settingsForm.clearSecret')}
                    </button>
                  ) : null}
                </div>
                <input
                  type="password"
                  autoComplete="new-password"
                  className="ui-input"
                  aria-label={label}
                  value={secretInputs[key] ?? ''}
                  disabled={saving || disabled}
                  placeholder={configured ? t('plugins.settingsForm.secretPlaceholderConfigured') : (meta['x-placeholder'] ?? t('plugins.settingsForm.secretPlaceholderEmpty'))}
                  onChange={event => {
                    const nextVal = event.target.value
                    setSecretInputs(prev => ({ ...prev, [key]: nextVal }))
                    if (nextVal && clearSecrets.includes(key)) {
                      setClearSecrets(prev => prev.filter(item => item !== key))
                    }
                  }}
                />
                {meta.description ? <small className="work-plugins__note">{meta.description}</small> : null}
              </div>
            )
          }

          if (meta.type === 'boolean') {
            return (
              <div key={key} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
                <div>
                  <strong style={{ fontSize: 13 }}>{label}</strong>
                  {meta.description ? <p className="work-plugins__note" style={{ margin: '2px 0 0' }}>{meta.description}</p> : null}
                </div>
                <Toggle
                  label={label}
                  checked={Boolean(draftValues[key])}
                  disabled={saving || disabled}
                  onChange={checked => setDraftValues(prev => ({ ...prev, [key]: checked }))}
                />
              </div>
            )
          }

          if (meta.enum && meta.enum.length > 0) {
            return (
              <label key={key} className="work-plugins__field">
                <span>{label}{required ? ' *' : ''}{!hotReload ? t('plugins.settingsForm.restartSuffix') : ''}</span>
                <Select
                  ariaLabel={label}
                  value={String(draftValues[key] ?? '')}
                  disabled={saving || disabled}
                  options={meta.enum.map(item => ({ value: String(item), label: String(item) }))}
                  onChange={val => setDraftValues(prev => ({
                    ...prev,
                    [key]: meta.type === 'number' || meta.type === 'integer' ? Number(val) : val,
                  }))}
                />
                {meta.description ? <small className="work-plugins__note">{meta.description}</small> : null}
              </label>
            )
          }

          if (meta.type === 'string' && meta['x-multiline']) {
            return (
              <label key={key} className="work-plugins__field">
                <span>{label}{required ? ' *' : ''}{!hotReload ? t('plugins.settingsForm.restartSuffix') : ''}</span>
                <textarea
                  className="ui-input"
                  rows={3}
                  aria-label={label}
                  value={String(draftValues[key] ?? '')}
                  placeholder={meta['x-placeholder']}
                  disabled={saving || disabled}
                  onChange={event => setDraftValues(prev => ({ ...prev, [key]: event.target.value }))}
                />
                {meta.description ? <small className="work-plugins__note">{meta.description}</small> : null}
              </label>
            )
          }

          return (
            <label key={key} className="work-plugins__field">
              <span>{label}{required ? ' *' : ''}{!hotReload ? t('plugins.settingsForm.restartSuffix') : ''}</span>
              <input
                type={meta.type === 'number' || meta.type === 'integer' ? 'number' : 'text'}
                step={meta.type === 'integer' ? 1 : 'any'}
                className="ui-input"
                aria-label={label}
                value={draftValues[key] === undefined || draftValues[key] === null ? '' : String(draftValues[key])}
                placeholder={meta['x-placeholder']}
                disabled={saving || disabled}
                onChange={event => setDraftValues(prev => ({ ...prev, [key]: event.target.value }))}
              />
              {meta.description ? <small className="work-plugins__note">{meta.description}</small> : null}
            </label>
          )
        })}
      </div>
    </section>
  )
}
