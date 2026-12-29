import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import yaml from 'js-yaml'

const root = realpathSync(fileURLToPath(new URL('../../', import.meta.url)))
const workflowPath = join(root, '.github', 'workflows', 'release.yml')
const workflow = yaml.load(readFileSync(workflowPath, 'utf8'))

function findBash() {
  if (process.platform !== 'win32') return 'bash'
  const candidates = [
    'C:\\Program Files\\Git\\bin\\bash.exe',
    'C:\\Program Files (x86)\\Git\\bin\\bash.exe'
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  return null
}

const bashPath = findBash()

function makeFixture(t) {
  const scratch = join(root, '.e2e-tmp', 'release-workflow')
  mkdirSync(scratch, { recursive: true })
  const dir = mkdtempSync(join(scratch, 'case-'))
  t.after(() => {
    rmSync(dir, { recursive: true, force: true })
  })
  const writeAsset = (rel, content) => {
    const target = join(dir, 'release-assets', rel)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, content)
    return target
  }
  return { dir, writeAsset }
}

function getPublishStep(name) {
  const step = workflow.jobs.publish.steps.find(item => item.name === name)
  assert.ok(step, `missing publish step: ${name}`)
  return step
}

test('release.yml configures least-privilege permissions, SHA256SUMS.txt, and actions/attest@v4', () => {
  assert.deepEqual(workflow.permissions, { contents: 'read' })
  assert.equal(workflow.jobs['build-windows'].permissions, undefined)
  assert.equal(workflow.jobs['build-macos'].permissions, undefined)

  const publish = workflow.jobs.publish
  assert.equal(publish.if, "startsWith(github.ref, 'refs/tags/v')")
  assert.deepEqual(publish.permissions, {
    contents: 'write',
    'id-token': 'write',
    attestations: 'write'
  })

  const names = publish.steps.map(step => step.name)
  const downloadIdx = names.indexOf('Download release artifacts')
  const checksumIdx = names.indexOf('Verify downloaded artifacts and generate SHA256SUMS.txt')
  const conflictIdx = names.indexOf('Check for conflicting published release')
  const attestIdx = names.indexOf('Attest build provenance')
  const releaseIdx = names.indexOf('Publish to GitHub Release')
  const verifyIdx = names.indexOf('Verify published release assets')

  assert.ok(downloadIdx >= 0)
  assert.ok(downloadIdx < checksumIdx)
  assert.ok(checksumIdx < conflictIdx)
  assert.ok(conflictIdx < attestIdx)
  assert.ok(attestIdx < releaseIdx)
  assert.ok(releaseIdx < verifyIdx)

  const downloadStep = publish.steps[downloadIdx]
  assert.equal(downloadStep.with['digest-mismatch'], 'error')

  const attestStep = publish.steps[attestIdx]
  assert.equal(attestStep.id, 'attest')
  assert.equal(attestStep.uses, 'actions/attest@v4')
  assert.equal(attestStep.with['subject-path'], 'release-assets/*')

  const releaseStep = publish.steps[releaseIdx]
  assert.equal(releaseStep.uses, 'softprops/action-gh-release@v3')
  assert.equal(releaseStep.with.files, 'release-assets/*')
  assert.equal(releaseStep.with.fail_on_unmatched_files, true)
  assert.equal(releaseStep.with.generate_release_notes, true)
  assert.match(releaseStep.with.body, /SHA256SUMS\.txt/)
  assert.match(releaseStep.with.body, /gh attestation verify/)

  const verifyStep = publish.steps[verifyIdx]
  assert.equal(verifyStep.env.ATTESTATION_ID, '${{ steps.attest.outputs.attestation-id }}')
  assert.match(verifyStep.run, /SHA256SUMS\.txt/)
})

