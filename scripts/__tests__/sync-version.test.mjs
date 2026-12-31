import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { syncWorkspaceVersions } from '../sync-version.mjs'

test('syncWorkspaceVersions aligns engine and lockfiles to root package.json version without touching nested deps', () => {
  const root = mkdtempSync(join(tmpdir(), 'aether-sync-version-'))
  try {
    mkdirSync(join(root, 'engine'), { recursive: true })
    writeFileSync(
      join(root, 'package.json'),
      '{\r\n  "name": "aether",\r\n  "version": "1.3.0"\r\n}\r\n',
      'utf8'
    )
    writeFileSync(
      join(root, 'package-lock.json'),
      '{\r\n  "name": "aether",\r\n  "version": "1.2.13",\r\n  "lockfileVersion": 3,\r\n  "packages": {\r\n    "": {\r\n      "name": "aether",\r\n      "version": "1.2.13"\r\n    },\r\n    "node_modules/ws": {\r\n      "version": "8.22.0"\r\n    }\r\n  }\r\n}\r\n',
      'utf8'
    )
    writeFileSync(
      join(root, 'engine', 'package.json'),
      '{\n  "name": "aether-engine",\n  "version": "2.2.16"\n}\n',
      'utf8'
    )
    writeFileSync(
      join(root, 'engine', 'package-lock.json'),
      '{\n  "name": "aether-engine",\n  "version": "2.2.13",\n  "lockfileVersion": 3,\n  "packages": {\n    "": {\n      "name": "aether-engine",\n      "version": "2.2.13"\n    },\n    "node_modules/zod": {\n      "version": "3.24.0"\n    }\n  }\n}\n',
      'utf8'
    )

    const first = syncWorkspaceVersions({ appRoot: root })
    assert.equal(first.version, '1.3.0')
    assert.equal(first.changed.length, 3)

    const appLock = readFileSync(join(root, 'package-lock.json'), 'utf8')
    assert.ok(appLock.includes('\r\n'), 'preserves CRLF')
    assert.equal(JSON.parse(appLock).version, '1.3.0')
    assert.equal(JSON.parse(appLock).packages[''].version, '1.3.0')
    assert.equal(JSON.parse(appLock).packages['node_modules/ws'].version, '8.22.0')

    const enginePkg = JSON.parse(readFileSync(join(root, 'engine', 'package.json'), 'utf8'))
    assert.equal(enginePkg.version, '1.3.0')
    const engineLock = JSON.parse(readFileSync(join(root, 'engine', 'package-lock.json'), 'utf8'))
    assert.equal(engineLock.version, '1.3.0')
    assert.equal(engineLock.packages[''].version, '1.3.0')
    assert.equal(engineLock.packages['node_modules/zod'].version, '3.24.0')

    // Second run is a clean no-op
    const second = syncWorkspaceVersions({ appRoot: root })
    assert.equal(second.changed.length, 0)

    // Explicit targetVersion updates all 4 files
    const bumped = syncWorkspaceVersions({ appRoot: root, targetVersion: '1.3.1' })
    assert.equal(bumped.version, '1.3.1')
    assert.equal(bumped.changed.length, 4)
    assert.equal(JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version, '1.3.1')
    assert.equal(JSON.parse(readFileSync(join(root, 'engine', 'package.json'), 'utf8')).version, '1.3.1')

    assert.throws(() => syncWorkspaceVersions({ appRoot: root, targetVersion: 'v1.3.2' }), /无效的版本号/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
