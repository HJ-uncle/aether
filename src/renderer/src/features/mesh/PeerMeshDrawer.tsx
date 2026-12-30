import { Component, useCallback, useEffect, useMemo, useRef, useState, type ErrorInfo, type JSX, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useApp } from '@renderer/core/app-context'
import { writeClipboardText } from '@renderer/core/clipboard'
import { t, useT } from '@renderer/core/i18n'
import { toast } from '@renderer/core/toast'
import { pickFolder } from '@renderer/core/workspace/fs-client'
import { Icon } from '@renderer/ui/icons'
import { useMotionPresence } from '@renderer/ui/MotionPresence'
import { OverlayScope, useOverlay } from '@renderer/ui/overlay'
import { Select, type SelectOption } from '@renderer/ui/Select'
import type {
  CatalogDiffEntry,
  CatalogDiffSummary,
  DiscoveredPeerRecord,
  MeshNodeRole,
  MeshSyncDirection,
  MeshWorkspaceSyncMode,
  PairingTicket,
  PeerMeshLocalEvent,
  PeerMeshStatus,
  PeerProbeResult,
  PeerTrustLevel,
  TrustedPeerRecord
} from '@shared/peer-mesh'
import { formatBundleBytes } from '../sessions/session-portability'
import {
  closePeerPairing,
  configurePeerMesh,
  diffPeerSessions,
  getPeerMeshStatus,
  listMeshPeers,
  openPeerPairing,
  pairWithPeer,
  probeMeshPeer,
  removeMeshPeer,
  subscribePeerMeshDrawer,
  subscribePeerMeshEvents,
  syncSessionsWithPeer,
  updatePeerTrust
} from './peer-mesh-client'
import './peer-mesh-drawer.css'

function getTrustLevelOptions(translate: typeof t): SelectOption[] {
  return [
    {
      value: 'dispatch',
      label: translate('mesh.trust.dispatch.label'),
      description: translate('mesh.trust.dispatch.description')
    },
    {
      value: 'sync',
      label: translate('mesh.trust.sync.label'),
      description: translate('mesh.trust.sync.description')
    }
  ]
}

const TRUST_SHORT_LABEL_KEY: Record<PeerTrustLevel, string> = {
  view: 'mesh.trust.short.view',
  sync: 'mesh.trust.short.sync',
  dispatch: 'mesh.trust.short.dispatch'
}

const DIFF_STATUS_LABEL_KEY: Record<CatalogDiffEntry['status'], string> = {
  'remote-only': 'mesh.diff.status.remoteOnly',
  'local-only': 'mesh.diff.status.localOnly',
  'in-sync': 'mesh.diff.status.inSync',
  'remote-ahead': 'mesh.diff.status.remoteAhead',
  'local-ahead': 'mesh.diff.status.localAhead',
  diverged: 'mesh.diff.status.diverged'
}

const AFFINITY_LABEL_KEY: Record<CatalogDiffEntry['workspaceAffinity'], string> = {
  'local-direct-ref': 'mesh.affinity.localDirectRef',
  'same-git-remote': 'mesh.affinity.sameGitRemote',
  'needs-copy': 'mesh.affinity.needsCopy',
  'scratch-only': 'mesh.affinity.scratchOnly'
}

function resolveActivePairingTicket(s: PeerMeshStatus | null | undefined): PairingTicket | null {
  if (!s) return null
  if (s.activePairingTicket && s.activePairingTicket.code) return s.activePairingTicket
  if (s.activePairing && s.activePairing.code) {
    return {
      ...s.activePairing,
      nodeId: s.nodeId,
      displayName: s.displayName,
      deviceClass: s.deviceClass,
      publicKeyFingerprint: s.publicKeyFingerprint,
      createdAt: Date.now()
    }
  }
  return null
}

function formatPeerDiffError(diff: CatalogDiffSummary, translate: typeof t): string {
  if (diff.peerErrorCode === 'UNAUTHORIZED') {
    return diff.peerError
      ? translate('mesh.error.unauthorizedDetail', { detail: diff.peerError })
      : translate('mesh.error.unauthorized')
  }
  if (diff.peerErrorCode === 'FORBIDDEN_TRUST_LEVEL') {
    return diff.peerError || translate('mesh.error.forbidden')
  }
  return diff.peerError || translate('mesh.error.offline')
}

class PeerMeshErrorBoundary extends Component<
  { onClose: () => void; children: ReactNode },
  { error: Error | null }
> {
  state: { error: Error | null } = { error: null }

  static getDerivedStateFromError(error: Error): { error: Error } {
    return { error }
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('[peer-mesh] 设备协同抽屉渲染异常', error, info.componentStack)
  }

  render(): ReactNode {
    if (this.state.error) {
      return (
        <div className="peer-mesh-backdrop" onClick={this.props.onClose}>
          <div className="peer-mesh-drawer" role="dialog" aria-label={t('mesh.common.dialogAria')} onClick={e => e.stopPropagation()}>
            <div className="peer-mesh-header">
              <div className="peer-mesh-header__title">
                <Icon name="globe" size={16} />
                <span>{t('mesh.common.title')}</span>
              </div>
              <button type="button" className="peer-mesh-btn peer-mesh-btn--ghost" aria-label={t('mesh.common.close')} onClick={this.props.onClose}>
                <Icon name="close" size={15} />
              </button>
            </div>
            <div className="peer-mesh-off">
              <div style={{ fontSize: 15, fontWeight: 600 }}>{t('mesh.error.boundaryTitle')}</div>
              <div style={{ maxWidth: 460, fontSize: 13, color: 'var(--fg-muted)', lineHeight: 1.6 }}>
                {this.state.error.message || t('mesh.error.boundaryFallback')}
              </div>
              <div style={{ display: 'flex', gap: 8 }}>
                <button
                  type="button"
                  className="peer-mesh-btn peer-mesh-btn--primary"
                  onClick={() => this.setState({ error: null })}
                >
                  {t('mesh.common.retry')}
                </button>
                <button type="button" className="peer-mesh-btn" onClick={this.props.onClose}>
                  {t('mesh.common.close')}
                </button>
              </div>
            </div>
          </div>
        </div>
      )
    }
    return this.props.children
  }
}