test('checksum step generates sorted SHA256SUMS.txt and self-verifies all release assets', { skip: !bashPath }, t => {
  const { dir, writeAsset } = makeFixture(t)
  const exeBytes = Buffer.from('MZ-fake-windows-installer-bytes')
  const blockmapBytes = Buffer.from('fake-blockmap-bytes')
  const dmgBytes = Buffer.from('fake-macos-dmg-bytes')

  writeAsset('aether-1.2.13.dmg', dmgBytes)
  writeAsset('aether-1.2.13-setup.exe', exeBytes)
  writeAsset('aether-1.2.13-setup.exe.blockmap', blockmapBytes)

  const step = getPublishStep('Verify downloaded artifacts and generate SHA256SUMS.txt')
  const result = spawnSync(bashPath, ['--noprofile', '--norc', '-c', step.run], {
    cwd: dir,
    encoding: 'utf8'
  })
  assert.equal(result.status, 0, result.stderr || result.stdout)

  const checksumsPath = join(dir, 'release-assets', 'SHA256SUMS.txt')
  const lines = readFileSync(checksumsPath, 'utf8').trim().split(/\r?\n/)
  assert.equal(lines.length, 3)

  const sha = bytes => createHash('sha256').update(bytes).digest('hex')
  const parsed = lines.map(line => {
    const match = /^([0-9a-f]{64}) [ *](.+)$/.exec(line)
    assert.ok(match, `invalid checksum line: ${line}`)
    return { digest: match[1], name: match[2] }
  })

  assert.deepEqual(parsed, [
    { digest: sha(exeBytes), name: 'aether-1.2.13-setup.exe' },
    { digest: sha(blockmapBytes), name: 'aether-1.2.13-setup.exe.blockmap' },
    { digest: sha(dmgBytes), name: 'aether-1.2.13.dmg' }
  ])

  // Tampering with an asset after generation must fail sha256sum -c --strict.
  writeAsset('aether-1.2.13-setup.exe', Buffer.from('tampered-installer'))
  const tamperCheck = spawnSync(
    bashPath,
    ['--noprofile', '--norc', '-c', 'cd release-assets && LC_ALL=C sha256sum -c --strict SHA256SUMS.txt'],
    { cwd: dir, encoding: 'utf8' }
  )
  assert.notEqual(tamperCheck.status, 0)
})

test('checksum step rejects missing .exe, missing .dmg, empty files, pre-existing SHA256SUMS.txt, and subdirectories', { skip: !bashPath }, t => {
  const step = getPublishStep('Verify downloaded artifacts and generate SHA256SUMS.txt')
  const runCase = setup => {
    const { dir, writeAsset } = makeFixture(t)
    setup(dir, writeAsset)
    return spawnSync(bashPath, ['--noprofile', '--norc', '-c', step.run], {
      cwd: dir,
      encoding: 'utf8'
    })
  }

  const missingExe = runCase((_dir, writeAsset) => {
    writeAsset('aether-1.2.13.dmg', 'dmg-bytes')
  })
  assert.notEqual(missingExe.status, 0)
  assert.match(missingExe.stderr, /Missing required Windows/)

  const missingDmg = runCase((_dir, writeAsset) => {
    writeAsset('aether-1.2.13-setup.exe', 'exe-bytes')
  })
  assert.notEqual(missingDmg.status, 0)
  assert.match(missingDmg.stderr, /Missing required Windows/)

  const emptyFile = runCase((_dir, writeAsset) => {
    writeAsset('aether-1.2.13-setup.exe', '')
    writeAsset('aether-1.2.13.dmg', 'dmg-bytes')
  })
  assert.notEqual(emptyFile.status, 0)
  assert.match(emptyFile.stderr, /Empty release artifact/)

  const preexistingChecksums = runCase((_dir, writeAsset) => {
    writeAsset('aether-1.2.13-setup.exe', 'exe-bytes')
    writeAsset('aether-1.2.13.dmg', 'dmg-bytes')
    writeAsset('SHA256SUMS.txt', 'stale\n')
  })
  assert.notEqual(preexistingChecksums.status, 0)
  assert.match(preexistingChecksums.stderr, /Unexpected pre-existing/)

  const unexpectedSubdir = runCase((dir, writeAsset) => {
    writeAsset('aether-1.2.13-setup.exe', 'exe-bytes')
    writeAsset('aether-1.2.13.dmg', 'dmg-bytes')
    mkdirSync(join(dir, 'release-assets', 'nested'), { recursive: true })
  })
  assert.notEqual(unexpectedSubdir.status, 0)
  assert.match(unexpectedSubdir.stderr, /Unexpected non-regular entry/)
})

