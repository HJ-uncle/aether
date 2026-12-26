import path from 'node:path'
import { randomUUID } from 'node:crypto'

// Run before test-module imports. A legacy test that forgot to configure a DB
// must never fall back to the operator's ./data/agent.db. Deliberate per-test
// fixtures may override these paths afterwards; this file must not import or
// initialize DB singletons before they do so.
const fixture = path.resolve('.e2e-tmp', 'vitest-runtime', randomUUID())
// Clear inherited host runtime env vars so tests never connect to live
// operator stores or modes when spawned inside an Aether desktop session.
if (process.env.NODE_ENV === 'production') process.env.NODE_ENV = 'test'
for (const key of [
  'AETHER_ASSOCIATED_DB',
  'AETHER_CONFIG_STORE',
  'AETHER_CRON_ENABLED',
  'AETHER_ENGINE_PORT',
  'AETHER_MODEL_STORE',
  'AETHER_OFFICE_PYTHON',
  'AETHER_OFFICE_RUNTIME_ROOT',
  'AETHER_PROJECT_CONFIG_MODE',
  'AETHER_RG_PATH',
  'AETHER_RPC_PIPE',
  'AETHER_RPC_TOKEN',
  'AETHER_SQLITE_MODE',
  'AETHER_SQLITE_SCHEMA',
  'AUTH_ENABLED',
  'ENABLE_LONG_TERM_MEMORY',
  'HISTORY_BACKEND',
  'HISTORY_MAINTENANCE_ENABLED',
]) {
  delete process.env[key]
}
process.env.DATA_DIR = path.join(fixture, 'agent.db')
process.env.WORKSPACE_ROOT = path.join(fixture, 'workspace')
process.env.MEMORY_DB_PATH = path.join(fixture, 'memory', 'memory.db')