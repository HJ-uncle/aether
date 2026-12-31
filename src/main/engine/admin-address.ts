import { tMain } from '../i18n'

/** The target is the active engine, never an address supplied by a renderer. */
export function adminPageAddress(base: string): URL {
  const service = new URL(base)
  if (service.username || service.password || service.search || service.hash ||
    (service.protocol !== 'https:' && !(service.protocol === 'http:' && ['localhost', '[::1]', '127.0.0.1'].includes(service.hostname)))) {
    throw new Error(tMain('engAdmin.httpsOrLoopback'))
  }
  service.pathname = service.pathname.replace(/\/+$/, '') + '/admin/'
  return service
}

/** Only the verified service's exact origin and /admin/ subtree, including a reverse proxy prefix. */
export function isAdminWindowRequest(raw: string, page: URL): boolean {
  try {
    const target = new URL(raw)
    return target.origin === page.origin && !target.hash && !raw.includes('\\') &&
      !target.username && !target.password && !target.pathname.includes('%') && target.pathname.startsWith(page.pathname)
  } catch { return false }
}

export async function verifyAdminPage(page: URL, signal: AbortSignal, devSnapshot: boolean): Promise<boolean> {
  let response: Response
  try { response = await fetch(page, { method: 'HEAD', redirect: 'manual', signal: AbortSignal.any([signal, AbortSignal.timeout(4000)]) }) }
  catch { throw new Error(tMain('engAdmin.cannotReach')) }
  if (response.status !== 200 || !/^text\/html\b/i.test(response.headers.get('content-type') ?? '') || response.headers.get('x-aether-admin-surface') !== '1') {
    if (devSnapshot) throw new Error(tMain('engAdmin.staleDevSnapshot'))
    throw new Error(tMain('engAdmin.noLoginPage'))
  }
  return response.headers.get('x-aether-admin-desktop') === '1'
}
