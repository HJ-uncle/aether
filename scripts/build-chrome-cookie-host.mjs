import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const args = process.argv.slice(2)
const force = args.includes('--force')
const explicitTarget = args.find((arg) => !arg.startsWith('-'))
const output = explicitTarget ? resolve(explicitTarget) : join(root, 'resources/chrome-cookie-host.exe')
const source = join(root, 'native/chrome-cookie-host/Program.cs')

if (process.platform !== 'win32') {
  if (explicitTarget) {
    throw new Error('Windows .exe output required')
  }
  console.log('[chrome-cookie-host] Non-Windows host; skipping chrome-cookie-host.exe build.')
  process.exit(0)
}
if (!output.endsWith('.exe')) {
  throw new Error('Windows .exe output required')
}

// Avoid touching a running chrome-cookie-host.exe when source has not changed.
if (!force && existsSync(output)) {
  const outStat = statSync(output)
  const srcStat = statSync(source)
  if (outStat.size > 0 && outStat.mtimeMs >= srcStat.mtimeMs) {
    console.log(`[chrome-cookie-host] Up to date: ${output}`)
    process.exit(0)
  }
}

mkdirSync(dirname(output), { recursive: true })
const tmpOut = `${output}.tmp.${process.pid}.exe`

try {
  execFileSync(
    join(process.env.SystemRoot, 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'),
    [
      '/nologo',
      '/optimize+',
      '/target:exe',
      '/platform:anycpu',
      '/warnaserror+',
      '/reference:System.Core.dll',
      '/reference:System.Web.Extensions.dll',
      `/out:${tmpOut}`,
      source
    ],
    { stdio: 'inherit' }
  )

  try {
    renameSync(tmpOut, output)
  } catch (err) {
    const code = err && typeof err === 'object' ? err.code : undefined
    if (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES') throw err
    // NTFS allows moving an active .exe aside on the same volume so builds succeed even while Chrome holds the host open.
    const graveyardDir = join(root, '.e2e-tmp', 'chrome-cookie-host-old')
    mkdirSync(graveyardDir, { recursive: true })
    const movedOld = join(graveyardDir, `chrome-cookie-host.${process.pid}.${Date.now()}.exe`)
    renameSync(output, movedOld)
    renameSync(tmpOut, output)
    try {
      rmSync(movedOld, { force: true })
    } catch {
      /* Will be cleaned once Chrome disconnects the old instance. */
    }
  }
} finally {
  try {
    rmSync(tmpOut, { force: true })
  } catch {
    /* ignore */
  }
}
