import { app, protocol } from 'electron'
import { WORKSPACE_PREVIEW_SCHEME } from '../shared/browser'
import { PLUGIN_UI_SCHEME } from '../shared/plugin-ui'
import { INLINE_PREVIEW_SCHEME } from '../shared/inline-preview'

// Electron permits this registration once, before ready. Keep browser-file, workspace-preview, plugin, inline-preview, and streaming media origins together.
if (!app.isReady()) protocol.registerSchemesAsPrivileged([
  { scheme: 'aether-local', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true } },
  { scheme: WORKSPACE_PREVIEW_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true } },
  { scheme: 'aether-media', privileges: { standard: true, secure: true, stream: true, supportFetchAPI: true, corsEnabled: true } },
  { scheme: 'aether-file', privileges: { standard: true, secure: true, stream: true, supportFetchAPI: true, corsEnabled: true } },
  { scheme: PLUGIN_UI_SCHEME, privileges: { standard: true, secure: true } },
  { scheme: INLINE_PREVIEW_SCHEME, privileges: { standard: true, secure: true } },
])
