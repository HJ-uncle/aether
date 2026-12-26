export type GraphicsMode = 'auto' | 'enabled' | 'software'
export type VisualEffects = 'auto' | 'full' | 'reduced' | 'solid'
export type EffectiveEffects = Exclude<VisualEffects, 'auto'>
export type NativeWindowMaterial = 'none' | 'mica'
export type WindowSurfaceMode = 'opaque' | 'mica'

export interface GraphicsRecovery {
  reason: 'gpu-process-failed' | 'startup-interrupted'
  at: string
  exitCode?: number
}

export interface WindowSurfacePolicy {
  nativeMaterialSupported: boolean
  nativeMaterial: NativeWindowMaterial
  opaqueSurface: boolean
}

export interface GraphicsSnapshot {
  configuredMode: GraphicsMode
  bootMode: GraphicsMode
  hardwareAcceleration: boolean
  gpuCompositing: string
  environmentOverride: boolean
  restartRequired: boolean
  recovery: GraphicsRecovery | null
  nativeMaterialSupported: boolean
  nativeMaterial: NativeWindowMaterial
  opaqueSurface: boolean
}

export const TITLE_BAR_HEIGHT = 46
export const WINDOW_TRANSPARENT_BG = '#00000000'

/** Electron setBackgroundMaterial requires Windows 11 22H2 (build 22621) or newer. */
export function isWindowsMicaSupported(platform: string, osRelease: string): boolean {
  if (platform !== 'win32') return false
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(osRelease.trim())
  if (!match) return false
  const major = Number(match[1])
  const minor = Number(match[2])
  const build = Number(match[3])
  return major > 10 || (major === 10 && minor > 0) || (major === 10 && minor === 0 && build >= 22621)
}

/** Matches --bg-app tokens so fallback solid surfaces avoid first-frame flashes. */
export function resolveWindowFallbackColor(prefersDark: boolean): string {
  return prefersDark ? '#1c1c1e' : '#f2f2f4'
}

export function resolveTitleBarOverlayOptions(
  prefersDark: boolean,
  height = TITLE_BAR_HEIGHT
): { color: string; symbolColor: string; height: number } {
  return {
    color: WINDOW_TRANSPARENT_BG,
    symbolColor: prefersDark ? '#f2f2f7' : '#1d1d1f',
    height
  }
}

export function resolveWindowSurfacePolicy(input: {
  platform: string
  osRelease: string
  hardwareAcceleration: boolean
  visualEffects: VisualEffects
  reduceTransparency?: boolean
}): WindowSurfacePolicy {
  const nativeMaterialSupported = isWindowsMicaSupported(input.platform, input.osRelease)
  const useMica =
    nativeMaterialSupported &&
    input.hardwareAcceleration &&
    input.visualEffects !== 'solid' &&
    !input.reduceTransparency
  return {
    nativeMaterialSupported,
    nativeMaterial: useMica ? 'mica' : 'none',
    opaqueSurface: !useMica
  }
}

export function isGraphicsMode(value: unknown): value is GraphicsMode {
  return value === 'auto' || value === 'enabled' || value === 'software'
}

/** Hardware acceleration defaults to auto on all platforms; GPU process failures
 * automatically fall back to software via graphics-recovery.json on next launch. */
export function defaultGraphicsMode(_platform: string): GraphicsMode {
  return 'auto'
}

export function isVisualEffects(value: unknown): value is VisualEffects {
  return value === 'auto' || value === 'full' || value === 'reduced' || value === 'solid'
}

/** Explicit overrides support diagnostics without changing the saved preference. */
export function shouldUseHardware(
  mode: GraphicsMode,
  recovery: GraphicsRecovery | null,
  override?: string
): boolean {
  if (override === '0') return false
  if (override === '1') return true
  return mode === 'enabled' || (mode === 'auto' && recovery === null)
}

/** Software compositing must never pay for backdrop sampling, even with a saved full preference. */
export function resolveVisualEffects(
  preference: VisualEffects,
  accelerated: boolean,
  reduceTransparency: boolean
): EffectiveEffects {
  if (!accelerated || reduceTransparency || preference === 'solid') return 'solid'
  return preference === 'auto' ? 'reduced' : preference
}
