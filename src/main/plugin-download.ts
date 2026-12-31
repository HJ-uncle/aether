import { tMain } from './i18n'

/** Only a suggested filename crosses the bridge. The native save dialog chooses the destination. */
export function decodePluginDownload(input: unknown): { fileName: string; bytes: Buffer } {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error(tMain('pluginDl.invalidArgs'))
  const { fileName, content, encoding = 'utf8' } = input as Record<string, unknown>
  if (typeof fileName !== 'string' || !fileName || Buffer.byteLength(fileName) > 240 ||
      /[<>:"/\\|?*\u0000-\u001f\u007f]/.test(fileName) || /[. ]$/.test(fileName) ||
      /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(fileName)) throw new Error(tMain('pluginDl.invalidName'))
  if (typeof content !== 'string' || !['utf8', 'base64'].includes(String(encoding))) throw new Error(tMain('pluginDl.invalidEnc'))
  let bytes: Buffer
  if (encoding === 'base64') {
    if (content.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(content)) throw new Error(tMain('pluginDl.invalidBase64'))
    bytes = Buffer.from(content, 'base64')
    if (bytes.toString('base64') !== content) throw new Error(tMain('pluginDl.invalidBase64'))
  } else bytes = Buffer.from(content, 'utf8')
  return { fileName, bytes }
}
