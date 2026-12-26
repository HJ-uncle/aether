import assert from 'node:assert/strict'
import { test } from 'node:test'
import { downloadArtifact } from '../prepare-windows-toolchains.mjs'

const spec = { url: 'https://example.com/archive.zip' }

test('retries a connection reset and returns the downloaded archive', async () => {
  const originalFetch = globalThis.fetch
  let calls = 0
  globalThis.fetch = async () => {
    calls += 1
    if (calls === 1)
      throw new TypeError('fetch failed', {
        cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' })
      })
    return {
      ok: true,
      url: spec.url,
      arrayBuffer: async () => Uint8Array.from([1, 2, 3]).buffer
    }
  }
  try {
    assert.deepEqual(await downloadArtifact(spec), Buffer.from([1, 2, 3]))
    assert.equal(calls, 2)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('does not retry a permanent HTTP error', async () => {
  const originalFetch = globalThis.fetch
  let calls = 0
  globalThis.fetch = async () => {
    calls += 1
    return { ok: false, status: 404 }
  }
  try {
    await assert.rejects(downloadArtifact(spec), /Download failed: 404/)
    assert.equal(calls, 1)
  } finally {
    globalThis.fetch = originalFetch
  }
})
