export const UPDATE_IPC = {
  snapshot: 'updates:snapshot',
  check: 'updates:check',
  download: 'updates:download',
  cancelDownload: 'updates:cancel-download',
  install: 'updates:install',
  configure: 'updates:configure',
  openDownload: 'updates:open-download',
  changed: 'updates:changed'
} as const

export interface UpdatePreferences {
  autoCheck: boolean
  autoDownload: boolean
  installOnExit: boolean
  channel: 'stable' | 'beta'
}
export interface UpdateSnapshot {
  revision: number
  currentVersion: string
  targetVersion: string | null
  phase:
    | 'disabled'
    | 'idle'
    | 'checking'
    | 'available'
    | 'downloading'
    | 'verifying'
    | 'ready'
    | 'deferred'
    | 'preparing'
    | 'failed'
  receivedBytes: number
  totalBytes: number | null
  error: string | null
  preferences: UpdatePreferences
  mode?: 'signed' | 'github-releases'
  releaseUrl?: string | null
  checkedAt?: number | null
}
export interface InstallRequest {
  mode: 'on-exit' | 'restart'
  expectedVersion: string
}
export interface UpdatesApi {
  getSnapshot(): Promise<UpdateSnapshot>
  check(): Promise<UpdateSnapshot>
  download(): Promise<UpdateSnapshot>
  cancelDownload(): Promise<UpdateSnapshot>
  configure(patch: Partial<UpdatePreferences>): Promise<UpdateSnapshot>
  install(input: InstallRequest): Promise<UpdateSnapshot>
  openDownload(): Promise<void>
  onChanged(listener: (snapshot: UpdateSnapshot) => void): () => void
}

export function hasAvailableAppUpdate(
  snapshot: Pick<UpdateSnapshot, 'phase' | 'targetVersion'> | undefined
): boolean {
  return Boolean(
    snapshot &&
      snapshot.targetVersion &&
      (snapshot.phase === 'available' || snapshot.phase === 'ready' || snapshot.phase === 'deferred')
  )
}