export function PeerMeshDrawer({
  onOpenSession
}: {
  onOpenSession: (sessionId: string) => void
}): JSX.Element | null {
  const tr = useT()
  const { engine, userSettings, refreshSettings } = useApp()
  const activeMeshPeer = engine.snapshot.mode === 'remote' ? (engine.snapshot.meshPeer ?? null) : null

  const [open, setOpen] = useState(false)
  const [loading, setLoading] = useState(false)
  const [status, setStatus] = useState<PeerMeshStatus | null>(null)
  const [trusted, setTrusted] = useState<TrustedPeerRecord[]>([])
  const [discovered, setDiscovered] = useState<DiscoveredPeerRecord[]>([])
  const [selectedPeerId, setSelectedPeerId] = useState<string | null>(null)
  const [probes, setProbes] = useState<Record<string, PeerProbeResult>>({})
  const [sseState, setSseState] = useState<'connecting' | 'connected' | 'fallback'>('connecting')
  const selectedPeerIdRef = useRef<string | null>(null)
  selectedPeerIdRef.current = selectedPeerId

  // Initial setup draft
  const [draftName, setDraftName] = useState('')
  const [draftRole, setDraftRole] = useState<MeshNodeRole>('host')
  const [savingConfig, setSavingConfig] = useState(false)

  // Pairing UI
  const [ticket, setTicket] = useState<PairingTicket | null>(null)
  const [nowTick, setNowTick] = useState(() => Date.now())
  const [pairEndpoint, setPairEndpoint] = useState('')
  const [pairCode, setPairCode] = useState('')
  const [pairingBusy, setPairingBusy] = useState(false)

  // One-click Mesh bridge engine takeover
  const [switchingPeerId, setSwitchingPeerId] = useState<string | null>(null)

  // Diff & sync selection UI
  const [diff, setDiff] = useState<CatalogDiffSummary | null>(null)
  const [diffLoading, setDiffLoading] = useState(false)
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set())
  const [direction, setDirection] = useState<MeshSyncDirection>('pull')
  const [workspaceMode, setWorkspaceMode] = useState<MeshWorkspaceSyncMode>('none')
  const [targetWorkspaceDir, setTargetWorkspaceDir] = useState('')
  const [asCopy, setAsCopy] = useState(false)
  const [syncing, setSyncing] = useState(false)

  const currentRole: MeshNodeRole = status?.role ?? draftRole
  const isHostMode = currentRole === 'host'

  const refreshState = useCallback(async () => {
    if (activeMeshPeer) return
    setLoading(true)
    try {
      const [s, peers] = await Promise.all([getPeerMeshStatus(), listMeshPeers()])
      if (!s || typeof s !== 'object') {
        throw new Error(tr('mesh.error.invalidStatus'))
      }
      const nextTrusted = Array.isArray(peers?.trusted) ? peers.trusted : []
      const nextDiscovered = Array.isArray(peers?.discovered) ? peers.discovered : []
      setStatus(s)
      setDraftName(prev => prev || s.displayName || '')
      if (s.role === 'host' || s.role === 'client') setDraftRole(s.role)
      setTrusted(nextTrusted)
      setDiscovered(nextDiscovered)
      setTicket(resolveActivePairingTicket(s))
      setSelectedPeerId(prev => {
        if (prev && nextTrusted.some(p => p.nodeId === prev)) return prev
        return nextTrusted[0]?.nodeId ?? null
      })
    } catch (error) {
      toast.error(tr('mesh.error.loadStatusFailed', { error: error instanceof Error ? error.message : String(error) }))
    } finally {
      setLoading(false)
    }
  }, [activeMeshPeer])

  const loadPeerDiff = useCallback(async (peerId: string) => {
    setDiffLoading(true)
    setSelectedIds(new Set())
    try {
      const [probeSettled, diffSettled] = await Promise.allSettled([
        probeMeshPeer(peerId),
        diffPeerSessions(peerId)
      ])
      if (probeSettled.status === 'fulfilled') {
        setProbes(prev => ({ ...prev, [peerId]: probeSettled.value }))
      }
      if (diffSettled.status === 'fulfilled') {
        const summary = diffSettled.value
        setDiff(summary)
        if (probeSettled.status === 'rejected' && !summary.peerOnline) {
          setProbes(prev => ({ ...prev, [peerId]: { online: false, error: summary.peerError } }))
        }
      } else {
        setDiff(null)
        const err = diffSettled.reason
        toast.error(tr('mesh.error.loadDiffFailed', { error: err instanceof Error ? err.message : String(err) }))
      }
    } finally {
      setDiffLoading(false)
    }
  }, [])

  useEffect(() => subscribePeerMeshDrawer(() => {
    setOpen(true)
    if (!activeMeshPeer) void refreshState()
  }), [refreshState, activeMeshPeer])

  const drawerRef = useRef<HTMLDivElement>(null)
  const drawerMotion = useMotionPresence(open)
  const drawerOverlay = useOverlay({
    open,
    present: drawerMotion.present,
    modal: true,
    panelRef: drawerRef,
    closeOnOutside: true,
    closeOnEscape: true,
    onClose: () => setOpen(false)
  })

  // Real-time SSE event subscription while drawer is open on local engine
  useEffect(() => {
    if (!open || activeMeshPeer) return
    const handleEvent = (event: PeerMeshLocalEvent) => {
      if (event.status) {
        setStatus(event.status)
        setDraftName(prev => prev || event.status?.displayName || '')
        if (event.status.role === 'host' || event.status.role === 'client') setDraftRole(event.status.role)
        setTicket(resolveActivePairingTicket(event.status))
      }
      if (Array.isArray(event.trusted)) {
        const nextTrusted = event.trusted
        setTrusted(nextTrusted)
        setSelectedPeerId(prev => {
          if (event.kind === 'peer_paired' && event.peerNodeId) return event.peerNodeId
          if (prev && nextTrusted.some(p => p.nodeId === prev)) return prev
          return nextTrusted[0]?.nodeId ?? null
        })
      }
      if (Array.isArray(event.discovered)) {
        setDiscovered(event.discovered)
      }
      if (event.kind === 'peer_paired' && event.role === 'responder') {
        const label = event.peerDisplayName || event.peer?.displayName || tr('mesh.common.defaultNewPeer')
        toast.success(tr('mesh.toast.peerConnected', { name: label }))
        if (event.peerNodeId && selectedPeerIdRef.current === event.peerNodeId) {
          void loadPeerDiff(event.peerNodeId)
        }
      } else if (event.kind === 'peer_removed' && event.reason === 'removed_by_peer') {
        const label = event.peerDisplayName || tr('mesh.common.defaultPeer')
        toast.info(tr('mesh.toast.peerDisconnected', { name: label }))
      } else if (event.kind === 'session_synced' && event.direction === 'push') {
        const label = event.peerDisplayName || tr('mesh.common.defaultPeer')
        toast.info(tr('mesh.toast.sessionSyncReceived', { name: label }))
        if (event.peerNodeId && selectedPeerIdRef.current === event.peerNodeId) {
          void loadPeerDiff(event.peerNodeId)
        }
      }
    }
    return subscribePeerMeshEvents(handleEvent, setSseState)
  }, [open, activeMeshPeer, loadPeerDiff])

  // Polling fallback ONLY when connected to a legacy engine without SSE /events
  useEffect(() => {
    if (!open || activeMeshPeer || !status?.running || sseState !== 'fallback') return
    const poll = () => {
      void Promise.all([getPeerMeshStatus(), listMeshPeers()]).then(([s, res]) => {
        if (s && typeof s === 'object') {
          setStatus(s)
          setTicket(resolveActivePairingTicket(s))
        }
        if (Array.isArray(res?.trusted)) {
          setTrusted(res.trusted)
          setSelectedPeerId(prev => (prev && res.trusted.some(p => p.nodeId === prev) ? prev : (res.trusted[0]?.nodeId ?? null)))
        }
        if (Array.isArray(res?.discovered)) setDiscovered(res.discovered)
      }).catch(() => undefined)
    }
    poll()
    const timer = window.setInterval(poll, 4000)
    return () => window.clearInterval(timer)
  }, [open, activeMeshPeer, status?.running, sseState])

  // Countdown tick for active 6-digit pairing ticket
  useEffect(() => {
    if (!open || !ticket) return
    const timer = window.setInterval(() => {
      const now = Date.now()
      setNowTick(now)
      if (now >= ticket.expiresAt) setTicket(null)
    }, 1000)
    return () => window.clearInterval(timer)
  }, [open, ticket])

  // Auto-load catalog diff whenever selected peer changes
  useEffect(() => {
    if (!open || activeMeshPeer || !status?.running || !selectedPeerId) {
      setDiff(null)
      return
    }
    void loadPeerDiff(selectedPeerId)
  }, [open, activeMeshPeer, status?.running, selectedPeerId, loadPeerDiff])

  const selectedPeer = useMemo(
    () => trusted.find(p => p.nodeId === selectedPeerId) ?? null,
    [trusted, selectedPeerId]
  )

  const filteredEntries = useMemo(() => {
    if (!diff) return []
    return diff.entries.filter(entry => (direction === 'pull' ? Boolean(entry.remote) : Boolean(entry.local)))
  }, [diff, direction])

  const nearbyHosts = useMemo(
    () => discovered.filter(d => !d.paired && d.role !== 'client'),
    [discovered]
  )

  const handleEnableRole = async (role: MeshNodeRole) => {
    setSavingConfig(true)
    try {
      const next = await configurePeerMesh({
        enabled: true,
        role,
        defaultTrustLevel: 'dispatch',
        ...(draftName.trim() ? { displayName: draftName.trim() } : {})
      })
      setStatus(next)
      setDraftRole(role)
      if (role === 'host') {
        const nextTicket = await openPeerPairing('dispatch')
        setTicket(nextTicket)
        setNowTick(Date.now())
        toast.success(tr('mesh.toast.hostEnabled', { code: nextTicket.code }))
      } else {
        setTicket(null)
        toast.success(tr('mesh.toast.clientEnabled'))
      }
      await refreshState()
    } catch (error) {
      toast.error(tr('mesh.toast.enableFailed', { error: error instanceof Error ? error.message : String(error) }))
    } finally {
      setSavingConfig(false)
    }
  }

  const handleSwitchRole = async (role: MeshNodeRole) => {
    if (savingConfig || role === currentRole) return
    setSavingConfig(true)
    try {
      const next = await configurePeerMesh({ enabled: true, role, defaultTrustLevel: 'dispatch' })
      setStatus(next)
      setDraftRole(role)
      if (role === 'client') {
        setTicket(null)
        toast.info(tr('mesh.toast.switchedToClient'))
      } else {
        toast.info(tr('mesh.toast.switchedToHost'))
      }
      await refreshState()
    } catch (error) {
      toast.error(tr('mesh.toast.switchRoleFailed', { error: error instanceof Error ? error.message : String(error) }))
    } finally {
      setSavingConfig(false)
    }
  }

  const handleDisable = async () => {
    setSavingConfig(true)
    try {
      const next = await configurePeerMesh({ enabled: false })
      setStatus(next)
      setTicket(null)
      toast.success(tr('mesh.toast.disabled'))
      await refreshState()
    } catch (error) {
      toast.error(tr('mesh.toast.disableFailed', { error: error instanceof Error ? error.message : String(error) }))
    } finally {
      setSavingConfig(false)
    }
  }

  const handleOpenPairing = async () => {
    try {
      const next = await openPeerPairing('dispatch')
      setTicket(next)
      setNowTick(Date.now())
      toast.success(tr('mesh.toast.pairingCodeGenerated', { code: next.code }))
    } catch (error) {
      toast.error(tr('mesh.toast.pairingCodeFailed', { error: error instanceof Error ? error.message : String(error) }))
    }
  }

  const handleClosePairing = async () => {
    await closePeerPairing().catch(() => undefined)
    setTicket(null)
  }

  const handlePairSubmit = async () => {
    const raw = pairEndpoint.trim()
    if (!raw) {
      toast.info(tr('mesh.toast.pairInputRequired'))
      return
    }
    setPairingBusy(true)
    try {
      const peer = raw.toLowerCase().startsWith('aether://pair')
        ? await pairWithPeer({ pairUrl: raw, trustLevel: 'dispatch' })
        : await pairWithPeer({ endpoint: raw, code: pairCode.trim(), trustLevel: 'dispatch' })
      toast.success(tr('mesh.toast.pairedWithHost', { name: peer.displayName }))
      setPairEndpoint('')
      setPairCode('')
      await refreshState()
      setSelectedPeerId(peer.nodeId)
    } catch (error) {
      toast.error(tr('mesh.toast.pairFailed', { error: error instanceof Error ? error.message : String(error) }))
    } finally {
      setPairingBusy(false)
    }
  }

  const handleTakeoverEngine = async (peer: TrustedPeerRecord) => {
    if (switchingPeerId) return
    if (!peer.endpoints || peer.endpoints.length === 0) {
      toast.error(tr('mesh.toast.noHostEndpoint'))
      return
    }
    setSwitchingPeerId(peer.nodeId)
    try {
      const result = await window.aether.engine.connectMeshPeer({
        nodeId: peer.nodeId,
        displayName: peer.displayName,
        endpoints: peer.endpoints
      })
      if (result.phase === 'error') {
        throw new Error(result.error || tr('mesh.toast.takeoverBridgeFailed'))
      }
      toast.success(tr('mesh.toast.takeoverSuccess', { name: peer.displayName }))
      setOpen(false)
    } catch (err) {
      toast.error(tr('mesh.toast.takeoverFailed', { error: err instanceof Error ? err.message : String(err) }))
    } finally {
      setSwitchingPeerId(null)
    }
  }

  const handleSwitchBackLocal = async () => {
    if (switchingPeerId) return
    setSwitchingPeerId('__local__')
    try {
      const result = await window.aether.engine.applyConnection({
        engineMode: userSettings.engineMode,
        preferredPort: userSettings.preferredPort,
        remoteBaseUrl: userSettings.remoteBaseUrl,
        autoStartEngine: userSettings.autoStartEngine
      })
      await refreshSettings()
      if (result.phase === 'error') {
        throw new Error(result.error || tr('mesh.toast.switchLocalFailedFallback'))
      }
      toast.success(tr('mesh.toast.switchLocalSuccess'))
      setOpen(false)
    } catch (err) {
      toast.error(tr('mesh.toast.switchLocalFailed', { error: err instanceof Error ? err.message : String(err) }))
    } finally {
      setSwitchingPeerId(null)
    }
  }

  const handleChangeTrust = async (peer: TrustedPeerRecord, trustLevel: PeerTrustLevel) => {
    try {
      await updatePeerTrust(peer.nodeId, trustLevel)
      toast.success(tr('mesh.toast.trustUpdated', { name: peer.displayName, trust: tr(TRUST_SHORT_LABEL_KEY[trustLevel]) }))
      await refreshState()
    } catch (error) {
      toast.error(tr('mesh.toast.trustUpdateFailed', { error: error instanceof Error ? error.message : String(error) }))
    }
  }

  const handleRemovePeer = async (peer: TrustedPeerRecord) => {
    try {
      await removeMeshPeer(peer.nodeId)
      toast.info(tr('mesh.toast.peerRemoved', { name: peer.displayName }))
      if (selectedPeerId === peer.nodeId) setSelectedPeerId(null)
      await refreshState()
    } catch (error) {
      toast.error(tr('mesh.toast.removePeerFailed', { error: error instanceof Error ? error.message : String(error) }))
    }
  }

  const toggleSelectSession = (sid: string) => {
    setSelectedIds(prev => {
      const next = new Set(prev)
      if (next.has(sid)) next.delete(sid)
      else next.add(sid)
      return next
    })
  }

  const handleSelectAll = () => {
    if (selectedIds.size === filteredEntries.length) {
      setSelectedIds(new Set())
    } else {
      setSelectedIds(new Set(filteredEntries.map(e => e.sessionId)))
    }
  }

  const handleSync = async () => {
    if (!selectedPeer || selectedIds.size === 0) return
    setSyncing(true)
    try {
      const titlesBySessionId: Record<string, string> = {}
      for (const e of filteredEntries) titlesBySessionId[e.sessionId] = e.title

      const result = await syncSessionsWithPeer(
        {
          peerNodeId: selectedPeer.nodeId,
          sessionIds: [...selectedIds],
          direction,
          workspaceMode,
          ...(targetWorkspaceDir.trim() ? { targetWorkspaceDir: targetWorkspaceDir.trim() } : {}),
          asCopy
        },
        {
          titlesBySessionId,
          onOpenSession: (sid) => {
            setOpen(false)
            onOpenSession(sid)
          }
        }
      )

      if (result.failed === 0) {
        if (!(result.direction === 'pull' && result.succeeded === 1)) {
          toast.success(
            tr(direction === 'pull' ? 'mesh.toast.pullDone' : 'mesh.toast.pushDone', {
              count: result.succeeded,
              size: formatBundleBytes(result.totalTransferredBytes)
            })
          )
        }
      } else {
        const firstErr = result.results.find(r => !r.ok)?.error ?? tr('mesh.toast.syncPartialFailure')
        toast.error(tr('mesh.toast.syncPartial', { succeeded: result.succeeded, failed: result.failed, error: firstErr }))
      }
      await loadPeerDiff(selectedPeer.nodeId)
    } catch (error) {
      toast.error(tr('mesh.toast.syncFailed', { error: error instanceof Error ? error.message : String(error) }))
    } finally {
      setSyncing(false)
    }
  }

  if (!drawerMotion.present) return null

  const remainingSec = ticket ? Math.max(0, Math.ceil((ticket.expiresAt - nowTick) / 1000)) : 0
  const canTakeoverPeer = (peer: TrustedPeerRecord): boolean => !isHostMode && peer.relation !== 'client'

  const drawerContent = (
    <PeerMeshErrorBoundary onClose={() => setOpen(false)}>
    <OverlayScope id={drawerOverlay.id}>
    <div
      className="peer-mesh-backdrop"
      {...drawerMotion.motionProps}
      {...drawerOverlay.layerProps}
      style={{ zIndex: drawerOverlay.zIndex }}
      data-motion-axis="y"
      onClick={() => setOpen(false)}
    >
      <div ref={drawerRef} className="peer-mesh-drawer" role="dialog" aria-modal="true" aria-label={tr('mesh.common.dialogAria')} tabIndex={-1} onClick={e => e.stopPropagation()}>
        <div className="peer-mesh-header">
          <div className="peer-mesh-header__lead">
            <div className="peer-mesh-header__icon" aria-hidden="true">
              <Icon name="globe" size={16} />
            </div>
            <div className="peer-mesh-header__title-group">
              <div className="peer-mesh-header__title">{tr('mesh.common.title')}</div>
              {activeMeshPeer ? (
                <div className="peer-mesh-header__meta">
                  {tr('mesh.header.bridgedMeta', { name: activeMeshPeer.displayName })}
                </div>
              ) : status?.running ? (
                <div
                  className="peer-mesh-header__meta"
                  title={status.publicKeyFingerprint ? tr('mesh.header.fingerprint', { fingerprint: status.publicKeyFingerprint }) : undefined}
                >
                  {status.displayName} · {tr(isHostMode ? 'mesh.role.hostFull' : 'mesh.role.client')} · {(status.endpoints ?? [])[0] ?? tr('mesh.header.port', { port: status.listenPort })}
                </div>
              ) : null}
            </div>
          </div>
          <div className="peer-mesh-header__actions">
            {!activeMeshPeer && status?.enabled && (
              <>
                <div className="peer-mesh-segmented" role="tablist" aria-label={tr('mesh.role.switchAria')}>
                  <button
                    type="button"
                    className={isHostMode ? 'active' : ''}
                    disabled={savingConfig}
                    onClick={() => void handleSwitchRole('host')}
                  >
                    {tr('mesh.role.hostTab')}
                  </button>
                  <button
                    type="button"
                    className={!isHostMode ? 'active' : ''}
                    disabled={savingConfig}
                    onClick={() => void handleSwitchRole('client')}
                  >
                    {tr('mesh.role.clientTab')}
                  </button>
                </div>
                {isHostMode && (
                  <button type="button" className="peer-mesh-btn peer-mesh-btn--primary" onClick={handleOpenPairing}>
                    <Icon name="shield" size={13} />
                    <span>{tr('mesh.header.generatePairingCode')}</span>
                  </button>
                )}
                <button
                  type="button"
                  className="peer-mesh-btn peer-mesh-btn--icon"
                  disabled={loading}
                  title={tr('mesh.header.refreshStatus')}
                  aria-label={tr('mesh.header.refreshStatus')}
                  onClick={() => void refreshState()}
                >
                  <Icon name="refresh" size={13} />
                </button>
                <button
                  type="button"
                  className="peer-mesh-btn peer-mesh-btn--danger"
                  disabled={savingConfig}
                  onClick={() => void handleDisable()}
                >
                  {tr('mesh.header.disable')}
                </button>
              </>
            )}
            <button type="button" className="peer-mesh-btn peer-mesh-btn--ghost" aria-label={tr('mesh.common.close')} onClick={() => setOpen(false)}>
              <Icon name="close" size={14} />
            </button>
          </div>
        </div>

        {activeMeshPeer ? (
          <div className="peer-mesh-off">
            <div className="peer-mesh-off__icon">
              <Icon name="engine" size={28} />
            </div>
            <div className="peer-mesh-off__title">{tr('mesh.bridge.activeTitle', { name: activeMeshPeer.displayName })}</div>
            <div className="peer-mesh-off__desc">
              {tr('mesh.bridge.activeDesc')}
            </div>
            <button
              type="button"
              className="peer-mesh-btn peer-mesh-btn--primary peer-mesh-btn--lg"
              disabled={Boolean(switchingPeerId)}
              onClick={() => void handleSwitchBackLocal()}
            >
              <Icon name="engine" size={14} />
              <span>{tr(switchingPeerId ? 'mesh.bridge.switchingLocal' : 'mesh.bridge.switchLocal')}</span>
            </button>
          </div>
        ) : (
          <>
            {ticket && isHostMode && (
              <div className="peer-mesh-banner">
                <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                  <span>{tr('mesh.pairing.expiresIn', { seconds: remainingSec })}</span>
                  <span className="peer-mesh-code">{ticket.code}</span>
                  <span style={{ color: 'var(--fg-muted)' }}>{ticket.endpoint}</span>
                </div>
                <div style={{ display: 'flex', gap: 6 }}>
                  <button
                    type="button"
                    className="peer-mesh-btn"
                    onClick={() => {
                      void writeClipboardText(ticket.pairUrl).then(
                        () => toast.success(tr('mesh.toast.pairLinkCopied')),
                        () => toast.error(tr('mesh.toast.copyFailed'))
                      )
                    }}
                  >
                    <Icon name="copy" size={13} />
                    <span>{tr('mesh.pairing.copyLink')}</span>
                  </button>
                  <button type="button" className="peer-mesh-btn peer-mesh-btn--ghost" onClick={handleClosePairing}>
                    {tr('mesh.common.cancel')}
                  </button>
                </div>
              </div>
            )}

            {!status?.enabled ? (
              <div className="peer-mesh-off">
                <div className="peer-mesh-off__icon">
                  <Icon name="globe" size={28} />
                </div>
                <div className="peer-mesh-off__title">{tr('mesh.setup.title')}</div>
                <div className="peer-mesh-off__desc">
                  {tr('mesh.setup.desc')}
                </div>
                <div className="peer-mesh-off__card">
                  <label className="peer-mesh-field" htmlFor="peer-mesh-device-name">
                    <span>{tr('mesh.setup.deviceNameLabel')}</span>
                    <input
                      id="peer-mesh-device-name"
                      className="peer-mesh-input"
                      value={draftName}
                      placeholder={tr('mesh.setup.deviceNamePlaceholder')}
                      onChange={e => setDraftName(e.target.value)}
                    />
                  </label>
                  <div className="peer-mesh-role-grid">
                    <button
                      type="button"
                      className="peer-mesh-role-card"
                      disabled={savingConfig}
                      onClick={() => void handleEnableRole('host')}
                    >
                      <div className="peer-mesh-role-card__head">
                        <Icon name="engine" size={16} />
                        <strong>{tr('mesh.setup.hostCardTitle')}</strong>
                      </div>
                      <span className="peer-mesh-role-card__desc">
                        {tr('mesh.setup.hostCardDesc')}
                      </span>
                    </button>
                    <button
                      type="button"
                      className="peer-mesh-role-card"
                      disabled={savingConfig}
                      onClick={() => void handleEnableRole('client')}
                    >
                      <div className="peer-mesh-role-card__head">
                        <Icon name="plug" size={16} />
                        <strong>{tr('mesh.setup.clientCardTitle')}</strong>
                      </div>
                      <span className="peer-mesh-role-card__desc">
                        {tr('mesh.setup.clientCardDesc')}
                      </span>
                    </button>
                  </div>
                </div>
              </div>
            ) : (
              <div className="peer-mesh-body">
                <aside className="peer-mesh-sidebar">
                  <div className="peer-mesh-sidebar-section">
                    <div className="peer-mesh-section-title">
                      <span>{tr(isHostMode ? 'mesh.sidebar.hostSection' : 'mesh.sidebar.clientSection')}</span>
                      <span className="peer-mesh-section-count">{trusted.length}</span>
                    </div>
                    <div className="peer-mesh-peer-list">
                      {trusted.length === 0 && (
                        <div className="peer-mesh-inset-note">
                          {tr(isHostMode ? 'mesh.sidebar.hostEmpty' : 'mesh.sidebar.clientEmpty')}
                        </div>
                      )}
                      {trusted.map(peer => {
                        const probe = probes[peer.nodeId]
                        const active = peer.nodeId === selectedPeerId
                        const allowTakeover = canTakeoverPeer(peer)
                        return (
                          <div
                            key={peer.nodeId}
                            role="button"
                            tabIndex={0}
                            className={`peer-mesh-peer-card ${active ? 'peer-mesh-peer-card--active' : ''}`}
                            onClick={() => setSelectedPeerId(peer.nodeId)}
                            onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') setSelectedPeerId(peer.nodeId) }}
                          >
                            <div className="peer-mesh-peer-row">
                              <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                                <span className={`peer-mesh-dot ${probe?.online ? 'peer-mesh-dot--online' : ''}`} />
                                <span className="peer-mesh-peer-name">{peer.displayName}</span>
                              </div>
                              <span className="peer-mesh-tag">{tr(peer.relation === 'client' ? 'mesh.role.client' : 'mesh.role.host')}</span>
                            </div>
                            <div className="peer-mesh-peer-meta">
                              <span>{probe?.online && probe.latencyMs !== undefined ? tr('mesh.peer.onlineLatency', { ms: probe.latencyMs }) : (peer.endpoints ?? [])[0] ?? tr('mesh.peer.unknownAddress')}</span>
                              <span>{TRUST_SHORT_LABEL_KEY[peer.trustLevel] ? tr(TRUST_SHORT_LABEL_KEY[peer.trustLevel]) : peer.trustLevel}</span>
                            </div>
                            {allowTakeover && (
                              <div className="peer-mesh-peer-actions">
                                <button
                                  type="button"
                                  className="peer-mesh-btn peer-mesh-btn--xs peer-mesh-btn--primary"
                                  title={tr('mesh.peer.takeoverTitleLong')}
                                  disabled={Boolean(switchingPeerId)}
                                  onClick={e => {
                                    e.stopPropagation()
                                    void handleTakeoverEngine(peer)
                                  }}
                                >
                                  <Icon name="plug" size={11} />
                                  <span>{tr(switchingPeerId === peer.nodeId ? 'mesh.peer.takingOver' : 'mesh.peer.takeover')}</span>
                                </button>
                              </div>
                            )}
                          </div>
                        )
                      })}
                    </div>
                  </div>

                  {!isHostMode && (
                    <>
                      <div className="peer-mesh-sidebar-section">
                        <div className="peer-mesh-section-title">
                          <span>{tr('mesh.nearby.title')}</span>
                          <span className="peer-mesh-section-count">{nearbyHosts.length}</span>
                        </div>
                        <div className="peer-mesh-peer-list">
                          {nearbyHosts.length === 0 && (
                            <div className="peer-mesh-inset-note">
                              {tr('mesh.nearby.searching')}
                            </div>
                          )}
                          {nearbyHosts.map(d => (
                            <div key={d.nodeId} className="peer-mesh-peer-card" onClick={() => setPairEndpoint(d.endpoint)}>
                              <div className="peer-mesh-peer-row">
                                <span className="peer-mesh-peer-name">{d.displayName}</span>
                                <span className="peer-mesh-tag">{tr(d.pairingOpen ? 'mesh.nearby.waitingPair' : 'mesh.role.host')}</span>
                              </div>
                              <div className="peer-mesh-peer-meta">
                                <span>{tr('mesh.nearby.clickToFill', { endpoint: d.endpoint })}</span>
                              </div>
                            </div>
                          ))}
                        </div>
                      </div>

                      <div className="peer-mesh-sidebar-section peer-mesh-pair-box">
                        <div className="peer-mesh-section-title">
                          <span>{tr('mesh.pair.title')}</span>
                        </div>
                        <div className="peer-mesh-input-group">
                          <input
                            className="peer-mesh-input"
                            placeholder={tr('mesh.pair.endpointPlaceholder')}
                            title={tr('mesh.pair.endpointTitle')}
                            value={pairEndpoint}
                            onChange={e => setPairEndpoint(e.target.value)}
                          />
                          {!pairEndpoint.trim().toLowerCase().startsWith('aether://pair') && (
                            <input
                              className="peer-mesh-input"
                              placeholder={tr('mesh.pair.codePlaceholder')}
                              value={pairCode}
                              maxLength={8}
                              onChange={e => setPairCode(e.target.value)}
                            />
                          )}
                        </div>
                        <button
                          type="button"
                          className="peer-mesh-btn peer-mesh-btn--primary peer-mesh-btn--block"
                          disabled={pairingBusy || !pairEndpoint.trim()}
                          onClick={() => void handlePairSubmit()}
                        >
                          <Icon name="plus" size={13} />
                          <span>{tr(pairingBusy ? 'mesh.pair.connecting' : 'mesh.pair.connectNow')}</span>
                        </button>
                      </div>
                    </>
                  )}
                </aside>

                <section className="peer-mesh-main">
                  {!selectedPeer ? (
                    <div className="peer-mesh-empty">
                      <div className="peer-mesh-empty__icon" aria-hidden="true">
                        <Icon name="source-merge" size={22} />
                      </div>
                      <div className="peer-mesh-empty__title">
                        {tr(isHostMode ? 'mesh.empty.hostTitle' : 'mesh.empty.clientTitle')}
                      </div>
                      <div className="peer-mesh-empty__desc">
                        {tr(isHostMode ? 'mesh.empty.hostDesc' : 'mesh.empty.clientDesc')}
                      </div>
                      {isHostMode && (
                        <button type="button" className="peer-mesh-btn peer-mesh-btn--primary" onClick={handleOpenPairing}>
                          <Icon name="shield" size={13} />
                          <span>{tr('mesh.header.generatePairingCode')}</span>
                        </button>
                      )}
                    </div>
                  ) : (
                    <>
                      <div className="peer-mesh-toolbar">
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                          <strong style={{ fontSize: 13.5 }}>{selectedPeer.displayName}</strong>
                          <div className="peer-mesh-segmented" role="tablist">
                            <button
                              type="button"
                              className={direction === 'pull' ? 'active' : ''}
                              onClick={() => { setDirection('pull'); setSelectedIds(new Set()) }}
                            >
                              {tr('mesh.toolbar.pullToLocal')}
                            </button>
                            <button
                              type="button"
                              className={direction === 'push' ? 'active' : ''}
                              onClick={() => { setDirection('push'); setSelectedIds(new Set()) }}
                            >
                              {tr('mesh.toolbar.pushToPeer')}
                            </button>
                          </div>
                          {filteredEntries.length > 0 && (
                            <button type="button" className="peer-mesh-btn" onClick={handleSelectAll}>
                              {selectedIds.size === filteredEntries.length
                                ? tr('mesh.toolbar.deselectAll')
                                : tr('mesh.toolbar.selectAllCount', { count: filteredEntries.length })}
                            </button>
                          )}
                        </div>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                          {canTakeoverPeer(selectedPeer) && (
                            <button
                              type="button"
                              className="peer-mesh-btn peer-mesh-btn--primary"
                              style={{ height: 28, fontSize: 12 }}
                              title={tr('mesh.peer.takeoverTitleShort')}
                              disabled={Boolean(switchingPeerId)}
                              onClick={() => void handleTakeoverEngine(selectedPeer)}
                            >
                              <Icon name="plug" size={12} />
                              <span>{tr(switchingPeerId === selectedPeer.nodeId ? 'mesh.peer.takingOver' : 'mesh.peer.takeover')}</span>
                            </button>
                          )}
                          {isHostMode && (
                            <Select
                              ariaLabel={tr('mesh.toolbar.trustAria')}
                              value={selectedPeer.trustLevel === 'sync' ? 'sync' : 'dispatch'}
                              options={getTrustLevelOptions(tr)}
                              onChange={value => void handleChangeTrust(selectedPeer, value as PeerTrustLevel)}
                              className="peer-mesh-trust-select"
                              panelClassName="peer-mesh-select-panel"
                              width={260}
                              align="end"
                            />
                          )}
                          <button
                            type="button"
                            className="peer-mesh-btn"
                            disabled={diffLoading}
                            title={tr('mesh.toolbar.refreshDiff')}
                            aria-label={tr('mesh.toolbar.refreshDiff')}
                            onClick={() => void loadPeerDiff(selectedPeer.nodeId)}
                          >
                            <Icon name="refresh" size={13} />
                          </button>
                          <button
                            type="button"
                            className="peer-mesh-btn peer-mesh-btn--danger"
                            title={tr('mesh.toolbar.disconnect')}
                            aria-label={tr('mesh.toolbar.disconnect')}
                            onClick={() => void handleRemovePeer(selectedPeer)}
                          >
                            <Icon name="trash" size={13} />
                          </button>
                        </div>
                      </div>

                      <div className="peer-mesh-sessions">
                        {diffLoading ? (
                          <div className="peer-mesh-empty">{tr('mesh.sessions.comparing')}</div>
                        ) : !diff ? (
                          <div className="peer-mesh-empty">{tr('mesh.error.offline')}</div>
                        ) : direction === 'pull' && !diff.peerOnline ? (
                          <div className="peer-mesh-empty">{formatPeerDiffError(diff, tr)}</div>
                        ) : filteredEntries.length === 0 ? (
                          <div className="peer-mesh-empty">
                            {tr(direction === 'pull' ? 'mesh.sessions.emptyPull' : 'mesh.sessions.emptyPush')}
                          </div>
                        ) : (
                          <>
                            {direction === 'push' && !diff.peerOnline && (
                              <div className="peer-mesh-inset-note" style={{ marginBottom: 8 }}>
                                {formatPeerDiffError(diff, tr)}
                              </div>
                            )}
                            {filteredEntries.map(entry => {
                              const checked = selectedIds.has(entry.sessionId)
                              const meta = direction === 'pull' ? entry.remote : entry.local
                              return (
                                <div
                                  key={entry.sessionId}
                                  className={`peer-mesh-session-row ${checked ? 'peer-mesh-session-row--selected' : ''}`}
                                >
                                  <label className="peer-mesh-session-pick">
                                    <input
                                      type="checkbox"
                                      checked={checked}
                                      onChange={() => toggleSelectSession(entry.sessionId)}
                                    />
                                    <div style={{ minWidth: 0 }}>
                                      <div className="peer-mesh-session-title">{entry.title}</div>
                                      <div className="peer-mesh-session-sub">
                                        <span>{tr('mesh.session.messageCount', { count: meta?.messageCount ?? 0 })}</span>
                                        <span>· {tr(AFFINITY_LABEL_KEY[entry.workspaceAffinity])}</span>
                                        {meta?.workspace?.normalizedName && <span>· {meta.workspace.normalizedName}</span>}
                                        {meta?.workspace && meta.workspace.totalBytes > 0 && (
                                          <span>· {formatBundleBytes(meta.workspace.totalBytes)}</span>
                                        )}
                                      </div>
                                    </div>
                                  </label>
                                  <div className="peer-mesh-session-actions">
                                    <span className={`peer-mesh-badge peer-mesh-badge--${entry.status}`}>
                                      {tr(DIFF_STATUS_LABEL_KEY[entry.status])}
                                    </span>
                                  </div>
                                </div>
                              )
                            })}
                          </>
                        )}
                      </div>

                      <div className="peer-mesh-footer">
                        <div className="peer-mesh-footer-row">
                          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                            <span className="peer-mesh-footer-hint">{tr('mesh.footer.workspaceLabel')}</span>
                            <div className="peer-mesh-segmented">
                              <button
                                type="button"
                                className={workspaceMode === 'none' ? 'active' : ''}
                                onClick={() => setWorkspaceMode('none')}
                              >
                                {tr('mesh.footer.modeNone')}
                              </button>
                              <button
                                type="button"
                                className={workspaceMode === 'delta' ? 'active' : ''}
                                onClick={() => setWorkspaceMode('delta')}
                              >
                                {tr('mesh.footer.modeDelta')}
                              </button>
                              <button
                                type="button"
                                className={workspaceMode === 'full' ? 'active' : ''}
                                onClick={() => setWorkspaceMode('full')}
                              >
                                {tr('mesh.footer.modeFull')}
                              </button>
                            </div>
                          </div>
                          <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, cursor: 'pointer' }}>
                            <input type="checkbox" checked={asCopy} onChange={e => setAsCopy(e.target.checked)} />
                            <span>{tr('mesh.footer.asCopy')}</span>
                          </label>
                        </div>

                        {workspaceMode !== 'none' && (
                          <div className="peer-mesh-footer-row">
                            <input
                              className="peer-mesh-input"
                              style={{ flex: 1, minWidth: 220 }}
                              placeholder={tr('mesh.footer.targetDirPlaceholder')}
                              value={targetWorkspaceDir}
                              onChange={e => setTargetWorkspaceDir(e.target.value)}
                            />
                            {direction === 'pull' && (
                              <button
                                type="button"
                                className="peer-mesh-btn"
                                onClick={async () => {
                                  const picked = await pickFolder()
                                  if (picked) setTargetWorkspaceDir(picked)
                                }}
                              >
                                <Icon name="folder-open-outline" size={14} />
                                <span>{tr('mesh.footer.pickDir')}</span>
                              </button>
                            )}
                          </div>
                        )}

                        <div className="peer-mesh-footer-row">
                          <span className="peer-mesh-footer-hint">
                            {tr('mesh.footer.selectedSummary', { count: selectedIds.size })}
                          </span>
                          <button
                            type="button"
                            className="peer-mesh-btn peer-mesh-btn--primary"
                            disabled={syncing || selectedIds.size === 0 || !diff?.peerOnline}
                            onClick={() => void handleSync()}
                          >
                            <Icon name="source-pull" size={14} />
                            <span>
                              {syncing
                                ? tr('mesh.footer.syncing')
                                : tr(direction === 'pull' ? 'mesh.footer.pullSelected' : 'mesh.footer.pushSelected', { count: selectedIds.size })}
                            </span>
                          </button>
                        </div>
                      </div>
                    </>
                  )}
                </section>
              </div>
            )}
          </>
        )}
      </div>
    </div>
    </OverlayScope>
    </PeerMeshErrorBoundary>
  )

  return typeof document !== 'undefined' ? createPortal(drawerContent, document.body) : drawerContent
}
