import { ErrorText } from '@renderer/ui/ErrorText'
import { useEffect, useId, useMemo, useRef, useState, type JSX } from 'react'
import { formatDateTime, formatInteger, t as translate, useT } from '@renderer/core/i18n'
import type { BrowserNetworkEntry } from '@shared/browser'
import type {
  BrowserNetworkBody,
  BrowserNetworkDetail,
  BrowserNetworkHeader
} from '@shared/browser-network'
import { Icon } from '@renderer/ui/icons'
import { networkDuration, networkSize, networkStatus } from './network-format'

type DetailTab =
  'overview' | 'headers' | 'payload' | 'response' | 'initiator' | 'timing' | 'cookies'
type BodyTarget = 'request' | 'response'
const TABS: Array<{ id: DetailTab; labelKey?: string; label?: string }> = [
  { id: 'overview', labelKey: 'browser.network.detail.tabOverview' },
  { id: 'headers', labelKey: 'browser.network.detail.tabHeaders' },
  { id: 'payload', labelKey: 'browser.network.detail.tabPayload' },
  { id: 'response', labelKey: 'browser.network.detail.tabResponse' },
  { id: 'initiator', labelKey: 'browser.network.detail.tabInitiator' },
  { id: 'timing', labelKey: 'browser.network.detail.tabTiming' },
  { id: 'cookies', label: 'Cookie' }
]
const BODY_LIMIT = 12000
// Keys match raw engine diagnostic strings verbatim; only displayed values are localized.
const BODY_MESSAGE_KEYS: Record<string, string> = {
  '另一方向正文仅预览 2048 字符；使用 bodyTarget=request 继续读取':
    'browser.network.detail.bodyMsgRequestPreview',
  '另一方向正文仅预览 2048 字符；使用 bodyTarget=response 继续读取':
    'browser.network.detail.bodyMsgResponsePreview',
  '正文尚未读取；指定 bodyTarget=request 读取': 'browser.network.detail.bodyMsgRequestUnread',
  '正文尚未读取；指定 bodyTarget=response 读取': 'browser.network.detail.bodyMsgResponseUnread'
}

function bodyMessage(message: string): string {
  const key = BODY_MESSAGE_KEYS[message]
  return key ? translate(key) : message
}

function preserveBody(
  previous: BrowserNetworkBody | undefined,
  incoming: BrowserNetworkBody
): BrowserNetworkBody {
  // A metadata refresh must not discard pages the user has already loaded.
  if (
    previous?.state === 'available' &&
    (incoming.state === 'unavailable' ||
      (incoming.text !== undefined &&
        previous.text?.startsWith(incoming.text) &&
        previous.returnedChars > incoming.returnedChars))
  )
    return previous
  return incoming
}

