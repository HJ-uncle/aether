import { isImageHostId, isImageModel, type ModelIdentity } from '../../../../shared/model-kind'
import { t } from '../i18n'

export const gatewayModelKey = (gateway: string, model: string): string => `${gateway}\0${model}`

export const imageProtocolOptions = [
  { value: 'images', get label() { return t('core.imageRouting.imagesApiLabel') } },
  { value: 'responses', get label() { return t('core.imageRouting.responsesToolLabel') } }
]

export function imageHostProblem(modelId: string, host: unknown, sameGateway: readonly ModelIdentity[] = []): string | null {
  if (host == null) return null
  if (host === '') return t('core.imageRouting.hostRequired')
  if (!isImageHostId(host)) return t('core.imageRouting.hostInvalid')
  if (host === modelId || sameGateway.some(model => model.modelId === host && isImageModel(model))) {
    return t('core.imageRouting.hostMustBeChat')
  }
  return null
}
