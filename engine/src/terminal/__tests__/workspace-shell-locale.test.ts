/** Locale tests for workspace-shell.mjs: English mode outputs English messages
 * while unset/zh locales preserve the existing Chinese contract verbatim. */
import { afterEach, describe, expect, it } from 'vitest'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { stripVTControlCharacters } from 'node:util'

const shellPath = fileURLToPath(new URL('../workspace-shell.mjs', import.meta.url))
const fixtures: string[] = []
const children = new Set<ChildProcessWithoutNullStreams>()
const plain = (value: string) => stripVTControlCharacters(value).replace(/\r/g, '')
const hasCjk = (value: string) => /[\u4e00-\u9fff]/.test(value)

async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'workspace-shell-locale-'))
  fixtures.push(root)
  return root
}

async function stop(child: ChildProcessWithoutNullStreams) {
  if (!children.has(child)) return
  const closed = once(child, 'close')
  child.kill()
  await closed
}

afterEach(async () => {
  await Promise.all([...children].map(stop))
  for (const dir of fixtures.splice(0)) {
    const resolved = path.resolve(dir)
    if (!resolved.startsWith(path.resolve(os.tmpdir()) + path.sep) || !path.basename(resolved).startsWith('workspace-shell-locale-')) {
      throw new Error('Unsafe locale fixture cleanup path')
    }
    await rm(resolved, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

async function startShell(root: string, locale: string, columns = 100) {
  const bootstrap = `Object.defineProperty(process.stdout, 'columns', { get: () => ${columns} });`
  const child = spawn(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(bootstrap)}`, shellPath], {
    cwd: root,
    env: {
      WORKSPACE_ROOT: root,
      WORKSPACE_ROOTS: JSON.stringify([root]),
      AETHER_UI_LOCALE: locale,
      ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  children.add(child)
  child.once('close', () => children.delete(child))
  let output = ''
  let stderr = ''
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.stdout.on('data', (chunk: string) => { output += chunk })
  child.stderr.on('data', (chunk: string) => { stderr += chunk })

  const waitPrompt = async (offset: number) => {
    const deadline = Date.now() + 7000
    while (Date.now() < deadline) {
      const current = plain(output.slice(offset))
      if (current.endsWith('$ ') && current.includes('\n')) return current
      if (child.exitCode !== null) throw new Error(`Shell exited ${child.exitCode}: ${stderr}\n${current}`)
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    throw new Error(`No prompt: ${stderr}\n${plain(output.slice(offset))}`)
  }

  const banner = await waitPrompt(0)
  return {
    banner,
    async command(command: string) {
      const offset = output.length
      child.stdin.write(command + '\n')
      const raw = await waitPrompt(offset)
      const lines = raw.split('\n')
      lines.shift()
      lines.pop()
      return lines.join('\n')
    },
    async close() {
      const closed = once(child, 'close')
      child.stdin.end()
      await closed
      expect(stderr).toBe('')
    },
  }
}

describe('Workspace Shell locale output (high-frequency batch)', () => {
  it('outputs English banner, interactive commands, security/budget rejections, and input errors for en-US', async () => {
    const root = await fixture()
    await mkdir(path.join(root, 'docs'))
    await writeFile(path.join(root, 'README.md'), 'hello\n')
    const shell = await startShell(root, 'en-US', 100)

    expect(shell.banner).toContain('Workspace Shell (Restricted Terminal)')
    expect(shell.banner).toContain('Primary workspace:')
    expect(hasCjk(shell.banner)).toBe(false)

    const lsEmpty = await shell.command('ls docs')
    expect(lsEmpty).toContain('Directory is empty')
    expect(hasCjk(lsEmpty)).toBe(false)

    const llOut = await shell.command('ll')
    expect(llOut).toContain('Name')
    expect(llOut).toContain('Type')
    expect(llOut).toContain('Size')
    expect(llOut).toContain('Modified')
    expect(llOut).toContain('Dir')
    expect(llOut).toContain('File')
    expect(llOut).toContain('2 items')
    expect(hasCjk(llOut)).toBe(false)

    const cdOutside = await shell.command('cd ..')
    expect(cdOutside).toContain('Cannot leave the bound workspace')
    const cdMissing = await shell.command('cd no-such-dir')
    expect(cdMissing).toContain('No such directory')
    const cdWs = await shell.command('cd @ws9')
    expect(cdWs).toContain('Workspace @ws9 does not exist')

    const mkdirOut = await shell.command('mkdir scratch')
    expect(mkdirOut).toContain('Created: scratch')
    const cpOut = await shell.command('cp README.md scratch/copy.md')
    expect(cpOut).toContain('Copied: README.md → scratch/copy.md')
    const mvOut = await shell.command('mv scratch/copy.md scratch/moved.md')
    expect(mvOut).toContain('Moved: scratch/copy.md → scratch/moved.md')
    const rmRoot = await shell.command('rm -rf .')
    expect(rmRoot).toContain('Cannot remove the workspace root directory')
    const rmOut = await shell.command('rm -rf scratch')
    expect(rmOut).toContain('Deleted: scratch')

    const wsOut = await shell.command('ws')
    expect(wsOut).toContain('Bound workspaces:')
    expect(wsOut).toContain('~ (primary)')
    expect(wsOut).toContain('◀ current')
    const wsBad = await shell.command('ws cd nope')
    expect(wsBad).toContain('Workspace index must be an integer')

    const envOut = await shell.command('env SECRET_TOKEN')
    expect(envOut).toContain('Environment variable is not accessible')

    const whichOut = await shell.command('which cat node')
    expect(whichOut).toBe('cat: built-in command\nnode: unavailable (host PATH is not searched)')

    const whoamiOut = await shell.command('whoami')
    expect(whoamiOut).toContain('restricted file-view identity, not a host OS account')

    const versionOut = await shell.command('version')
    expect(versionOut).toContain('Workspace Shell 1.1 (restricted file view)')

    const diagOut = await shell.command('diagnose')
    expect(diagOut).toContain('restricted file view; no OS isolation')
    expect(diagOut).toContain('External processes: disabled')
    expect(diagOut).toContain('Per-command limits:')

    const exitOut = await shell.command('exit')
    expect(exitOut).toContain('cannot be exited from inside the shell')
    expect(exitOut).toContain('Close the terminal tab or panel')

    const rejected = await shell.command('git status')
    expect(rejected).toContain('Rejected external command "git"')

    const unclosed = await shell.command('echo "unclosed')
    expect(unclosed).toContain('Unclosed quote; line was not executed')

    const badOpt = await shell.command('ls --unknown')
    expect(badOpt).toContain('Unsupported option: --unknown')

    const escapeCat = await shell.command('cat ../outside.txt')
    expect(escapeCat).toContain('Access denied: path is outside the workspace')

    const helpAll = await shell.command('help')
    expect(helpAll).toContain('Workspace Shell Help (Restricted File View)')
    expect(helpAll).toContain('Type help <command> for usage.')
    expect(helpAll).toContain('Tab Complete · ↑/↓ History · Ctrl+L Clear · Ctrl+C Cancel search')
    const helpMissing = await shell.command('help unknown-cmd')
    expect(helpMissing).toContain('No help found for "unknown-cmd"')
    const helpExtra = await shell.command('help a b')
    expect(helpExtra).toContain('Usage: help [command]')

    const commands = ['cd', 'pwd', 'ls', 'll', 'tree', 'cat', 'head', 'tail', 'wc', 'stat', 'hash', 'touch', 'mkdir', 'rm', 'cp', 'mv', 'find', 'grep', 'ws', 'echo', 'env', 'which', 'whoami', 'version', 'diagnose', 'clear', 'help', 'exit']
    for (const cmd of commands) {
      const topic = await shell.command(`help ${cmd}`)
      expect(topic).not.toContain('No help found')
      expect(hasCjk(topic), `Unexpected CJK in help ${cmd}: ${topic}`).toBe(false)
    }

    const headUsage = await shell.command('head')
    expect(headUsage).toContain('Usage: head [-n count] <file>')
    const tailBadN = await shell.command('tail -n nope README.md')
    expect(tailBadN).toContain('Line count must be an integer between 1 and 10000')
    const findUsage = await shell.command('find -bad')
    expect(findUsage).toContain('Usage: find [directory] [-name pattern]')
    const findLong = await shell.command(`find -name ${'a'.repeat(257)}`)
    expect(findLong).toContain('Filename pattern is too long')
    const grepUsage = await shell.command('grep')
    expect(grepUsage).toContain('Usage: grep [-irn] [--regex] <text> <file/directory>')
    const grepDir = await shell.command('grep hello docs')
    expect(grepDir).toContain('grep: searching a directory requires -r')
    const grepBadRegex = await shell.command('grep --regex [ README.md')
    expect(grepBadRegex).toContain('Invalid regex:')
    const treeBad = await shell.command('tree -L 99')
    expect(treeBad).toContain('Depth must be an integer between 1 and 32')
    const treeUsage = await shell.command('tree -x')
    expect(treeUsage).toContain('Usage: tree [directory] [-L depth]')
    const wcUsage = await shell.command('wc')
    expect(wcUsage).toContain('Usage: wc [-l|-w|-c] <file>')
    const statUsage = await shell.command('stat')
    expect(statUsage).toContain('Usage: stat <path>')
    const hashUsage = await shell.command('hash README.md md5')
    expect(hashUsage).toContain('Usage: hash <file> [sha256|sha512]')

    for (const output of [lsEmpty, llOut, cdOutside, cdMissing, cdWs, mkdirOut, cpOut, mvOut, rmRoot, rmOut, wsOut, wsBad, envOut, whichOut, whoamiOut, versionOut, diagOut, exitOut, rejected, unclosed, badOpt, escapeCat, helpAll, helpMissing, helpExtra, headUsage, tailBadN, findUsage, findLong, grepUsage, grepDir, grepBadRegex, treeBad, treeUsage, wcUsage, statUsage, hashUsage]) {
      expect(hasCjk(output), `Unexpected CJK in: ${output}`).toBe(false)
    }
    await shell.close()
  })

  it('uses English labels in narrow stacked ll layout', async () => {
    const root = await fixture()
    await writeFile(path.join(root, 'README.md'), 'hello\n')
    const shell = await startShell(root, 'en-US', 28)
    const llOut = await shell.command('ll')
    const joined = llOut.replace(/\n {2}/g, '')
    expect(joined).toContain('Type File · Size 6 B · Modified')
    expect(llOut).toContain('1 item')
    expect(hasCjk(llOut)).toBe(false)
    await shell.close()
  })

  it('keeps Chinese output when locale is zh-CN', async () => {
    const root = await fixture()
    await writeFile(path.join(root, 'README.md'), 'hello\n')
    const shell = await startShell(root, 'zh-CN', 100)
    expect(shell.banner).toContain('受限文件终端')
    expect(await shell.command('ll')).toContain('修改时间')
    expect(await shell.command('exit')).toContain('无法从 Shell 内部退出')
    expect(await shell.command('git status')).toContain('已拒绝外部命令')
    expect(await shell.command('help')).toContain('Workspace Shell 帮助（受限文件视图）')
    expect(await shell.command('help grep')).toContain('搜索文件内容（默认字面文本）')
    expect(await shell.command('hash README.md md5')).toContain('用法: hash <文件> [sha256|sha512]')
    await shell.close()
  })
})
