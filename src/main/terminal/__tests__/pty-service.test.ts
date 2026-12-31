import { describe, expect, it } from 'vitest'
import { detectWindowsPtyInfo } from '../pty-service'

describe('detectWindowsPtyInfo', () => {
  it('returns conpty with parsed build number on Windows 10 1903+ / Windows 11', () => {
    expect(detectWindowsPtyInfo('win32', '10.0.26300')).toEqual({
      backend: 'conpty',
      buildNumber: 26300
    })
    expect(detectWindowsPtyInfo('win32', '10.0.18309')).toEqual({
      backend: 'conpty',
      buildNumber: 18309
    })
  })

  it('falls back to winpty on older Windows builds and undefined on non-Windows', () => {
    expect(detectWindowsPtyInfo('win32', '10.0.17763')).toEqual({
      backend: 'winpty',
      buildNumber: 17763
    })
    expect(detectWindowsPtyInfo('darwin', '24.3.0')).toBeUndefined()
    expect(detectWindowsPtyInfo('linux', '6.8.0-45-generic')).toBeUndefined()
    expect(detectWindowsPtyInfo('win32', 'invalid')).toBeUndefined()
  })
})
