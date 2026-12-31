import { sanitizeDiagnostic } from './issue-diagnostics'
import { RESULT_IMAGE_UNAVAILABLE_MESSAGE } from '@shared/ipc'
import { gitErrorMessage } from '@shared/git-error-state'
import {
  IMAGE_ENGINE_UPDATE_REQUIRED,
  MULTIMODAL_ENGINE_UPDATE_REQUIRED,
  INVALID_IMAGE_EDIT_BASE,
  imageFeatureUnavailable
} from '@shared/model-kind'
import { DIRECT_MEDIA_UNAVAILABLE, DIRECT_MEDIA_INVALID } from '@shared/direct-media-contract'
import {
  MEDIA_TURN_UNAVAILABLE,
  MEDIA_TURN_CONNECTION_CHANGED,
  MEDIA_TURN_INVALID
} from '@shared/media-turn-overrides-contract'
import { t } from '../i18n'

const EXACT_SHARED_MESSAGE_KEYS: Readonly<Record<string, string>> = {
  [RESULT_IMAGE_UNAVAILABLE_MESSAGE]: 'core.localizedError.resultImageUnavailable',
  [gitErrorMessage('workspace-unavailable')]: 'core.shared.git.workspaceUnavailable',
  [gitErrorMessage('git-not-installed')]: 'core.shared.git.notInstalled',
  [gitErrorMessage('status-limit-exceeded')]: 'core.shared.git.statusLimit',
  [gitErrorMessage('git-timeout')]: 'core.shared.git.timeout',
  [gitErrorMessage('dubious-ownership')]: 'core.shared.git.dubiousOwnership',
  [IMAGE_ENGINE_UPDATE_REQUIRED]: 'core.shared.model.imageEngineUpdate',
  [MULTIMODAL_ENGINE_UPDATE_REQUIRED]: 'core.shared.model.multimodalEngineUpdate',
  [INVALID_IMAGE_EDIT_BASE]: 'core.shared.model.invalidImageEditBase',
  '图像模型只接受已有的图片附件引用。请重新选择图片；其他引用需要切换到对话模型。': 'core.shared.model.imageOnlyMentions',
  '参考图仅支持 PNG、JPEG 和 WebP。': 'core.shared.model.imageRefFormats',
  '最多使用 4 张参考图，合计不能超过 32 MiB。': 'core.shared.model.imageRefLimit',
  '本轮已指定底图，请选择图像模型，或为当前对话配置出图模型后再发送。': 'core.shared.model.imageBaseNeedsModel',
  [imageFeatureUnavailable.delegatedImageGeneration]: 'core.shared.model.feature.delegatedImageGeneration',
  [imageFeatureUnavailable.delegatedVideoGeneration]: 'core.shared.model.feature.delegatedVideoGeneration',
  [imageFeatureUnavailable.delegatedAudioGeneration]: 'core.shared.model.feature.delegatedAudioGeneration',
  [imageFeatureUnavailable.delegatedAudioTranscription]: 'core.shared.model.feature.delegatedAudioTranscription',
  [imageFeatureUnavailable.delegatedAudioMusicGeneration]: 'core.shared.model.feature.delegatedAudioMusicGeneration',
  [imageFeatureUnavailable.imageReferenceEditing]: 'core.shared.model.feature.imageReferenceEditing',
  [imageFeatureUnavailable.imageEditBase]: 'core.shared.model.feature.imageEditBase',
  [DIRECT_MEDIA_UNAVAILABLE]: 'core.shared.directMedia.unavailable',
  [DIRECT_MEDIA_INVALID]: 'core.shared.directMedia.invalid',
  '直接媒体模型连接与主模型不一致，请重新选择。': 'core.shared.directMedia.connectionMismatch',
  '请选择配音音色，或在模型设置中配置默认音色。': 'core.shared.directMedia.voiceRequired',
  '直接配音语速须为 0.7 至 1.2 倍，请调整本轮参数或模型默认语速。': 'core.shared.directMedia.speedRange',
  [MEDIA_TURN_UNAVAILABLE]: 'core.shared.mediaTurn.unavailable',
  [MEDIA_TURN_CONNECTION_CHANGED]: 'core.shared.mediaTurn.connectionChanged',
  [MEDIA_TURN_INVALID]: 'core.shared.mediaTurn.invalid',
  '语速须为 0.1 到 4 之间的倍率，最多两位小数。': 'core.shared.mediaTurn.speedRange',
  '画幅须由两个正整数组成，例如 16:9，或使用自动画幅。': 'core.shared.mediaTurn.aspectAuto',
  '已指定图像画幅，请填写匹配的像素尺寸，或将尺寸留空。': 'core.shared.mediaTurn.sizeWithAspect',
  '画幅须由两个正整数组成，例如 16:9。': 'core.shared.mediaResolution.aspectFormat',
  '像素尺寸须为正整数宽×高，例如 2048x1152。': 'core.shared.mediaResolution.pixelFormat'
}

const RATIO_MISMATCH_PATTERN = /^像素尺寸与 (.+) 画幅不匹配，请选用匹配的预设或修改宽高。$/

/** Translate known shared-contract Chinese messages strictly at display boundaries. */
export function localizeSharedMessage(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return raw
  const key = EXACT_SHARED_MESSAGE_KEYS[trimmed]
  if (key) return t(key)
  const ratioMatch = RATIO_MISMATCH_PATTERN.exec(trimmed)
  if (ratioMatch) return t('core.shared.mediaResolution.ratioMismatch', { ratio: ratioMatch[1] })
  return raw
}