test('verify published release step validates attestation-id, SHA256SUMS.txt, and asset digests', { skip: !bashPath }, t => {
  const step = getPublishStep('Verify published release assets')
  const { dir, writeAsset } = makeFixture(t)
  const exeDigest = 'a'.repeat(64)
  const dmgDigest = 'b'.repeat(64)
  writeAsset('SHA256SUMS.txt', `${exeDigest}  aether-1.2.13-setup.exe\n${dmgDigest}  aether-1.2.13.dmg\n`)

  const binDir = join(dir, 'mock-bin')
  mkdirSync(binDir, { recursive: true })
  writeFileSync(join(binDir, 'gh'), '#!/usr/bin/env bash\ncat "$MOCK_RELEASE_JSON"\n')
  writeFileSync(join(binDir, 'jq'), [
    '#!/usr/bin/env node',
    "const fs = require('node:fs')",
    'const args = process.argv.slice(2)',
    'let exitStatus = false',
    'const vars = {}',
    'let filter = ""',
    'for (let i = 0; i < args.length; i++) {',
    '  if (args[i] === "-e") { exitStatus = true; continue }',
    '  if (args[i] === "--arg") { vars[args[i + 1]] = args[i + 2]; i += 2; continue }',
    '  filter = args[i]',
    '}',
    'const data = JSON.parse(fs.readFileSync(0, "utf8"))',
    'if (!exitStatus) { console.log(JSON.stringify({ url: data.url, isDraft: data.isDraft, attestationId: process.env.ATTESTATION_ID })); process.exit(0) }',
    'let ok = false',
    'if (filter.includes("SHA256SUMS.txt")) {',
    '  ok = data.isDraft === false',
    '    && data.assets.some(a => a.name.endsWith(".exe") && a.size > 0)',
    '    && data.assets.some(a => a.name.endsWith(".dmg") && a.size > 0)',
    '    && data.assets.filter(a => a.name === "SHA256SUMS.txt" && a.size > 0).length === 1',
    '} else if (vars.name && vars.digest) {',
    '  ok = data.assets.filter(a => a.name === vars.name && a.size > 0 && (a.digest == null || a.digest === "" || a.digest === vars.digest)).length === 1',
    '}',
    'process.exit(ok ? 0 : 1)'
  ].join('\n'))

  const runVerify = (releasePayload, attestationId = 'att-12345') => {
    const jsonPath = join(dir, 'release.json')
    writeFileSync(jsonPath, JSON.stringify(releasePayload))
    const unixBin = binDir.replace(/\\/g, '/').replace(/^([A-Za-z]):/, (_, drive) => `/${drive.toLowerCase()}`)
    return spawnSync(bashPath, ['--noprofile', '--norc', '-c', `export PATH="${unixBin}:$PATH"\n${step.run}`], {
      cwd: dir,
      encoding: 'utf8',
      env: {
        ...process.env,
        GH_TOKEN: 'test-token',
        GITHUB_REPOSITORY: 'HJ-uncle/aether',
        TAG_NAME: 'v1.2.13',
        ATTESTATION_ID: attestationId,
        MOCK_RELEASE_JSON: jsonPath
      }
    })
  }

  const valid = runVerify({
    url: 'https://github.com/HJ-uncle/aether/releases/tag/v1.2.13',
    isDraft: false,
    assets: [
      { name: 'aether-1.2.13-setup.exe', size: 100, digest: `sha256:${exeDigest}` },
      { name: 'aether-1.2.13.dmg', size: 200, digest: `sha256:${dmgDigest}` },
      { name: 'SHA256SUMS.txt', size: 180, digest: null }
    ]
  })
  assert.equal(valid.status, 0, valid.stderr || valid.stdout)

  const missingAttestation = runVerify({
    url: 'https://github.com/HJ-uncle/aether/releases/tag/v1.2.13',
    isDraft: false,
    assets: [
      { name: 'aether-1.2.13-setup.exe', size: 100, digest: `sha256:${exeDigest}` },
      { name: 'aether-1.2.13.dmg', size: 200, digest: `sha256:${dmgDigest}` },
      { name: 'SHA256SUMS.txt', size: 180, digest: null }
    ]
  }, '')
  assert.notEqual(missingAttestation.status, 0)
  assert.match(missingAttestation.stderr, /Missing attestation-id/)

  const missingChecksums = runVerify({
    url: 'https://github.com/HJ-uncle/aether/releases/tag/v1.2.13',
    isDraft: false,
    assets: [
      { name: 'aether-1.2.13-setup.exe', size: 100, digest: `sha256:${exeDigest}` },
      { name: 'aether-1.2.13.dmg', size: 200, digest: `sha256:${dmgDigest}` }
    ]
  })
  assert.notEqual(missingChecksums.status, 0)

  const digestMismatch = runVerify({
    url: 'https://github.com/HJ-uncle/aether/releases/tag/v1.2.13',
    isDraft: false,
    assets: [
      { name: 'aether-1.2.13-setup.exe', size: 100, digest: `sha256:${'f'.repeat(64)}` },
      { name: 'aether-1.2.13.dmg', size: 200, digest: `sha256:${dmgDigest}` },
      { name: 'SHA256SUMS.txt', size: 180, digest: null }
    ]
  })
  assert.notEqual(digestMismatch.status, 0)
})
