import { formatEngineStartupStage, type EngineSnapshot } from './ipc'
import type { GraphicsMode } from './graphics'

/** Deliberately flat and closed: no paths, account data, tokens or raw responses. */
export interface ApplicationDiagnostics {
  desktopVersion: string
  platform: string
  arch: string
  electronVersion: string
  chromiumVersion: string
  nodeVersion: string
  enginePhase: EngineSnapshot['phase']
  engineMode: EngineSnapshot['mode']
  engineVersion: string | null
  engineLocalProcess: boolean
  enginePreferredPort: number | null
  enginePort: number | null
  enginePortFallback: boolean
  engineStartupStage: string | null
  engineBuildId: string | null
  graphicsMode: GraphicsMode
}

export interface ApplicationDiagnosticsInput {
  desktopVersion: string
  platform: string
  arch: string
  electronVersion: string
  chromiumVersion: string
  nodeVersion: string
  engine: EngineSnapshot
  graphicsMode: GraphicsMode
}

export function buildApplicationDiagnostics(input: ApplicationDiagnosticsInput): ApplicationDiagnostics {
  const engine = input.engine
  return {
    desktopVersion: input.desktopVersion,
    platform: input.platform,
    arch: input.arch,
    electronVersion: input.electronVersion,
    chromiumVersion: input.chromiumVersion,
    nodeVersion: input.nodeVersion,
    enginePhase: engine.phase,
    engineMode: engine.mode,
    engineVersion: engine.version,
    engineLocalProcess: engine.mode === 'embedded' && engine.pid !== null && !engine.adopted,
    enginePreferredPort: engine.mode === 'embedded' ? engine.preferredPort ?? null : null,
    enginePort: engine.mode === 'embedded' ? engine.port ?? engine.attemptedPort ?? null : null,
    enginePortFallback: engine.portFallbackReason === 'occupied',
    engineStartupStage: engine.startupStage ? formatEngineStartupStage(engine.startupStage) : null,
    engineBuildId: engine.buildId ?? null,
    graphicsMode: input.graphicsMode
  }
}

export interface ApplicationDiagnosticsLabels {
  desktopVersion: string
  platform: string
  arch: string
  enginePhase: string
  engineMode: string
  engineVersion: string
  engineLocalProcess: string
  enginePreferredPort: string
  enginePort: string
  enginePortFallback: string
  engineStartupStage: string
  engineBuildId: string
  graphicsMode: string
  unknown: string
  yes: string
  no: string
  formatStartupStage?: (stage: string) => string
}

const DEFAULT_DIAGNOSTICS_LABELS: ApplicationDiagnosticsLabels = {
  desktopVersion: '桌面版本',
  platform: '平台',
  arch: '架构',
  enginePhase: '引擎状态',
  engineMode: '引擎模式',
  engineVersion: '引擎版本',
  engineLocalProcess: '本机引擎进程',
  enginePreferredPort: '首选端口',
  enginePort: '实际或尝试端口',
  enginePortFallback: '端口被占后自动切换',
  engineStartupStage: '启动失败阶段',
  engineBuildId: '引擎构建',
  graphicsMode: '图形模式',
  unknown: '未知',
  yes: '是',
  no: '否'
}

export function formatApplicationDiagnostics(
  diagnostics: ApplicationDiagnostics,
  labels: ApplicationDiagnosticsLabels = DEFAULT_DIAGNOSTICS_LABELS
): string {
  const startupStage = diagnostics.engineStartupStage
    ? (labels.formatStartupStage ? labels.formatStartupStage(diagnostics.engineStartupStage) : diagnostics.engineStartupStage)
    : '—'
  return [
    [labels.desktopVersion, diagnostics.desktopVersion],
    [labels.platform, diagnostics.platform],
    [labels.arch, diagnostics.arch],
    ['Electron', diagnostics.electronVersion],
    ['Chromium', diagnostics.chromiumVersion],
    ['Node', diagnostics.nodeVersion],
    [labels.enginePhase, diagnostics.enginePhase],
    [labels.engineMode, diagnostics.engineMode],
    [labels.engineVersion, diagnostics.engineVersion ?? labels.unknown],
    [labels.engineLocalProcess, diagnostics.engineLocalProcess ? labels.yes : labels.no],
    [labels.enginePreferredPort, diagnostics.enginePreferredPort ?? '—'],
    [labels.enginePort, diagnostics.enginePort ?? '—'],
    [labels.enginePortFallback, diagnostics.enginePortFallback ? labels.yes : labels.no],
    [labels.engineStartupStage, startupStage],
    [labels.engineBuildId, diagnostics.engineBuildId ?? labels.unknown],
    [labels.graphicsMode, diagnostics.graphicsMode]
  ].map(([label, value]) => `${label}: ${value}`).join('\n')
}