// Match only at error presentation boundaries, never on arbitrary document or terminal text.
const translations: [RegExp, string][] = [
  [/\b(?:EACCES|EPERM|ACCESS_DENIED|PERMISSION_DENIED|FORBIDDEN)\b|permission denied|access (?:is )?denied|operation not permitted|\b403\b/i, 'core.localizedError.permission'],
  [/\b(?:401|unauthorized|unauthenticated)\b|invalid api key|authentication failed|token expired/i, 'core.localizedError.unauthorized'],
  [/\b(?:ENOENT|FILE_NOT_FOUND|DIRECTORY_NOT_FOUND)\b|no such file or directory|file not found/i, 'core.localizedError.enoent'],
  [/\b(?:ENOSPC|EDQUOT)\b|no space left/i, 'core.localizedError.enospc'],
  [/\bEBUSY\b|resource busy/i, 'core.localizedError.ebusy'],
  [/\bEEXIST\b|already exists/i, 'core.localizedError.eexist'],
  [/\bEROFS\b|read-only file system/i, 'core.localizedError.erofs'],
  [/\b(?:EDIT_VERSION_CONFLICT|WRITE_VERSION_CONFLICT|HASH_MISMATCH)\b|file has changed/i, 'core.localizedError.versionConflict'],
  [/\b(?:404|NOT_FOUND)\b|not found/i, 'core.localizedError.notFound'],
  [/\b(?:429|RATE_LIMIT_EXCEEDED)\b|too many requests|rate limit/i, 'core.localizedError.rateLimit'],
  [/\b(?:413|EFBIG)\b|payload too large|file too large/i, 'core.localizedError.tooLarge'],
  [/\b(?:408|504|ETIMEDOUT|ERR_TIMED_OUT|TIMEOUT)\b|timed out/i, 'core.localizedError.timeout'],
  [/\b(?:ECONNREFUSED|ERR_CONNECTION_REFUSED)\b|connection refused/i, 'core.localizedError.connectionRefused'],
  [/\b(?:ECONNRESET|ENOTFOUND|EAI_AGAIN|ERR_CONNECTION_\w+|ERR_NAME_NOT_RESOLVED|ERR_INTERNET_DISCONNECTED|NETWORK_ERROR)\b|failed to fetch|fetch failed|network(?: request)? error|socket hang up/i, 'core.localizedError.network'],
  [/\b(?:500|502|503|INTERNAL_SERVER_ERROR|SERVICE_UNAVAILABLE)\b|bad gateway|service unavailable|internal server error/i, 'core.localizedError.serverError'],
  [/\b(?:400|422|INVALID_ARGUMENTS?|INVALID_PARAMS)\b|bad request|invalid (?:argument|parameter|request)/i, 'core.localizedError.invalidParams'],
  [/expected (?:property name|double-quoted property name|',' or '}'|':' after property name)|not valid json|unterminated string in json/i, 'core.localizedError.invalidJson'],
  [/invalid json|unexpected token|unexpected end of json/i, 'core.localizedError.parseError'],
  [/\b(?:AbortError|ERR_ABORTED)\b|operation was aborted/i, 'core.localizedError.aborted']
]

/** Plain-text surfaces cannot host diagnostics. Never concatenate the cause into their labels. */
export function errorSummary(raw: string, fallback = t('core.localizedError.fallbackSummary')): string {
  const { message } = localizedError(raw, fallback)
  const suffix = t('core.localizedError.seeDiagnostics')
  const cleaned = message.endsWith(suffix)
    ? message.slice(0, -suffix.length).replace(/[:：]\s*$/, '')
    : message.replace(/：请查看诊断详情。$/, '')
  return cleaned.split(/\r?\n/, 1)[0].slice(0, 120)
}

export function localizedError(raw: string, fallback = t('core.localizedError.fallback')): { message: string; diagnostic?: string } {
  const text = raw.trim()
  if (!text) return { message: fallback }
  const shared = localizeSharedMessage(text)
  if (shared !== text || EXACT_SHARED_MESSAGE_KEYS[text] !== undefined || RATIO_MISMATCH_PATTERN.test(text)) {
    return { message: shared }
  }
  const diagnostic = sanitizeDiagnostic(text)
  const chinese = /\p{Script=Han}/u.test(text)
  const technical = /\b[A-Z][A-Z0-9]+_[A-Z0-9_]+\b|\b(?:error|failed|exception|code|undefined|null|HTTP)\b|[A-Za-z]+Error\b|[a-zA-Z]{2,}(?: +[a-zA-Z]{2,}){2,}|[：:]\s*[a-zA-Z][\w.-]*\s+[a-zA-Z]|[（(]\d{3,}[）)]/i.test(text)
  const prefix = /^([\p{Script=Han}]{0,24}(?:失败|异常|出错|不可用))[：:]/u.exec(text)?.[1]
  const sample = text.slice(0, 2048)
  const reasonKey = translations.find(([pattern]) => pattern.test(sample))?.[1]
  const reason = reasonKey ? t(reasonKey) : undefined
  const englishDetail = /(?:[：:]|\n)\s*[A-Za-z][\w.-]*(?:\s+[A-Za-z][\w.-]*)*\s*[!！。]?\s*$|^[a-z]+(?: [a-z]+)+[：:]/i.test(text)
  if (chinese && !technical && !englishDetail && !prefix && !reason && text === diagnostic) return { message: text }
  if (prefix && !technical && !englishDetail && !reason && text === diagnostic && /\p{Script=Han}/u.test(text.slice(prefix.length))) return { message: text }
  return { message: prefix ? t('core.localizedError.prefixed', { prefix, reason: reason ?? t('core.localizedError.seeDiagnostics') }) : reason ?? fallback, diagnostic }
}