function HeaderTable({
  title,
  rows,
  empty
}: {
  title: string
  rows: BrowserNetworkHeader[]
  empty?: string
}): JSX.Element {
  const t = useT()
  const resolvedEmpty = empty ?? t('browser.network.detail.emptyValue')
  return (
    <section className="network-detail-section">
      <h4>
        {title}
        <span>{rows.length}</span>
      </h4>
      {rows.length ? (
        <table className="network-kv" aria-label={title}>
          <tbody>
            {rows.map((row, index) => (
              <tr key={`${row.name}:${index}`}>
                <th scope="row">{row.name}</th>
                <td>
                  {row.value}
                  {row.redacted ? <span className="network-badge">{t('browser.network.detail.redacted')}</span> : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <p className="network-muted">{resolvedEmpty}</p>
      )}
    </section>
  )
}

function BodyView({
  body,
  target,
  loading,
  onLoadMore,
  onRetry
}: {
  body: BrowserNetworkBody
  target: BodyTarget
  loading: boolean
  onLoadMore: () => void
  onRetry: () => void
}): JSX.Element {
  const t = useT()
  const [formatted, setFormatted] = useState(true)
  const pretty = useMemo(() => {
    if (body.state !== 'available' || !body.text || body.hasMore || body.truncated) return null
    try {
      return JSON.stringify(JSON.parse(body.text), null, 2)
    } catch {
      return null
    }
  }, [body])
  const name = target === 'response' ? t('browser.network.detail.responseBody') : t('browser.network.detail.requestBody')
  const states: Record<BrowserNetworkBody['state'], string> = {
    available: '',
    pending: t('browser.network.detail.bodyStatePending'),
    unavailable: t('browser.network.detail.bodyStateUnavailable'),
    binary: t('browser.network.detail.bodyStateBinary'),
    'too-large': t('browser.network.detail.bodyStateTooLarge'),
    empty: t('browser.network.detail.bodyStateEmpty')
  }
  return (
    <section className="network-body" aria-label={t('browser.network.detail.bodyContentAria', { name })} aria-busy={loading}>
      <div className="network-body__toolbar">
        <span>{body.mimeType || name}</span>
        {body.redacted ? <span className="network-badge">{t('browser.network.detail.sensitiveRedacted')}</span> : null}
        <div className="browser-spacer" />
        {pretty !== null ? (
          <button
            type="button"
            className="browser-text-tool"
            aria-pressed={formatted}
            onClick={() => setFormatted((value) => !value)}
          >
            {formatted ? t('browser.network.detail.viewRaw') : t('browser.network.detail.formatJson')}
          </button>
        ) : null}
      </div>
      {body.state === 'available' ? (
        <pre className="network-body__text" aria-label={name}>
          {formatted && pretty !== null ? pretty : body.text}
        </pre>
      ) : (
        <div className="network-body__state">
          <strong>{loading ? t('browser.network.detail.loadingBody') : states[body.state]}</strong>
          <p>
            {(body.reason ? bodyMessage(body.reason) : '') ||
              (body.state === 'binary'
                ? t('browser.network.detail.bodyHintBinary')
                : body.state === 'pending'
                  ? t('browser.network.detail.bodyHintPending')
                  : body.state === 'empty'
                    ? t('browser.network.detail.bodyHintEmpty')
                    : t('browser.network.detail.bodyHintUnavailable'))}
          </p>
          {body.state === 'pending' || body.state === 'unavailable' ? (
            <button type="button" className="btn" disabled={loading} onClick={onRetry}>
              {t('browser.network.detail.retryBody', { name })}
            </button>
          ) : null}
        </div>
      )}
      {body.hasMore || body.truncated ? (
        <div className="network-body__continuation">
          <span>
            {body.hasMore
              ? t('browser.network.detail.readChars', {
                  returned: formatInteger(body.returnedChars),
                  total: body.totalChars === undefined ? '' : ` / ${formatInteger(body.totalChars)}`
                })
              : t('browser.network.detail.bodyIncomplete')}
            {body.truncated ? t('browser.network.detail.bodyTruncated') : ''}
          </span>
          {body.hasMore ? (
            <button
              type="button"
              className="btn"
              aria-label={t('browser.network.detail.loadMoreAria', { name })}
              disabled={loading}
              onClick={onLoadMore}
            >
              {loading ? t('browser.common.loadingEllipsis') : t('browser.network.detail.loadMore')}
            </button>
          ) : null}
        </div>
      ) : null}
    </section>
  )
}

function Timing({ detail }: { detail: BrowserNetworkDetail }): JSX.Element {
  const t = useT()
  const phases: Array<[string, string, string]> = [
    [t('browser.network.detail.timingProxy'), 'proxyStart', 'proxyEnd'],
    [t('browser.network.detail.timingDns'), 'dnsStart', 'dnsEnd'],
    [t('browser.network.detail.timingConnect'), 'connectStart', 'connectEnd'],
    [t('browser.network.detail.timingTls'), 'sslStart', 'sslEnd'],
    [t('browser.network.detail.timingSend'), 'sendStart', 'sendEnd'],
    [t('browser.network.detail.timingWait'), 'sendEnd', 'receiveHeadersStart'],
    [t('browser.network.detail.timingReceiveHeaders'), 'receiveHeadersStart', 'receiveHeadersEnd']
  ]
  const rows = phases.flatMap(([name, start, end]) => {
    const from = detail.timing[start]
    const to = detail.timing[end]
    return typeof from === 'number' && typeof to === 'number' && from >= 0 && to >= from
      ? [{ name, start: from, duration: to - from }]
      : []
  })
  const total = Math.max(
    detail.entry.durationMs ?? 0,
    ...rows.map((row) => row.start + row.duration),
    1
  )
  return (
    <section className="network-detail-section">
      <h4>
        {t('browser.network.detail.timingHeading')}<span>{networkDuration(detail.entry.durationMs)}</span>
      </h4>
      {rows.length ? (
        <div className="network-timing">
          {rows.map((row) => (
            <div className="network-timing__row" key={row.name}>
              <span>{row.name}</span>
              <div className="network-timing__track">
                <span
                  style={{
                    marginLeft: `${(row.start / total) * 100}%`,
                    width: `${Math.max(0.5, (row.duration / total) * 100)}%`
                  }}
                />
              </div>
              <span>{networkDuration(row.duration)}</span>
            </div>
          ))}
        </div>
      ) : (
        <p className="network-muted">{t('browser.network.detail.timingUnavailable')}</p>
      )}
      <p className="network-muted">{t('browser.network.detail.timingFootnote')}</p>
    </section>
  )
}

export function NetworkRequestDetails({
  tabId,
  requestId,
  entry,
  refreshRevision,
  onSelect,
  onClose
}: {
  tabId: string
  requestId: string
  entry?: BrowserNetworkEntry
  refreshRevision: number
  onSelect: (id: string) => void
  onClose: () => void
}): JSX.Element {
  const t = useT()
  const [detail, setDetail] = useState<BrowserNetworkDetail | null>(null)
  const [active, setActive] = useState<DetailTab>('overview')
  const [error, setError] = useState('')
  const [loading, setLoading] = useState({ request: false, response: false })
  const mounted = useRef(false)
  const sequence = useRef({ request: 0, response: 0 })
  const manualReading = useRef({ request: false, response: false })
  const prefix = useId()
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  useEffect(() => {
    let alive = true
    let complete = false
    let reading = false
    const read = async (): Promise<void> => {
      if (reading || complete || manualReading.current.response) return
      reading = true
      const generation = ++sequence.current.response
      try {
        const next = await window.aether.browser.networkRequest(tabId, requestId, {
          bodyTarget: 'response',
          bodyLimit: BODY_LIMIT
        })
        if (!alive || generation !== sequence.current.response) return
        complete = next.entry.finished === true
        setDetail((previous) => ({
          ...next,
          request: {
            ...next.request,
            body: preserveBody(previous?.request.body, next.request.body)
          },
          response: {
            ...next.response,
            body: preserveBody(previous?.response.body, next.response.body)
          }
        }))
        setError('')
      } catch (reason) {
        if (alive && generation === sequence.current.response) setError(String(reason))
      } finally {
        reading = false
      }
    }
    void read()
    const timer = window.setInterval(() => void read(), 1500)
    return () => {
      alive = false
      window.clearInterval(timer)
    }
  }, [tabId, requestId, entry?.finished, entry?.status, refreshRevision])
  const readBody = async (target: BodyTarget, append = false): Promise<void> => {
    if (manualReading.current[target]) return
    const previousBody = detail?.[target].body
    const offset = append ? previousBody?.nextOffset : 0
    if (append && offset === undefined) return
    const generation = ++sequence.current[target]
    manualReading.current[target] = true
    setLoading((value) => ({ ...value, [target]: true }))
    try {
      const next = await window.aether.browser.networkRequest(tabId, requestId, {
        bodyTarget: target,
        bodyOffset: offset,
        bodyLimit: BODY_LIMIT
      })
      if (!mounted.current || generation !== sequence.current[target]) return
      setDetail((previous) => {
        const before = previous?.[target].body
        const page = next[target].body
        const body =
          append &&
          before?.state === 'available' &&
          page.state === 'available' &&
          page.offset === before.returnedChars
            ? {
                ...page,
                offset: 0,
                text: (before.text ?? '') + (page.text ?? ''),
                returnedChars: before.returnedChars + page.returnedChars,
                redacted: before.redacted || page.redacted
              }
            : page
        return {
          ...next,
          request: {
            ...next.request,
            body:
              target === 'request' ? body : preserveBody(previous?.request.body, next.request.body)
          },
          response: {
            ...next.response,
            body:
              target === 'response'
                ? body
                : preserveBody(previous?.response.body, next.response.body)
          }
        }
      })
      setError('')
    } catch (reason) {
      if (mounted.current && generation === sequence.current[target]) setError(String(reason))
    } finally {
      manualReading.current[target] = false
      if (mounted.current && generation === sequence.current[target])
        setLoading((value) => ({ ...value, [target]: false }))
    }
  }
  const selectTab = (value: DetailTab): void => {
    setActive(value)
    if (value === 'payload' && detail?.request.body.state === 'unavailable')
      void readBody('request')
  }
  return (
    <section className="network-detail" aria-label={t('browser.network.detail.panelAria')}>
      <div className="network-detail__tabs" data-scroll-axis="x" role="tablist" aria-label={t('browser.network.detail.tablistAria')}>
        {TABS.map((item, index) => (
          <button
            key={item.id}
            type="button"
            id={`${prefix}-${item.id}`}
            role="tab"
            aria-controls={`${prefix}-panel`}
            aria-selected={active === item.id}
            tabIndex={active === item.id ? 0 : -1}
            className={active === item.id ? 'is-active' : ''}
            onClick={() => selectTab(item.id)}
            onKeyDown={(event) => {
              const target =
                event.key === 'ArrowRight'
                  ? (index + 1) % TABS.length
                  : event.key === 'ArrowLeft'
                    ? (index - 1 + TABS.length) % TABS.length
                    : event.key === 'Home'
                      ? 0
                      : event.key === 'End'
                        ? TABS.length - 1
                        : -1
              if (target < 0) return
              event.preventDefault()
              selectTab(TABS[target].id)
              document.getElementById(`${prefix}-${TABS[target].id}`)?.focus()
            }}
          >
            {item.labelKey ? t(item.labelKey) : item.label}
          </button>
        ))}
        <div className="browser-spacer" />
        <button
          type="button"
          className="browser-tool"
          aria-label={t('browser.network.detail.close')}
          title={t('browser.network.detail.close')}
          onClick={onClose}
        >
          <Icon name="close" size={14} />
        </button>
      </div>
      <div
        className="network-detail__content"
        id={`${prefix}-panel`}
        role="tabpanel"
        aria-labelledby={`${prefix}-${active}`}
        tabIndex={0}
      >
        {error ? (
          <p className="network-message is-error" role="alert">
            <ErrorText message={error} />
          </p>
        ) : null}
        {!detail ? (
          <p className="network-empty">{error ? t('browser.network.detail.loadFailed') : t('browser.network.detail.loading')}</p>
        ) : (
          <>
            {detail.entry.error ? (
              <p className="network-message is-error"><ErrorText message={detail.entry.error} /></p>
            ) : null}
            {detail.warnings.length ? (
              <div className="network-message">
                {detail.warnings.map((warning, index) => (
                  <p key={index}>{bodyMessage(warning)}</p>
                ))}
              </div>
            ) : null}
            {active === 'overview' ? (
              <section className="network-detail-section">
                <h4>{t('browser.network.detail.infoHeading')}</h4>
                <dl className="network-overview">
                  <dt>{t('browser.network.detail.fullUrl')}</dt>
                  <dd>{detail.entry.url}</dd>
                  <dt>{t('browser.network.detail.method')}</dt>
                  <dd>{detail.entry.method}</dd>
                  <dt>{t('browser.network.detail.status')}</dt>
                  <dd>
                    {networkStatus(detail.entry)} {detail.response.statusText}
                  </dd>
                  <dt>{t('browser.network.detail.resourceType')}</dt>
                  <dd>{detail.entry.resourceType ?? '—'}</dd>
                  <dt>{t('browser.network.detail.contentType')}</dt>
                  <dd>{detail.response.mimeType || detail.entry.mimeType || '—'}</dd>
                  <dt>{t('browser.network.detail.protocol')}</dt>
                  <dd>{detail.response.protocol || '—'}</dd>
                  <dt>{t('browser.network.detail.remoteAddress')}</dt>
                  <dd>
                    {detail.response.remoteIPAddress
                      ? `${detail.response.remoteIPAddress}${detail.response.remotePort ? `:${detail.response.remotePort}` : ''}`
                      : '—'}
                  </dd>
                  <dt>{t('browser.network.detail.transferredSize')}</dt>
                  <dd>{networkSize(detail.entry.transferredBytes)}</dd>
                  <dt>{t('browser.network.detail.totalDuration')}</dt>
                  <dd>{networkDuration(detail.entry.durationMs)}</dd>
                  <dt>{t('browser.network.detail.source')}</dt>
                  <dd>
                    {detail.response.fromServiceWorker
                      ? 'Service Worker'
                      : detail.response.fromDiskCache
                        ? t('browser.network.detail.sourceDiskCache')
                        : t('browser.network.detail.sourceNetwork')}
                  </dd>
                  <dt>{t('browser.network.detail.requestTime')}</dt>
                  <dd>{formatDateTime(detail.entry.timestamp)}</dd>
                </dl>
                {detail.previousRequestId || detail.nextRequestId ? (
                  <div className="network-redirects">
                    {detail.previousRequestId ? (
                      <button
                        type="button"
                        className="btn"
                        onClick={() => onSelect(detail.previousRequestId!)}
                      >
                        {t('browser.network.detail.prevRedirect')}
                      </button>
                    ) : null}
                    {detail.nextRequestId ? (
                      <button
                        type="button"
                        className="btn"
                        onClick={() => onSelect(detail.nextRequestId!)}
                      >
                        {t('browser.network.detail.nextRedirect')}
                      </button>
                    ) : null}
                  </div>
                ) : null}
              </section>
            ) : null}
            {active === 'headers' ? (
              <>
                <HeaderTable
                  title={t('browser.network.detail.generalInfo')}
                  rows={[
                    { name: 'Request URL', value: detail.entry.url },
                    { name: 'Request Method', value: detail.entry.method },
                    {
                      name: 'Status Code',
                      value: `${networkStatus(detail.entry)} ${detail.response.statusText ?? ''}`
                    }
                  ]}
                />
                <HeaderTable
                  title={t('browser.network.detail.responseHeaders')}
                  rows={detail.response.headers}
                  empty={t('browser.network.detail.emptyResponseHeaders')}
                />
                <HeaderTable
                  title={t('browser.network.detail.requestHeaders')}
                  rows={detail.request.headers}
                  empty={t('browser.network.detail.emptyRequestHeaders')}
                />
              </>
            ) : null}
            {active === 'payload' ? (
              <>
                <HeaderTable
                  title={t('browser.network.detail.queryParams')}
                  rows={detail.request.query}
                  empty={t('browser.network.detail.emptyQueryParams')}
                />
                <section className="network-detail-section">
                  <h4>{t('browser.network.detail.requestPayload')}</h4>
                  <BodyView
                    body={detail.request.body}
                    target="request"
                    loading={loading.request}
                    onLoadMore={() => void readBody('request', true)}
                    onRetry={() => void readBody('request')}
                  />
                </section>
              </>
            ) : null}
            {active === 'response' ? (
              <BodyView
                body={detail.response.body}
                target="response"
                loading={loading.response}
                onLoadMore={() => void readBody('response', true)}
                onRetry={() => void readBody('response')}
              />
            ) : null}
            {active === 'initiator' ? (
              <section className="network-detail-section">
                <h4>{t('browser.network.detail.initiatorHeading')}</h4>
                {detail.initiator ? (
                  <>
                    <dl className="network-overview">
                      <dt>{t('browser.network.detail.initiatorType')}</dt>
                      <dd>{detail.initiator.type}</dd>
                      {detail.initiator.url ? (
                        <>
                          <dt>{t('browser.network.detail.initiatorSource')}</dt>
                          <dd>
                            {detail.initiator.url}
                            {detail.initiator.lineNumber !== undefined
                              ? `:${detail.initiator.lineNumber + 1}`
                              : ''}
                          </dd>
                        </>
                      ) : null}
                    </dl>
                    {detail.initiator.stack?.length ? (
                      <ol className="network-stack">
                        {detail.initiator.stack.map((frame, index) => (
                          <li key={index}>
                            <strong>{frame.functionName || t('browser.network.detail.anonymousFn')}</strong>
                            <span>
                              {frame.url}:{frame.lineNumber + 1}:{frame.columnNumber + 1}
                            </span>
                          </li>
                        ))}
                      </ol>
                    ) : (
                      <p className="network-muted">{t('browser.network.detail.emptyStack')}</p>
                    )}
                  </>
                ) : (
                  <p className="network-muted">{t('browser.network.detail.emptyInitiator')}</p>
                )}
              </section>
            ) : null}
            {active === 'timing' ? <Timing detail={detail} /> : null}
            {active === 'cookies' ? (
              <>
                <p className="network-muted">{t('browser.network.detail.cookiesNote')}</p>
                <HeaderTable
                  title={t('browser.network.detail.requestCookies')}
                  rows={detail.request.cookies}
                  empty={t('browser.network.detail.emptyRequestCookies')}
                />
                <HeaderTable
                  title={t('browser.network.detail.responseCookies')}
                  rows={detail.response.cookies}
                  empty={t('browser.network.detail.emptyResponseCookies')}
                />
              </>
            ) : null}
          </>
        )}
      </div>
    </section>
  )
}
