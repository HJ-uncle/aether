import { formatApplicationDiagnostics } from '@shared/application-diagnostics'
import { writeClipboardText } from '@renderer/core/clipboard'

export type HelpDialogState =
  | { kind: 'about' }
  | { kind: 'diagnostics'; summary?: string; failed?: boolean }

let current: HelpDialogState | null = null
const listeners = new Set<() => void>()
function publish(state: HelpDialogState | null): void {
  current = state
  for (const listener of listeners) listener()
}
export function subscribeHelpDialogs(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}
export function getHelpDialogState(): HelpDialogState | null { return current }
export function closeHelpDialog(): void { publish(null) }
export function openAboutDialog(): void { publish({ kind: 'about' }) }

async function readDiagnostics(): Promise<string> {
  return formatApplicationDiagnostics(await window.aether.application.getDiagnostics())
}

export async function openDiagnosticsDialog(): Promise<void> {
  const request = { kind: 'diagnostics' } as const
  publish(request)
  try {
    const summary = await readDiagnostics()
    // A late reply must not replace a newer dialog or reopen a dismissed one.
    if (current === request) publish({ ...request, summary })
  } catch {
    if (current === request) publish({ ...request, failed: true })
  }
}

export async function copyDiagnostics(): Promise<void> {
  const visible = current?.kind === 'diagnostics' ? current.summary : undefined
  await writeClipboardText(visible ?? await readDiagnostics())
}
