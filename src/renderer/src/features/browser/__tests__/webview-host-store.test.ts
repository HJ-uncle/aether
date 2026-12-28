import { afterEach, describe, expect, it } from 'vitest'
import {
  getMountedWebviewEntries,
  getWebviewPresentation,
  mountWebviewEntry,
  projectWebviewBox,
  resetWebviewHostStoreForTests,
  setWebviewPaintLease,
  setWebviewSlotLayout,
  unmountWebviewEntry
} from '../webview-host-store'

afterEach(() => {
  resetWebviewHostStoreForTests()
})

describe('webview-host-store', () => {
  it('projects viewport emulation geometry accurately across hostZoom factors', () => {
    const slot = { x: 200, y: 80, width: 800, height: 600 }
    // Fit mode keeps slot CSS rectangle untouched
    expect(projectWebviewBox(slot, null, 1.25)).toEqual({ x: 200, y: 80, width: 800, height: 600 })

    // Phone 390x844 at zoom 1.0: scale = 600 / 844 ≈ 0.7109 -> 277 x 600 centered in 800
    const phone1x = projectWebviewBox(slot, { width: 390, height: 844, mobile: true, deviceScaleFactor: 2 }, 1)
    expect(phone1x.height).toBe(600)
    expect(phone1x.width).toBe(277)
    expect(phone1x.x).toBe(200 + Math.round((800 - 277) / 2))

    // Phone 390x844 at hostZoom 1.25: DIP slot is 1000 x 750 -> scale = 750 / 844 ≈ 0.8886
    // CSS size = viewport * scale / 1.25 -> height stays 600, width stays 277 (matching DIP 346 x 750!)
    const phone125x = projectWebviewBox(slot, { width: 390, height: 844, mobile: true, deviceScaleFactor: 2 }, 1.25)
    expect(phone125x.height).toBe(600)
    expect(phone125x.width).toBe(277)
  })

  it('transitions cleanly between visible, hidden parking, and paint-lease modes', () => {
    mountWebviewEntry('tab-1', 'tok-1')
    expect(getMountedWebviewEntries()).toEqual([{ tabId: 'tab-1', attachToken: 'tok-1' }])

    // Initially hidden with default fallback size
    expect(getWebviewPresentation('tab-1').mode).toBe('hidden')

    // Slot becomes visible
    setWebviewSlotLayout('tab-1', {
      bounds: { x: 240, y: 90, width: 900, height: 620 },
      viewport: null,
      hostZoom: 1,
      visible: true,
      borderRadius: '10px'
    })
    expect(getWebviewPresentation('tab-1')).toEqual({
      mode: 'visible',
      rect: { x: 240, y: 90, width: 900, height: 620 },
      borderRadius: '10px'
    })

    // Slot unmounts (tab hidden/parked), retains last sized rect
    setWebviewSlotLayout('tab-1', null)
    expect(getWebviewPresentation('tab-1')).toEqual({
      mode: 'hidden',
      rect: { x: 240, y: 90, width: 900, height: 620 },
      borderRadius: '0px'
    })

    // Background screenshot acquires paint-lease -> opacity 0.001 at (0, 0) with last size
    setWebviewPaintLease('tab-1', 'req-1', true)
    expect(getWebviewPresentation('tab-1')).toEqual({
      mode: 'paint-lease',
      rect: { x: 0, y: 0, width: 900, height: 620 },
      borderRadius: '0px'
    })

    // Releasing paint-lease returns to hidden parking
    setWebviewPaintLease('tab-1', 'req-1', false)
    expect(getWebviewPresentation('tab-1').mode).toBe('hidden')

    unmountWebviewEntry('tab-1')
    expect(getMountedWebviewEntries()).toEqual([])
  })
})
