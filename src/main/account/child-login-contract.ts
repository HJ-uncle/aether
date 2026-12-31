import { tMain } from '../i18n'
import type { ChildLoginInfo, ChildPasswordScope, AccountUser } from '../../shared/account'

const record = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v)
export function checkChildScope(
  scope: unknown,
  serviceUrl: string,
  user: AccountUser | undefined
): asserts scope is ChildPasswordScope {
  if (
    !record(scope) ||
    scope.serviceUrl !== serviceUrl ||
    scope.userId !== (user?.id ?? null) ||
    scope.tenantId !== (user?.tenantId ?? null) ||
    scope.sessionId !== (user?.sessionId ?? null)
  )
    throw new Error(tMain('acctChild.switched'))
}
export function childLoginPath(childId: unknown, required = false): string {
  if (childId === undefined && !required) return '/child-password/me'
  if (
    typeof childId !== 'string' ||
    !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(childId)
  )
    throw new Error(tMain('acctChild.invalidChild'))
  return '/child-password/children/' + childId
}
export function loginValue(v: unknown): string {
  if (typeof v !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{2,47}$/.test(v.trim()))
    throw new Error(tMain('acctChild.loginFormat'))
  return v.trim().toLowerCase()
}
export function passwordValue(v: unknown, fresh = false): string {
  if (typeof v !== 'string' || !v || v.length > 512) throw new Error(tMain('acctChild.invalidPassword'))
  const len = Array.from(v.normalize('NFC')).length
  if (len > 128 || (fresh && len < 15)) throw new Error(tMain('acctChild.newPasswordLen'))
  return v
}
export function recoveryValue(v: unknown): string {
  if (typeof v !== 'string' || !/^aether_child_reset_[A-Za-z0-9_-]{43}$/.test(v.trim()))
    throw new Error(tMain('acctChild.recoveryCodeReq'))
  return v.trim()
}
export function managementFields(v: unknown): { loginName?: string; password?: string } {
  if (
    !record(v) ||
    (v.loginName === undefined && v.password === undefined) ||
    Object.keys(v).some((k) => k !== 'loginName' && k !== 'password')
  )
    throw new Error(tMain('acctChild.fieldsReq'))
  return {
    ...(v.loginName !== undefined ? { loginName: loginValue(v.loginName) } : {}),
    ...(v.password !== undefined ? { password: passwordValue(v.password, true) } : {})
  }
}
export function childProof(v: unknown): { currentPassword: string } | { recoveryKey: string } {
  if (!record(v) || Object.keys(v).length !== 1) throw new Error(tMain('acctChild.verifyReq'))
  if ('recoveryKey' in v) return { recoveryKey: recoveryValue(v.recoveryKey) }
  return { currentPassword: passwordValue(v.currentPassword) }
}
export function safeLoginInfo(v: unknown): ChildLoginInfo {
  if (
    !record(v) ||
    (v.loginName !== null &&
      (typeof v.loginName !== 'string' || loginValue(v.loginName) !== v.loginName))
  )
    throw new Error(tMain('acctChild.badServerLogin'))
  return { loginName: v.loginName as string | null }
}
