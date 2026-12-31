import type { CommandSandboxStatus } from '@shared/command-job'
import { sanitizeDiagnostic } from '@renderer/core/errors/issue-diagnostics'

import { t } from '../i18n'
function mechanismLabel(mechanism: CommandSandboxStatus['mechanism']): string | undefined {
  const map: Record<CommandSandboxStatus['mechanism'], string> = {
  none: t('core.sandbox.mechanismNone'),
  'windows-restricted-token-low-il-job': 'Windows Low IL',
  'windows-appcontainer': 'Windows AppContainer',
  'macos-seatbelt': 'macOS Seatbelt',
  'linux-bwrap': 'Linux bwrap',
  'linux-landlock-seccomp': 'Linux Landlock'
  }
  return Object.hasOwn(map, mechanism) ? map[mechanism] : undefined
}

/** Direct network isolation alone does not rule out policy-proxied traffic. */
function networkState(sandbox: CommandSandboxStatus): { label: string; warning: boolean } {
  if (sandbox.networkIsolated === false) return { label: t('core.sandbox.networkUnisolated'), warning: true }
  if (sandbox.networkMode === 'full' && sandbox.networkIsolated !== true) return { label: t('core.sandbox.networkUnisolated'), warning: true }
  if (sandbox.networkIsolated === true) {
    if (sandbox.networkMode === 'none') return { label: t('core.sandbox.networkBlocked'), warning: false }
    if (sandbox.networkMode === 'proxy-only') return { label: t('core.sandbox.networkProxyOnly'), warning: false }
  }
  return { label: t('core.sandbox.networkUnknown'), warning: true }
}

export function sandboxBadgeInfo(sandbox?: CommandSandboxStatus): { label: string; title: string; warning: boolean } | undefined {
  if (!sandbox) return undefined
  const mechanism = mechanismLabel(sandbox.mechanism)
  if (sandbox.enforced !== true || !mechanism || sandbox.mechanism === 'none') {
    if (!sandbox.requestedMode || sandbox.requestedMode === 'none') return undefined
    const reason = typeof sandbox.fallbackReason === 'string' ? sanitizeDiagnostic(sandbox.fallbackReason).trim() : ''
    return reason
      ? { label: t('core.sandbox.inactiveLabel'), title: t('core.sandbox.inactiveTitle', { reason }), warning: true }
      : { label: t('core.sandbox.unconfirmedLabel'), title: t('core.sandbox.unconfirmedTitle'), warning: true }
  }
  const mode = sandbox.fsMode ?? sandbox.effectiveMode
  const files = mode === 'workspace-write' ? t('core.sandbox.filesWorkspaceWrite') : mode === 'read-only' ? t('core.sandbox.filesReadOnly')
    : mode === 'none' ? t('core.sandbox.filesUnisolated') : t('core.sandbox.filesUnknown')
  const network = networkState(sandbox)
  const label = `${files} · ${network.label}`
  const identity = sandbox.integritySid ? ` · ${sandbox.integritySid}` : ''
  return {
    label,
    title: t('core.sandbox.activeTitle', { mechanism, identity, label }),
    warning: (mode !== 'read-only' && mode !== 'workspace-write') || network.warning
  }
}
