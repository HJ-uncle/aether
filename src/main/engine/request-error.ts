import { tMain } from '../i18n'
import type { EngineRequestResult } from '../../shared/ipc'

/** Transport errors carry no confirmed operation outcome and must not trigger
 * automatic mutation retries or expose internal fetch/IPC exception strings. */
export function engineTransportFailure(
  error: unknown, signal: AbortSignal, method: string, staleMessage: string | null
): EngineRequestResult<never> {
  if (staleMessage) return { ok: false, code: 409, message: staleMessage, data: null, localFailure: 'target_changed' }
  const name = (value: unknown): string | undefined => value && typeof value === 'object' && 'name' in value && typeof value.name === 'string' ? value.name : undefined
  const timeout = name(error) === 'TimeoutError' || signal.aborted && name(signal.reason) === 'TimeoutError'
  const readOnly = method === 'GET' || method === 'HEAD'
  if (timeout) return { ok: false, code: 408, data: null, message: readOnly
    ? tMain('reqErr.readTimeout')
    : tMain('reqErr.writeTimeout') }
  if (signal.aborted || name(error) === 'AbortError') return { ok: false, code: 499, data: null, message: readOnly
    ? tMain('reqErr.readAborted')
    : tMain('reqErr.writeAborted') }
  return { ok: false, code: 503, data: null, message: readOnly
    ? tMain('reqErr.readLost')
    : tMain('reqErr.writeLost') }
}
