import type { Client } from '@libsql/client'

// Frozen pre-mode tables, not derived from MEMORY_SCHEMA. New columns must be added
// by the real initializer, not silently supplied by a future version of this fixture.
export async function seedLegacyMemoryDb(db: Client): Promise<void> {
  await db.batch([
    `CREATE TABLE memory_preferences (
      tenant_id TEXT PRIMARY KEY, global_enabled INTEGER NOT NULL DEFAULT 0,
      session_default_enabled INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL DEFAULT (unixepoch()))`,
    `CREATE TABLE memory_session_preferences (
      tenant_id TEXT NOT NULL, session_id TEXT NOT NULL, session_enabled INTEGER,
      updated_at INTEGER NOT NULL DEFAULT (unixepoch()), PRIMARY KEY (tenant_id, session_id))`,
    `CREATE TABLE memory_session_settings (
      tenant_id TEXT NOT NULL, session_id TEXT NOT NULL, scope TEXT NOT NULL DEFAULT 'off',
      updated_at INTEGER NOT NULL DEFAULT (unixepoch()), PRIMARY KEY (tenant_id, session_id))`,
    `CREATE TABLE memory_nodes (
      id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL DEFAULT 'default', scope TEXT NOT NULL DEFAULT 'global',
      session_id TEXT NOT NULL, type TEXT NOT NULL, timestamp INTEGER NOT NULL,
      last_accessed INTEGER NOT NULL DEFAULT (unixepoch()), strength REAL NOT NULL DEFAULT 1,
      importance REAL NOT NULL DEFAULT 0.5, summary TEXT NOT NULL, detail TEXT, trigger_context TEXT,
      emotional_valence REAL DEFAULT 0, emotional_trigger TEXT, source_session_id TEXT,
      source_interaction_index INTEGER, source_tools_used TEXT, source_context_snapshot TEXT,
      decay_rate REAL NOT NULL DEFAULT 0.01, last_strength_update INTEGER NOT NULL DEFAULT (unixepoch()),
      embedding_json TEXT, embedding_space TEXT, embedding F32_BLOB(1536),
      created_at INTEGER NOT NULL DEFAULT (unixepoch()), updated_at INTEGER NOT NULL DEFAULT (unixepoch()))`,
    `INSERT INTO memory_preferences (tenant_id, global_enabled, session_default_enabled) VALUES
      ('off', 0, 0), ('global', 1, 0), ('session', 0, 1), ('both', 1, 1)`,
    `INSERT INTO memory_session_preferences (tenant_id, session_id, session_enabled)
      SELECT tenant_id, 'on', 1 FROM memory_preferences
      UNION ALL SELECT tenant_id, 'off', 0 FROM memory_preferences
      UNION ALL SELECT tenant_id, 'inherit', NULL FROM memory_preferences`,
    `INSERT INTO memory_session_settings (tenant_id, session_id, scope) VALUES
      ('missing', 'old-global', 'global'), ('missing', 'old-session', 'session'),
      ('both', 'old-off', 'off'), ('session', 'old-global', 'global'),
      ('off', 'inherit', 'session'), ('off', 'on', 'off'), ('session', 'off', 'session')`,
    // An existing database without a tenant preference row is not a fresh install.
    `INSERT INTO memory_nodes (id, tenant_id, scope, session_id, type, timestamp, summary, embedding_json) VALUES
      ('old', 'missing', 'global', '', 'fact', 100, 'Existing record', '[1,0]'),
      ('shared', 'both', 'global', '', 'fact', 101, 'Shared record', NULL),
      ('private', 'both', 'session', 'on', 'preference', 102, 'Session record', NULL),
      ('foreign', 'global', 'global', '', 'fact', 103, 'Other tenant', NULL)`,
  ], 'write')
}
