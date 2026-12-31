const { execFileSync } = require('node:child_process')
const { createHash } = require('node:crypto')
const { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } = require('node:fs')
const { basename, dirname, join, resolve } = require('node:path')

const engineRoot = resolve(__dirname, '..')
const nativeEngineHelpers = [
  ['command-supervisor', 'core/command-jobs/assets', 'COMMAND_SUPERVISOR', 'anycpu'],
  ['aether-sandbox-runner', 'core/command-jobs/assets', 'SANDBOX_RUNNER', 'x64'],
  ['aether-desktop-cua', 'tools/desktop/assets', 'DESKTOP_CUA', 'x64']
].map(([id, relDir, key, platform]) => ({
  id, relDir, platform, exeName: `${id}.exe`, sourceName: `${id}.cs`, shaName: `${id}.sha256`,
  relExe: `${relDir}/${id}.exe`, defineSymbol: `__AETHER_PACKAGED_${key}_SHA256__`, key
}))

function productVersion() {
  // The desktop and engine have separate release numbers. Standalone engine builds
  // can also run outside the monorepo, without a parent desktop package.
  const desktop = join(engineRoot, '..', 'package.json')
  const pkg = existsSync(desktop) ? JSON.parse(readFileSync(desktop, 'utf8')) : null
  return process.env.AETHER_DESKTOP_BUILD_VERSION ?? (pkg?.name === 'aether' ? pkg : require('../package.json')).version
}

function assemblyInfo(version) {
  const match = typeof version === 'string' && /^(\d+)\.(\d+)\.(\d+)(?:-[\w.-]+)?(?:\+[\w.-]+)?$/.exec(version)
  if (!match || match.slice(1).some(part => Number(part) > 65534 || String(Number(part)) !== part)) {
    throw new Error(`Invalid Windows product version: ${version}`)
  }
  const numeric = `${match.slice(1).join('.')}.0`
  return `using System.Reflection;
[assembly: AssemblyCompany("Aether")]
[assembly: AssemblyProduct("Aether")]
[assembly: AssemblyVersion("${numeric}")]
[assembly: AssemblyFileVersion("${numeric}")]
[assembly: AssemblyInformationalVersion("${version}")]
`
}

function digest(file) {
  const stat = lstatSync(file)
  if (!stat.isFile() || !stat.size) throw new Error(`Expected non-empty regular file: ${file}`)
  return createHash('sha256').update(readFileSync(file)).digest('hex')
}

function compileHelper(source, output, version, platform, compiler) {
  const metadata = assemblyInfo(version)
  if (process.platform !== 'win32') throw new Error('Windows helper compilation requires Windows')
  const framework = join(process.env.SystemRoot, 'Microsoft.NET', 'Framework64', 'v4.0.30319')
  const refs = ['System.Core.dll']
  if (basename(source) === 'aether-desktop-cua.cs') {
    refs.push('System.Drawing.dll', 'System.Windows.Forms.dll', 'System.Web.Extensions.dll',
      ...['WindowsBase.dll', 'UIAutomationClient.dll', 'UIAutomationTypes.dll'].map(name => join(framework, 'WPF', name)))
  } else if (basename(source) === 'Program.cs') {
    refs.push('System.Web.Extensions.dll')
  }
  const sourceSha256 = digest(source)
  mkdirSync(dirname(output), { recursive: true })
  const work = mkdtempSync(join(dirname(output), '.compile-'))
  try {
    const info = join(work, 'AssemblyInfo.cs')
    const exe = join(work, basename(output))
    writeFileSync(info, metadata, { flag: 'wx' })
    execFileSync(compiler || join(framework, 'csc.exe'), [
      '/nologo', '/target:exe', `/platform:${platform}`, '/optimize+', '/codepage:65001', '/warnaserror+',
      ...refs.map(ref => `/reference:${ref}`), `/out:${exe}`, info, source
    ], { cwd: work, stdio: 'inherit', windowsHide: true })
    if (digest(source) !== sourceSha256) throw new Error(`Source changed during compilation: ${source}`)
    const sha256 = digest(exe)
    renameSync(exe, output)
    return { sha256, sourceSha256 }
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

function compileEngineHelper(root, outDir, helper, version, compiler) {
  const sourcePath = join(root, 'src', helper.relDir, helper.sourceName)
  const exePath = join(outDir, helper.relExe)
  const shaPath = join(outDir, helper.relDir, helper.shaName)
  const hashes = compileHelper(sourcePath, exePath, version, helper.platform, compiler)
  writeFileSync(shaPath, `${hashes.sha256}  ${helper.exeName}\n`)
  return { ...helper, ...hashes, sourcePath, exePath, shaPath }
}

// tsc doesn't substitute esbuild's define symbols. Embed the new pins in the
// emitted module, never rely on the writable .sha256 alone at runtime.
function buildTscHelpers(root, dist, version = productVersion()) {
  const pins = []
  for (const helper of nativeEngineHelpers) {
    const dir = join(dist, helper.relDir)
    mkdirSync(dir, { recursive: true })
    const src = join(root, 'src', helper.relDir)
    if (process.platform === 'win32') {
      const built = compileEngineHelper(root, dist, helper, version)
      pins.push(`export const DEFAULT_PACKAGED_${helper.key}_SHA256 = '${built.sha256}'`)
    } else {
      for (const name of [helper.exeName, helper.shaName]) copyFileSync(join(src, name), join(dir, name))
    }
    copyFileSync(join(src, helper.sourceName), join(dir, helper.sourceName))
    const expected = readFileSync(join(dir, helper.shaName), 'utf8').trim().split(/\s+/, 1)[0]
    if (digest(join(dir, helper.exeName)) !== expected) throw new Error(`Native asset digest mismatch: ${helper.relExe}`)
  }
  if (pins.length) writeFileSync(join(dist, 'runtime/windows-helper-digests.js'), pins.join('\n') + '\n')
}

module.exports = { nativeEngineHelpers, productVersion, assemblyInfo, digest, compileHelper, compileEngineHelper, buildTscHelpers }
