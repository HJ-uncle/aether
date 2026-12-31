/* eslint-disable @typescript-eslint/explicit-function-return-type */

import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync } from 'node:fs'
import { packageUpdates } from './package-updates.mjs'
import { join, resolve } from 'node:path'
import { Arch } from 'electron-builder'
import release from './sign-windows-release.cjs'
import { afterPack as verifyWindowsRuntime } from './verify-windows-toolchains.mjs'
import { verifyMacPackagedEngine } from './macos-engine-runtime.mjs'

const CHROME_EXTENSION_FILES = [
  'manifest.json',
  'background.js',
  'popup.html',
  'popup.js',
  'icons/icon-16.png',
  'icons/icon-32.png',
  'icons/icon-48.png',
  'icons/icon-128.png'
]

export function verifyChromeCookieSyncAssets(appOutDir) {
  const resources = join(appOutDir, 'resources')
  const hostExe = join(resources, 'chrome-cookie-host.exe')
  const hostStat = lstatSync(hostExe, { throwIfNoEntry: false })
  if (!hostStat || hostStat.isSymbolicLink() || !hostStat.isFile() || hostStat.size <= 0) {
    throw new Error(`[chrome-cookie-sync] Missing packaged native host: ${hostExe}`)
  }
  const extensionDir = join(resources, 'extensions', 'chrome-cookie-sync')
  for (const file of CHROME_EXTENSION_FILES) {
    const filePath = join(extensionDir, file)
    const stat = lstatSync(filePath, { throwIfNoEntry: false })
    if (!stat || stat.isSymbolicLink() || !stat.isFile() || stat.size <= 0) {
      throw new Error(`[chrome-cookie-sync] Missing packaged extension file: ${filePath}`)
    }
  }
}

function signPackagedChromeCookieHost(appOutDir) {
  const output = release.releaseDirectory(process.env.AETHER_WIN_RELEASE_OUTPUT)
  if (resolve(appOutDir) !== join(output, 'win-unpacked')) {
    throw new Error('chrome-cookie-host.exe 必须在独立发行目录中签名')
  }
  const { tool, thumbprint, timestamp } = release.signingOptions()
  const hostExe = join(appOutDir, 'resources', 'chrome-cookie-host.exe')
  execFileSync(
    tool,
    [
      'sign',
      '/s',
      'My',
      '/sha1',
      thumbprint,
      '/fd',
      'SHA256',
      '/tr',
      timestamp,
      '/td',
      'SHA256',
      hostExe
    ],
    { stdio: 'inherit' }
  )
  release.runVerification('File', ['-Artifact', hostExe])
}

export function afterPack(context) {
  verifyWindowsRuntime(context)
  if (context.electronPlatformName === 'win32') {
    verifyChromeCookieSyncAssets(context.appOutDir)
    if (process.env.AETHER_WIN_RELEASE_OUTPUT) {
      signPackagedChromeCookieHost(context.appOutDir)
      packageUpdates(context.appOutDir)
    }
  }
  if (context.electronPlatformName === 'darwin') {
    const architecture =
      context.arch === Arch.x64 ? 'x64' : context.arch === Arch.arm64 ? 'arm64' : null
    if (!architecture) {
      throw new Error(`[macos-engine] Unsupported macOS packaging architecture: ${context.arch}`)
    }
    const resourcesPath = join(context.appOutDir, 'Contents', 'Resources')
    if (
      existsSync(join(resourcesPath, 'engine', `darwin-${architecture}`, 'stage-manifest.json'))
    ) {
      verifyMacPackagedEngine(resourcesPath, `darwin-${architecture}`)
    }
  }
}
