/**
 * Shared Git failure classification for the main and renderer processes.
 *
 * A missing workspace and a missing Git executable are different recovery
 * actions. Keep this classifier independent of Electron/React so every Git
 * entry point presents the same user-facing state.
 */
export type GitEnvironmentErrorCode = 'workspace-unavailable' | 'git-not-installed'
export type GitClassifiedErrorCode =
  | GitEnvironmentErrorCode
  | 'status-limit-exceeded'
  | 'git-timeout'
  | 'dubious-ownership'

const WORKSPACE_ERROR = '工作区目录不可用：目录不存在或已被移除。'
const GIT_NOT_INSTALLED_ERROR = '未找到 git 命令：请安装 Git 并加入 PATH 后重试。'
const STATUS_LIMIT_ERROR = 'Git 仓库未跟踪或变更文件过多，状态输出超出安全上限。请检查 .gitignore（如忽略 node_modules、dist 等目录）后重试。'
const GIT_TIMEOUT_ERROR = 'Git 命令执行超时，仓库响应较慢。请检查磁盘占用或 .gitignore 配置后重试。'
const DUBIOUS_OWNERSHIP_ERROR = 'Git 安全目录校验未通过：当前仓库所有者与当前用户不一致，请先将其加入 git safe.directory。'

/** Match internal repository lock contention failures so they are never misclassified as a missing workspace. */
function isRepositoryLeaseFailure(message: string): boolean {
  return /Git repository is busy|仓库正在执行|仓库正被其他 Git 操作占用|Resource is busy:/i.test(message)
}

/** Match filesystem lookup failures without treating every ENOENT as Git missing. */
function isWorkspaceLookupFailure(message: string): boolean {
  if (/当前工作区目录不可用|工作区目录不存在|Bound workspace is no longer available|workspaceRoot must be an existing directory/i.test(message)) {
    return true
  }
  if (isRepositoryLeaseFailure(message)) return false
  const missing = '(?:ENOENT|ENOTDIR|no such file or directory)'
  const lookup = '(?:lstat|stat|realpath|readdir|directory|workspace)'
  return new RegExp(`${missing}[^\\n]*${lookup}|${lookup}[^\\n]*${missing}`, 'i').test(message)
}

/** Match process-launch failures for the Git executable itself. */
function isGitExecutableFailure(message: string): boolean {
  return /未找到 git 命令|git(?:\.exe)?\s+command\s+not\s+found|(?:spawn|exec(?:file)?)[^\n]*git(?:\.exe)?[^\n]*(?:ENOENT|not found)|(?:ENOENT|not found)[^\n]*(?:spawn|exec(?:file)?)[^\n]*git(?:\.exe)?/i.test(message)
}

/** Match Git stdout buffer overflow / status limit failures. */
function isStatusLimitFailure(message: string): boolean {
  return /Git command output exceeded limit|ERR_CHILD_PROCESS_STDIO_MAXBUFFER|status output exceeded|状态输出超出安全上限/i.test(message)
}

/** Match Git command timeout failures. */
function isGitTimeoutFailure(message: string): boolean {
  return /Git command timed out|ETIMEDOUT|Git 命令执行超时/i.test(message)
}

/** Match Git safe.directory ownership failures. */
function isDubiousOwnershipFailure(message: string): boolean {
  return /dubious ownership|safe\.directory|安全目录校验未通过/i.test(message)
}

/** Return the typed environment failure represented by a raw Git error. */
export function classifyGitError(
  errorCode: string | undefined,
  message: string
): GitEnvironmentErrorCode | undefined {
  if (errorCode === 'workspace-unavailable' || errorCode === 'git-not-installed') return errorCode
  // Preserve explicit non-environment error codes such as git-busy.
  if (errorCode) return undefined
  // Process launch errors have a more specific meaning than a bare ENOENT.
  if (isGitExecutableFailure(message)) return 'git-not-installed'
  if (isWorkspaceLookupFailure(message)) return 'workspace-unavailable'
  return undefined
}

/** Classify broader operational failures (environment + status limit + timeout + ownership). */
export function classifyGitFailureCode(
  errorCode: string | undefined,
  message: string
): GitClassifiedErrorCode | undefined {
  const envCode = classifyGitError(errorCode, message)
  if (envCode) return envCode
  if (errorCode === 'status-limit-exceeded' || errorCode === 'git-timeout' || errorCode === 'dubious-ownership') {
    return errorCode
  }
  if (errorCode) return undefined
  if (isStatusLimitFailure(message)) return 'status-limit-exceeded'
  if (isGitTimeoutFailure(message)) return 'git-timeout'
  if (isDubiousOwnershipFailure(message)) return 'dubious-ownership'
  return undefined
}

/** Errors that cannot self-heal on a background poll loop and must pause automatic retries. */
export function isTerminalGitErrorCode(errorCode: string | undefined): boolean {
  return (
    errorCode === 'workspace-unavailable' ||
    errorCode === 'git-not-installed' ||
    errorCode === 'dubious-ownership' ||
    errorCode === 'status-limit-exceeded'
  )
}

/** Stable Chinese copy used after the raw path-bearing error is classified. */
export function gitErrorMessage(errorCode: GitClassifiedErrorCode): string {
  switch (errorCode) {
    case 'workspace-unavailable':
      return WORKSPACE_ERROR
    case 'git-not-installed':
      return GIT_NOT_INSTALLED_ERROR
    case 'status-limit-exceeded':
      return STATUS_LIMIT_ERROR
    case 'git-timeout':
      return GIT_TIMEOUT_ERROR
    case 'dubious-ownership':
      return DUBIOUS_OWNERSHIP_ERROR
  }
}
