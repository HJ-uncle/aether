import { tMain } from '../i18n'
import { localToolchainEnvironment } from '../local-toolchains'
import { findWindowsGit } from './windows-git'
import { gitAskpassEnv } from './git-askpass'

let cached: string | undefined
let childPaths: Record<string, string> | undefined

/** Also give hooks and transport helpers the same PATH as their parent Git process. */
export function gitProcessEnvironment(): NodeJS.ProcessEnv {
  childPaths ??= localToolchainEnvironment('git')
  return {
    ...process.env,
    ...childPaths,
    ...gitAskpassEnv(),
    GIT_TERMINAL_PROMPT: '0',
    LC_ALL: 'en_US.UTF-8',
    LANGUAGE: 'en',
    GIT_PAGER: 'cat'
  }
}

/** The panel, clone and search use the same Git as local commands, but never search the selected repository for an executable. */
export function resolveGitExecutable(): string {
  if (process.platform !== 'win32') return 'git'
  if (cached) return cached
  const env = gitProcessEnvironment()
  const file = findWindowsGit(env[Object.keys(env).find(key => key.toUpperCase() === 'PATH') ?? 'PATH'] ?? '')
  if (!file) throw new Error(tMain('gitRes.notFound'))
  cached = file
  return file
}
