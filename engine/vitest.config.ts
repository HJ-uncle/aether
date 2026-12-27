import { defineConfig } from 'vitest/config'

const BASE_EXCLUDE = [
  '**/node_modules/**',
  '**/dist/**',
  '**/e2e/**',
  '**/.e2e-tmp/**',
  '.tmp/**',
  'test-projects/**',
  'scripts/longrun/**/*.test.mjs',
  'multi-agent-console/**',
]

// Heavy OS-sandbox, benchmark, snapshot, and timing-sensitive tests run in
// the manual/scheduled workflow so PR CI stays fast and predictable.
// Default (unset AETHER_TEST_TIER) still runs the full suite locally.
const HEAVY_TEST_FILES = [
  'src/core/command-jobs/__tests__/windows-sandbox-runner.test.ts',
  'src/tools/cmd/__tests__/execute-command-sandbox.test.ts',
  'src/tools/cmd/__tests__/command-environment.test.ts',
  'src/tools/cmd/__tests__/command-jobs.test.ts',
  'src/storage/conversation/__tests__/archive-fts-search.test.ts',
  'tests/session-replays/replay.corpus.test.ts',
  'src/api/http/routes/__tests__/live-child-recovery.test.ts',
  'src/plugins/__tests__/agent-capability.test.ts',
  'src/storage/sqlite/shared-process-host.test.ts',
  'src/scheduler/__tests__/cron-lifecycle.test.ts',
  'src/security/__tests__/tool-policy-sandbox.test.ts',
  'src/api/http/routes/__tests__/chat-production-admission.test.ts',
  'src/api/http/routes/__tests__/command-jobs.test.ts',
  'src/security/__tests__/code-boundaries.test.ts',
  'src/core/sandbox/__tests__/sandbox-phase1.test.ts',
  'src/api/http/routes/__tests__/chat-ordered-publication.test.ts',
  'src/storage/sqlite/local-process-client.test.ts',
]

const testTier = process.env.AETHER_TEST_TIER?.trim().toLowerCase()

export default defineConfig({
  test: {
    globals: true,
    setupFiles: ['./vitest.setup.ts'],
    environment: 'node',
    // Scratch probes and the legacy multi-agent-console package have their
    // own dependency/test runners.  Discovering them from the engine root
    // makes `npm test` execute Playwright helpers and UI tests with the wrong
    // dependency graph, producing false failures and hiding the engine
    // regression result.
    ...(testTier === 'heavy' ? { include: HEAVY_TEST_FILES } : {}),
    exclude: testTier === 'pr' ? [...BASE_EXCLUDE, ...HEAVY_TEST_FILES] : BASE_EXCLUDE,
    coverage: {
      provider: 'v8',
      reporter: ['text', 'lcov'],
      exclude: ['node_modules/', 'dist/', '**/*.test.ts'],
    },
  },
})
