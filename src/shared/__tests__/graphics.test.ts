import { describe, expect, it } from 'vitest'
import {
  isWindowsMicaSupported,
  resolveTitleBarOverlayOptions,
  resolveVisualEffects,
  resolveWindowFallbackColor,
  resolveWindowSurfacePolicy,
  TITLE_BAR_HEIGHT,
  WINDOW_TRANSPARENT_BG
} from '../graphics'

describe('Windows Mica window surface policy', () => {
  it('supports Mica only on Windows 11 22H2 (build 22621) and newer', () => {
    expect(isWindowsMicaSupported('win32', '10.0.22621')).toBe(true)
    expect(isWindowsMicaSupported('win32', '10.0.26100')).toBe(true)
    expect(isWindowsMicaSupported('win32', '10.0.22000')).toBe(false)
    expect(isWindowsMicaSupported('win32', '10.0.19045')).toBe(false)
    expect(isWindowsMicaSupported('win32', 'invalid')).toBe(false)
    expect(isWindowsMicaSupported('darwin', '24.0.0')).toBe(false)
    expect(isWindowsMicaSupported('linux', '6.8.0')).toBe(false)
  })

  it('enables Mica when supported, accelerated, and not forced opaque', () => {
    expect(
      resolveWindowSurfacePolicy({
        platform: 'win32',
        osRelease: '10.0.26100',
        hardwareAcceleration: true,
        visualEffects: 'auto'
      })
    ).toEqual({
      nativeMaterialSupported: true,
      nativeMaterial: 'mica',
      opaqueSurface: false
    })
  })

  it('falls back to opaque surface for software rendering, solid mode, reduced transparency, or unsupported OS', () => {
    expect(
      resolveWindowSurfacePolicy({
        platform: 'win32',
        osRelease: '10.0.26100',
        hardwareAcceleration: false,
        visualEffects: 'auto'
      })
    ).toEqual({
      nativeMaterialSupported: true,
      nativeMaterial: 'none',
      opaqueSurface: true
    })
    expect(
      resolveWindowSurfacePolicy({
        platform: 'win32',
        osRelease: '10.0.26100',
        hardwareAcceleration: true,
        visualEffects: 'solid'
      })
    ).toEqual({
      nativeMaterialSupported: true,
      nativeMaterial: 'none',
      opaqueSurface: true
    })
    expect(
      resolveWindowSurfacePolicy({
        platform: 'win32',
        osRelease: '10.0.26100',
        hardwareAcceleration: true,
        visualEffects: 'auto',
        reduceTransparency: true
      })
    ).toEqual({
      nativeMaterialSupported: true,
      nativeMaterial: 'none',
      opaqueSurface: true
    })
    expect(
      resolveWindowSurfacePolicy({
        platform: 'win32',
        osRelease: '10.0.19045',
        hardwareAcceleration: true,
        visualEffects: 'full'
      })
    ).toEqual({
      nativeMaterialSupported: false,
      nativeMaterial: 'none',
      opaqueSurface: true
    })
  })

  it('returns matching fallback colors and transparent titleBarOverlay options', () => {
    expect(resolveWindowFallbackColor(true)).toBe('#1c1c1e')
    expect(resolveWindowFallbackColor(false)).toBe('#f2f2f4')
    expect(resolveTitleBarOverlayOptions(true)).toEqual({
      color: WINDOW_TRANSPARENT_BG,
      symbolColor: '#f2f2f7',
      height: TITLE_BAR_HEIGHT
    })
    expect(resolveTitleBarOverlayOptions(false)).toEqual({
      color: WINDOW_TRANSPARENT_BG,
      symbolColor: '#1d1d1f',
      height: TITLE_BAR_HEIGHT
    })
  })

  it('keeps auto visual effects on reduced when accelerated and solid otherwise', () => {
    expect(resolveVisualEffects('auto', true, false)).toBe('reduced')
    expect(resolveVisualEffects('full', true, false)).toBe('full')
    expect(resolveVisualEffects('auto', false, false)).toBe('solid')
    expect(resolveVisualEffects('full', true, true)).toBe('solid')
  })
})
