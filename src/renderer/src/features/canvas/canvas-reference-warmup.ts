import type { CanvasImage, CanvasNode } from './canvas-board'

export const MAX_REFERENCE_THUMBNAIL_PREWARM = 16

/** Only warm real upload cards or references deliberately placed on the board. */
export function referenceThumbnailsToPrewarm(nodes: readonly CanvasNode[]): CanvasImage[] {
  return nodes.filter((node): node is CanvasImage => node.kind === 'image' && !!node.input && !!(node.sourceAttachment || node.pinnedReference))
    .sort((a, b) => (b.runSeq ?? -1) - (a.runSeq ?? -1) || b.result.publishedAt - a.result.publishedAt)
    .slice(0, MAX_REFERENCE_THUMBNAIL_PREWARM)
}
