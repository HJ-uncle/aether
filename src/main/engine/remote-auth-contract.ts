import { tMain } from '../i18n'
import type { RemoteAuthCredential } from '../../shared/ipc'

export { remoteServiceUrl as remoteAuthTarget } from '../../shared/remote-service-url'

export function validateRemoteAuth(value: unknown): RemoteAuthCredential {
  if (!value || typeof value !== 'object') throw new Error(tMain('remAuth.invalidCred'))
  const input = value as Record<string, unknown>
  if (input.type !== 'api-key' && input.type !== 'bearer') throw new Error(tMain('remAuth.invalidType'))
  if (typeof input.value !== 'string') throw new Error(tMain('remAuth.mustBeString'))
  const secret = input.value.trim()
  if (!secret || secret.length > 16384 || /[^\x21-\x7e]/.test(secret)) throw new Error(tMain('remAuth.badFormat'))
  return { type: input.type, value: secret }
}

export function remoteAuthHeaders(credential: RemoteAuthCredential | null): Record<string, string> {
  if (!credential) return {}
  const { type, value } = validateRemoteAuth(credential)
  return type === 'api-key' ? { 'X-API-Key': value } : { Authorization: `Bearer ${value}` }
}
