#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import helpers from './windows-helpers.cjs'

// A diagnostic build must not overwrite the pinned source-mode fixtures.
const root = fileURLToPath(new URL('../', import.meta.url))
const runner = helpers.nativeEngineHelpers.find(helper => helper.id === 'aether-sandbox-runner')
const output = join(root, '.e2e-tmp', 'sandbox-runner')
const built = helpers.compileEngineHelper(root, output, runner, helpers.productVersion(), process.env.AETHER_CSC_PATH)
for (const version of ['1', '2']) {
  execFileSync(built.exePath, ['--protocol-version', version, '--self-test'], { stdio: 'inherit', windowsHide: true })
}
console.log(`Built ${built.exePath}\nSHA-256: ${built.sha256}`)
