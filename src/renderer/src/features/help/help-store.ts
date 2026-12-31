import { formatApplicationDiagnostics } from '@shared/application-diagnostics'
import { writeClipboardText } from '@renderer/core/clipboard'
import { t } from '@renderer/core/i18n'

const STARTUP_STAGE_KEYS: Record<string, string> = {
  准备引擎包: 'app.engineStage.runtime',
  选择监听端口: 'app.engineStage.port',
  创建引擎进程: 'app.engineStage.process',
  等待健康检查: 'app.engineStage.health',
  校验引擎身份: 'app.engineStage.meta',
  验证工具访问: 'app.engineStage.tools',
  关闭引擎进程: 'app.engineStage.cleanup',
  runtime: 'app.engineStage.runtime',
  port: 'app.engineStage.port',
  process: 'app.engineStage.process',
  health: 'app.engineStage.health',
  meta: 'app.engineStage.meta',
  tools: 'app.engineStage.tools',
  cleanup: 'app.engineStage.cleanup'
}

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
  return formatApplicationDiagnostics(await window.aether.application.getDiagnostics(), {
    desktopVersion: t('app.diagnostics.desktopVersion'),
    platform: t('app.diagnostics.platform'),
    arch: t('app.diagnostics.arch'),
    enginePhase: t('app.diagnostics.enginePhase'),
    engineMode: t('app.diagnostics.engineMode'),
    engineVersion: t('app.diagnostics.engineVersion'),
    engineLocalProcess: t('app.diagnostics.engineLocalProcess'),
    enginePreferredPort: t('app.diagnostics.enginePreferredPort'),
    enginePort: t('app.diagnostics.enginePort'),
    enginePortFallback: t('app.diagnostics.enginePortFallback'),
    engineStartupStage: t('app.diagnostics.engineStartupStage'),
    engineBuildId: t('app.diagnostics.engineBuildId'),
    graphicsMode: t('app.diagnostics.graphicsMode'),
    unknown: t('app.diagnostics.unknown'),
    yes: t('app.diagnostics.yes'),
    no: t('app.diagnostics.no'),
    formatStartupStage: (stage) => {
      const key = STARTUP_STAGE_KEYS[stage]
      return key ? t(key) : stage
    }
  })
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
