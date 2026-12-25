// Same UTF-8 byte budget per version at capture and persistence.
export const MAX_CHANGE_CONTENT_BYTES = 20 * 1024 * 1024
// Inline small text diffs in SQLite; externalize larger UTF-8 snapshots to
// change-snapshots/ so the coordination database stays compact and fast to scan.
export const INLINE_CHANGE_CONTENT_BYTES = 8 * 1024
