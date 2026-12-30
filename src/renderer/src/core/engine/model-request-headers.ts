import { t } from '../i18n'
export const imageHeaderLimit = 16
export type ImageHeaderPatch = Record<string, string | null>

export function requestHeaderName(name: unknown): string {
  if (typeof name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/.test(name)) {
    throw new Error(t('core.requestHeaders.invalidName'))
  }
  // 标准鉴权/转发头不再拦截：用户显式配置的请求头优先于 API Key 生成的鉴权头。
  return name.toLowerCase()
}

export function requestHeaderValue(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 4096 || /[^\x20-\x7e\xa0-\xff]/.test(value)) {
    throw new Error(t('core.requestHeaders.invalidValue'))
  }
  return value.trim()
}
