import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import helpers from '../engine/scripts/windows-helpers.cjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const explicitTarget = process.argv.slice(2).find(arg => !arg.startsWith('-'))
const output = explicitTarget ? resolve(explicitTarget) : join(root, 'resources/chrome-cookie-host.exe')
const source = join(root, 'native/chrome-cookie-host/Program.cs')

if (process.platform !== 'win32') {
  if (explicitTarget) throw new Error('Windows .exe output required')
  console.log('[chrome-cookie-host] Non-Windows host; skipping chrome-cookie-host.exe build.')
  process.exit(0)
}
if (!output.endsWith('.exe')) throw new Error('Windows .exe output required')

const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
mkdirSync(dirname(output), { recursive: true })
const work = mkdtempSync(join(dirname(output), '.chrome-host-'))
const tmpOut = join(work, 'chrome-cookie-host.exe')
try {
  helpers.compileHelper(source, tmpOut, version, 'anycpu')
  try {
    renameSync(tmpOut, output)
  } catch (err) {
    if (!['EPERM', 'EBUSY', 'EACCES'].includes(err.code)) throw err
    // Chrome may still hold the previous executable open. Restore it if publishing fails.
    const graveyardDir = join(root, '.e2e-tmp', 'chrome-cookie-host-old')
    mkdirSync(graveyardDir, { recursive: true })
    const movedOld = join(graveyardDir, `chrome-cookie-host.${process.pid}.${Date.now()}.exe`)
    renameSync(output, movedOld)
    try {
      renameSync(tmpOut, output)
    } catch (error) {
      renameSync(movedOld, output)
      throw error
    }
    try { rmSync(movedOld) } catch { /* Chrome still has a handle. */ }
  }
} finally {
  rmSync(work, { recursive: true, force: true })
}
