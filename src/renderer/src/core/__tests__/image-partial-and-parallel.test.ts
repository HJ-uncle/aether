import { afterEach, describe, expect, it } from 'vitest'
import { summarizeImageBatch } from '../../features/artifacts/ImageBatchProgress'
import { formatGeneratedImageModelMeta } from '../../features/artifacts/GeneratedImage'
import {
  clearImagePartialPreviews,
  getImagePartialPreview,
  setImagePartialPreview
} from '../engine/image-partial-preview'

afterEach(() => {
  clearImagePartialPreviews()
})

describe('Parallel image batch progress & transient partial_image preview store', () => {
  it('summarizes multiple concurrent running frames cleanly', () => {
    const summary = summarizeImageBatch({
      frames: [
        { index: 1, prompt: 'A', state: 'running' },
        { index: 2, prompt: 'B', state: 'running' },
        { index: 3, prompt: 'C', state: 'queued' }
      ]
    })
    expect(summary.runningFrames).toHaveLength(2)
    expect(summary.waiting).toBe(1)
    expect(summary.isActive).toBe(true)
    expect(summary.statusText).toMatch(/2/)
  })

  it('stores, preserves pixels across non-pixel phase updates, caps slots, and clears cleanly', () => {
    setImagePartialPreview({
      runId: 'run-a',
      frameIndex: 1,
      partialIndex: 0,
      phase: 'partial_image',
      dataUrl: 'data:image/png;base64,AAA='
    })
    expect(getImagePartialPreview(1, 'run-a')?.dataUrl).toBe('data:image/png;base64,AAA=')

    // Non-pixel phase update keeps existing preview pixels
    setImagePartialPreview({
      runId: 'run-a',
      frameIndex: 1,
      partialIndex: 0,
      phase: 'generating'
    })
    expect(getImagePartialPreview(1, 'run-a')?.dataUrl).toBe('data:image/png;base64,AAA=')

    // Frame-level clear releases only the completed frame
    setImagePartialPreview({
      runId: 'run-a',
      frameIndex: 2,
      partialIndex: 0,
      phase: 'partial_image',
      dataUrl: 'data:image/png;base64,BBB='
    })
    clearImagePartialPreviews('run-a', 1)
    expect(getImagePartialPreview(1, 'run-a')).toBeUndefined()
    expect(getImagePartialPreview(2, 'run-a')?.dataUrl).toBe('data:image/png;base64,BBB=')

    // Run-level clear releases remaining previews for that run
    clearImagePartialPreviews('run-a')
    expect(getImagePartialPreview(2, 'run-a')).toBeUndefined()
  })

  it('formats actual image model metadata cleanly with fallback for legacy items', () => {
    expect(formatGeneratedImageModelMeta(undefined)).toBeUndefined()
    expect(formatGeneratedImageModelMeta({ modelId: '   ' })).toBeUndefined()
    expect(formatGeneratedImageModelMeta({ modelId: 'gpt-image-2.6' })).toEqual({
      label: 'gpt-image-2.6',
      title: 'gpt-image-2.6'
    })
    expect(
      formatGeneratedImageModelMeta({
        modelId: 'gpt-image-2.6',
        displayName: '高清出图',
        imageHostModel: 'gpt-5'
      })
    ).toEqual({
      label: '高清出图',
      title: '高清出图 (gpt-image-2.6) · via gpt-5'
    })
  })
})
