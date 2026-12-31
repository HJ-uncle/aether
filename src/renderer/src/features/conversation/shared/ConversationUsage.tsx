import { useMemo, type JSX } from 'react'
import { useT } from '@renderer/core/i18n'
import { useSecondClock } from '@renderer/core/shared-second-clock'
import { Icon } from '@renderer/ui/icons'
import { Popover } from '@renderer/ui/Popover'
import { useHoverDetail } from '@renderer/ui/useHoverDetail'
import { formatDuration, formatVisibleDuration, formatElapsedDuration, formatVisibleElapsedDuration, formatTimestamp, formatTokens, type PartialUsageComposition, type UsageComposition, type UsageDetailBreakdownItem, type UsageDetailRow } from './usage'
import { overallCacheHitRate, usagePercentage, type OverallCacheHitRate } from './usage-percentage'
import type { ChatMessage } from '@renderer/core/engine/useChat'
import { useApp } from '@renderer/core/app-context'
import { sessionExecutionDuration, sessionExecutionTiming, type SessionExecutionTiming } from './session-duration'
import './conversation-usage.css'

/** 一轮问答的累计用量（并入最后一条 AI 消息底部的过程行） */
export type TurnUsageInfo = {
  composition?: UsageComposition
  partialComposition?: PartialUsageComposition
  tokens: number
  summary: UsageDetailRow[]
  askedAt: number
  timing?: SessionExecutionTiming
  startedAt?: number
  endedAt?: number
  model?: string
  streaming: boolean
}

/**
 * 一次用户提问的累计用量（挂在「用户提问 + 其后的全部 AI 输出」整段的末尾）
 *
 * 一轮对话里 Agent 会跑很多步（思考 → 执行命令 → 再思考 …），逐步显示 token
 * 会把消息流打成碎片。这里按用户消息切分，只在该轮结尾给一个累计值。
 *
 * 除了 token，还要回答"这一轮是什么时候问的、跑了多久、用的哪个模型" ——
 * 这三项是回顾历史时最常需要的上下文，缺了就得翻设置页去猜。
 *
 * 外观与顶部会话用量一致，那它就也得能点开 —— 长得一样却有的能点有的不能点，
 * 比不能点本身更让人困惑。明细由调用方传入本轮的汇总行。
 */
const VISIBLE_USAGE_KINDS = new Set([
  'prompt_input',
  'cache_hit',
  'cache_miss',
  'completion_output',
  'subagent_summary'
])

const VISIBLE_USAGE_LABELS = new Set([
  '累计输入 Prompt',
  '缓存命中',
  '缓存未命中',
  '输出 Completion',
  '子代理（已知用量）',
  '子代理'
])

function isVisibleUsageRow(row: UsageDetailRow): boolean {
  if (row.unknown || row.subtotal) return false
  return row.kind ? VISIBLE_USAGE_KINDS.has(row.kind) : VISIBLE_USAGE_LABELS.has(row.label)
}

interface DisplayUsageRow {
  key: string
  row: UsageDetailRow
  displayLabel: string
  detailLabel: string
  indentLevel: 0 | 1 | 2
}

function breakdownItemToDisplayRow(parentLabel: string, item: UsageDetailBreakdownItem): DisplayUsageRow {
  const detailLabel = `${parentLabel} · ${item.label}`
  return {
    key: `${parentLabel}:${item.label}`,
    row: {
      label: detailLabel,
      group: item.group,
      tokens: item.tokens,
      child: true,
      ...(item.title ? { title: item.title } : {}),
      ...(item.shareOf !== undefined ? { shareOf: item.shareOf } : {})
    },
    displayLabel: item.label,
    detailLabel,
    indentLevel: item.child ? 2 : 1
  }
}

function UsageBreakdown({ summary, total }: { summary: UsageDetailRow[]; total: number }): JSX.Element {
  const t = useT()
  // Show only actual billing rows (input, cache hit, output, subagent + subagent breakdown) while keeping full accounting metadata in summary.
  const displayRows: DisplayUsageRow[] = []
  for (const rawRow of summary) {
    if (!isVisibleUsageRow(rawRow)) continue
    const isSubagentSummary = rawRow.kind === 'subagent_summary' || (!rawRow.kind && (rawRow.label === '子代理（已知用量）' || rawRow.label === t('conversation.s2.usage.subagentKnown')))
    const row = isSubagentSummary && (rawRow.label === '子代理（已知用量）' || rawRow.label === t('conversation.s2.usage.subagentKnown')) ? { ...rawRow, label: t('conversation.s1.usage.subagent') } : rawRow
    displayRows.push({
      key: row.kind ?? row.label,
      row,
      displayLabel: row.label,
      detailLabel: row.label,
      indentLevel: row.child ? 1 : 0
    })
    if (row.breakdown?.length) {
      for (const item of row.breakdown) {
        displayRows.push(breakdownItemToDisplayRow(row.label, item))
      }
    }
  }
  return (
    <div className="usage-detail usage-detail--percentages">
      {displayRows.map(item => (
        <UsageBreakdownRow key={item.key} item={item} total={total} summary={summary} />
      ))}
    </div>
  )
}

function UsageBreakdownRow({ item, total, summary }: { item: DisplayUsageRow; total: number; summary: UsageDetailRow[] }): JSX.Element {
  const t = useT()
  const { row, displayLabel, detailLabel, indentLevel } = item
  const percentage = usagePercentage(row, total, summary)
  const tokensKnown = Number.isFinite(row.tokens) && row.tokens >= 0 && !row.unknown
  const displayBasisLabel = (percentage.basisLabel === '已知总用量' || percentage.basisLabel === t('conversation.s2.usage.knownTotalUsage')) ? t('conversation.s1.usage.currentDisplayedUsage') : percentage.basisLabel
  const { triggerProps, tooltip } = useHoverDetail<HTMLDivElement>({
    enabled: true,
    placement: 'side',
    sideAnchor: '.popover__panel',
    label: t('conversation.s1.usage.detailTooltipLabel', { label: detailLabel }),
    content: <div className="usage-detail-tip">
      <div className="usage-detail-tip__label">{detailLabel}</div>
      <div className="usage-detail-tip__amount">{tokensKnown ? <>{row.tokens.toLocaleString('en-US')} <span>{t('conversation.s1.usage.tokenUnit')}</span></> : t('conversation.s1.usage.unreported')}</div>
      {percentage.reason ? <p className="usage-detail-tip__note">{percentage.reason}</p> : <>
        <div className="usage-detail-tip__ratio">{t('conversation.s1.usage.shareOf', { basis: displayBasisLabel })} <strong>{percentage.value}</strong></div>
        <div className="usage-detail-tip__base">{t('conversation.s1.usage.basisTokens', { tokens: percentage.basisTokens?.toLocaleString('en-US') ?? '' })}</div>
      </>}
      {row.breakdown?.length ? (
        <div className="usage-detail-tip__breakdown">
          {row.breakdown.map(entry => (
            <div key={entry.label} className={`usage-detail-tip__item${entry.child ? ' usage-detail-tip__item--child' : ''}${entry.group === 'cache' ? ' usage-detail-tip__item--cache' : ''}`}>
              <span aria-hidden="true" className={`usage-detail__bar usage-detail__bar--${entry.group}`} />
              <span className="usage-detail-tip__item-label">{entry.label}</span>
              <span className="usage-detail-tip__item-value">{entry.tokens.toLocaleString('en-US')} {t('conversation.s1.usage.tokenUnit')}</span>
            </div>
          ))}
        </div>
      ) : null}
      {row.title ? <p className="usage-detail-tip__note">{row.title}</p> : null}
    </div>
  })
  const indentClass = indentLevel === 2
    ? ' usage-detail__row--child usage-detail__row--nested'
    : indentLevel === 1
      ? ' usage-detail__row--child'
      : ''
  const formattedTokens = tokensKnown ? formatTokens(row.tokens) : '—'
  return <>
    <div {...triggerProps} tabIndex={0} role="group" aria-label={tokensKnown ? t('conversation.s1.usage.rowAriaWithTokens', { label: detailLabel, tokens: formattedTokens, percentage: percentage.value }) : t('conversation.s1.usage.rowAriaNoTokens', { label: detailLabel, percentage: percentage.value })}
      className={`usage-detail__row usage-detail__row--interactive${indentClass}${row.group === 'cache' ? ' usage-detail__row--cache' : ''}${row.subtotal ? ' usage-detail__row--subtotal' : ''}`}>
      {row.subtotal ? null : <span aria-hidden="true" className={`usage-detail__bar usage-detail__bar--${row.group}`} />}
      <span className="usage-detail__label">{displayLabel}</span>
      <span className="usage-detail__metrics">
        {/* 数值在前、百分比胶囊靠行尾：两列各自对齐，扫读时先看绝对量再看占比。 */}
        <span className="usage-detail__tokens">{formattedTokens}</span>
        <span className="usage-detail__value usage-detail__percent">{percentage.value}</span>
      </span>
    </div>
    {tooltip}
  </>
}

export function TurnUsage({
  composition,
  partialComposition,
  tokens,
  summary,
  askedAt,
  timing,
  startedAt,
  endedAt,
  model,
  streaming,
  compact = false
}: TurnUsageInfo & { compact?: boolean }): JSX.Element | null {
  const t = useT()
  const { settings } = useApp()
  const now = useSecondClock(streaming)

  const end = streaming ? now : endedAt
  const elapsed = timing && sessionExecutionDuration(timing, now)
  if (!settings.showConversationUsage) {
    const duration = timing ? formatVisibleElapsedDuration(elapsed) : formatVisibleDuration(startedAt, end)
    if (!duration) return null
    return (
      <div className="turn-usage turn-usage--duration-only" aria-label={t('conversation.s1.usage.turnDurationAria', { duration })} title={t('conversation.s1.usage.turnDurationTitle')}>
        <Icon name="clock-outline" size={13} className="turn-usage__duration-icon" aria-hidden="true" />
        <span className="turn-usage__duration-value">{duration}</span>
      </div>
    )
  }

  const duration = timing ? formatElapsedDuration(elapsed) : formatDuration(startedAt, end)
  const stamp = formatTimestamp(askedAt)
  const hasTotal = tokens > 0
  const hasFooterValue = hasTotal || duration !== null
  const hasBreakdownValue = summary.some(row => isVisibleUsageRow(row) &&
    (row.tokens > 0 || row.breakdown?.some(item => item.tokens > 0)))
  if (!hasFooterValue && !hasBreakdownValue) return null

  const meter = composition
    ? { input: composition.input, hit: composition.hit, output: tokens - composition.input, total: tokens, partial: false }
    : partialComposition
      ? {
          input: partialComposition.input,
          hit: partialComposition.hit,
          output: partialComposition.output,
          total: partialComposition.input + partialComposition.output,
          partial: true
        }
      : undefined
  const meterTipParts = !compact && meter
    ? meter.partial && partialComposition
      ? [
          t('conversation.s1.usage.turnCompositionPartial', {
            total: formatTokens(meter.total),
            hit: formatTokens(meter.hit),
            miss: formatTokens(meter.input - meter.hit),
            output: formatTokens(meter.output)
          }),
          partialComposition.missingSubagents > 0
            ? t('conversation.s1.usage.turnCompositionPartialMissingSubagents', { count: partialComposition.missingSubagents })
            : undefined,
          partialComposition.excludedSubagentTokens > 0
            ? t('conversation.s1.usage.turnCompositionPartialExcluded', { tokens: formatTokens(partialComposition.excludedSubagentTokens) })
            : undefined,
          partialComposition.incompleteParent
            ? t('conversation.s1.usage.turnCompositionPartialIncompleteParent')
            : undefined
        ].filter((part): part is string => Boolean(part))
      : [t('conversation.s1.usage.turnComposition', {
          hit: formatTokens(meter.hit), miss: formatTokens(meter.input - meter.hit),
          output: formatTokens(meter.output)
        })]
    : undefined
  const meterTip = meterTipParts?.length ? meterTipParts.join(' · ') : undefined

  return (
    <Popover
      className={compact ? 'turn-usage turn-usage--compact' : 'turn-usage'}
      label={t('conversation.s1.usage.turnPopoverLabel')}
      // 向上弹：每轮用量贴在消息流末尾，向下弹会盖住即将输入的区域
      placement="up"
      align="start"
      width={320}
      trigger={({ open }) => (
        <button
          type="button"
          className={`turn-usage__trigger${open ? ' is-open' : ''}`}
          aria-label={t('conversation.s1.usage.turnTriggerTooltip')}
          aria-description={meterTip}
          aria-expanded={open}
          data-tooltip={open ? undefined : t('conversation.s1.usage.turnTriggerTooltip')}
        >
          <Icon name="usage-meter" size={16} />
          {!compact && <span className="turn-usage__text">
            {hasTotal ? (
              <span className="turn-usage__tokens">
                <span className="turn-usage__value">{formatTokens(tokens)}</span>
                <span className="turn-usage__unit">{t('conversation.s1.usage.tokenUnit')}</span>
                {meter && (
                  <span
                    className={`turn-usage__meter${meter.partial ? ' turn-usage__meter--partial' : ''}`}
                    data-tooltip={open ? undefined : meterTip}
                  >
                    <span className="turn-usage__input" style={{ width: `${meter.input / meter.total * 100}%` }}>
                      <span className="turn-usage__hit" style={{ width: `${meter.hit / meter.input * 100}%` }} />
                    </span>
                  </span>
                )}
              </span>
            ) : null}
            {duration ? <span className="turn-usage__time" data-tooltip={open ? undefined : t('conversation.s1.usage.taskDuration')}>{duration}</span> : null}
            {!hasFooterValue ? <span>{t('conversation.s1.usage.qaUsage')}</span> : null}
          </span>}
        </button>
      )}
    >
      <div className="usage-popover__head">
        <span className="usage-popover__title">{t('conversation.s1.usage.thisTurnTitle')}</span>
        {stamp ? <span className="usage-popover__meta">{stamp}</span> : null}
      </div>
      <div className="usage-popover__total">
        {hasTotal ? <>
          <span className="usage-popover__total-value" data-tooltip={`${tokens.toLocaleString('en-US')} ${t('conversation.s1.usage.tokenUnit')}`}>{formatTokens(tokens)}</span>
          <span className="usage-popover__total-unit">{t('conversation.s1.usage.tokenUnit')}</span>
        </> : <span className="usage-popover__total-unit">{t('conversation.s1.usage.totalTokensUnreported')}</span>}
        {duration ? <span className="usage-popover__meta">{t('conversation.s1.usage.durationShort', { duration })}</span> : null}
      </div>
      <div className="usage-detail usage-detail--meta">
        {model ? (
          <div className="usage-detail__row usage-detail__row--model">
            <Icon name="model" size={16} className="usage-detail__icon" />
            <span className="usage-detail__label">{t('conversation.s1.usage.modelLabel')}</span>
            <span className="usage-detail__value">{model}</span>
          </div>
        ) : null}
        {stamp ? (
          <div className="usage-detail__row">
            <Icon name="clock-outline" size={16} className="usage-detail__icon" />
            <span className="usage-detail__label">{t('conversation.s1.usage.conversationTime')}</span>
            <span className="usage-detail__value">{stamp}</span>
          </div>
        ) : null}
        {duration ? (
          <div className="usage-detail__row">
            <Icon name="sync" size={16} className="usage-detail__icon" />
            <span className="usage-detail__label">{t('conversation.s1.usage.taskDuration')}</span>
            <span className="usage-detail__value">{duration}</span>
          </div>
        ) : null}
      </div>
      {summary.some(isVisibleUsageRow) ? <UsageBreakdown summary={summary} total={tokens} /> : null}
    </Popover>
  )
}

function OverallCacheHitBadge({ rate }: { rate: OverallCacheHitRate }): JSX.Element {
  const t = useT()
  const { triggerProps, tooltip } = useHoverDetail<HTMLDivElement>({
    enabled: true,
    placement: 'side',
    sideAnchor: '.popover__panel',
    label: t('conversation.s1.usage.cacheHitDetailsAria'),
    content: <div className="usage-detail-tip">
      <div className="usage-detail-tip__label">{t('conversation.s1.usage.overallCacheHitRate')}</div>
      <div className="usage-detail-tip__amount">{rate.value}</div>
      <div className="usage-detail-tip__ratio">
        {t('conversation.s1.usage.hitPrefix')} <strong>{rate.hitTokens.toLocaleString('en-US')}</strong> <span>{t('conversation.s1.usage.tokenUnit')}</span>
      </div>
      <div className="usage-detail-tip__base">
        {t('conversation.s1.usage.totalInputTokens', { tokens: rate.inputTokens.toLocaleString('en-US') })}
      </div>
      {rate.hasSubagent ? (
        <div className="usage-detail-tip__breakdown">
          <div className="usage-detail-tip__item usage-detail-tip__item--cache">
            <span aria-hidden="true" className="usage-detail__bar usage-detail__bar--cache" />
            <span className="usage-detail-tip__item-label">{t('conversation.s1.usage.mainAgent')}</span>
            <span className="usage-detail-tip__item-value">
              {formatTokens(rate.mainHitTokens)} / {formatTokens(rate.mainInputTokens)}
            </span>
          </div>
          <div className="usage-detail-tip__item">
            <span aria-hidden="true" className="usage-detail__bar usage-detail__bar--subagent" />
            <span className="usage-detail-tip__item-label">{t('conversation.s1.usage.subagent')}</span>
            <span className="usage-detail-tip__item-value">
              {formatTokens(rate.subagentHitTokens)} / {formatTokens(rate.subagentInputTokens)}
            </span>
          </div>
        </div>
      ) : null}
      <p className="usage-detail-tip__note">
        {rate.hasSubagent ? t('conversation.s1.usage.cacheRateWithSubagentNote') : t('conversation.s1.usage.cacheRateMainOnlyNote')}
      </p>
    </div>
  })
  return <>
    <div
      {...triggerProps}
      tabIndex={0}
      role="group"
      aria-label={t('conversation.s1.usage.cacheHitAria', { value: rate.value, hit: formatTokens(rate.hitTokens), input: formatTokens(rate.inputTokens) })}
      className="usage-popover__cache-rate"
    >
      <span className="usage-popover__cache-rate-label">{t('conversation.s1.usage.cacheHitShort')}</span>
      <span className="usage-popover__cache-rate-value">{rate.value}</span>
    </div>
    {tooltip}
  </>
}

/**
 * 页脚会话用量仪表
 *
 * 只统计整条会话的累计值 —— 会话可能先后用到多个模型，因此不显示模型名，
 * 时间仅累计已加载轮次的执行区间，不能用首尾跨度推算，避免计入轮间空闲。
 * 触发区用胶囊按钮，明细走锚定在按钮上方的浮层，
 * 符合 macOS 里「状态项 → 向上弹出 popover」的惯例。
 */
export function UsageMeter({
  total,
  rounds,
  summary,
  messages,
  subagent = false,
  partial = false
}: {
  total: number
  rounds: number
  summary: UsageDetailRow[]
  messages: readonly ChatMessage[]
  subagent?: boolean
  partial?: boolean
}): JSX.Element | null {
  const t = useT()
  const { settings } = useApp()
  const timing = useMemo(() => sessionExecutionTiming(messages), [messages])
  const active = timing.intervals.some(interval => interval.end === undefined)
  const clockNow = useSecondClock(active && settings.showConversationUsage)
  const now = active ? clockNow : Date.now()

  const duration = settings.showConversationUsage
    ? formatElapsedDuration(sessionExecutionDuration(timing, now))
    : formatVisibleElapsedDuration(sessionExecutionDuration(timing, now))
  const durationTitle = timing.incomplete
    ? t('conversation.s1.usage.durationTitleIncomplete')
    : t('conversation.s1.usage.durationTitle')

  const cacheHitRate = useMemo(() => overallCacheHitRate(summary), [summary])

  if (!settings.showConversationUsage) return null
  const title = subagent
    ? partial ? t('conversation.s2.usage.subagentKnownUsage') : t('conversation.s2.usage.subagentUsage')
    : t('conversation.s1.usage.sessionTitle')
  const triggerLabel = subagent ? title : t('conversation.s1.usage.sessionTriggerTooltip')
  const displayTotal = `${partial ? '≥' : ''}${formatTokens(total)}`

  return (
    <Popover
      className="usage-meter"
      label={subagent ? title : t('conversation.s1.usage.sessionPopoverLabel')}
      placement="down"
      align="end"
      width={320}
      trigger={({ open }) => (
        <button
          type="button"
          className={`usage-meter__trigger${open ? ' is-open' : ''}`}
          aria-label={triggerLabel}
          aria-expanded={open}
          data-tooltip={open ? undefined : triggerLabel}
        >
          <Icon name="usage-meter" size={16} />
          <span className="usage-meter__tokens">{displayTotal}</span>
          <span className="usage-meter__unit">{t('conversation.s1.usage.tokenUnit')}</span>
          {duration ? <span className="usage-meter__time" data-tooltip={open ? undefined : durationTitle}>{timing.incomplete ? '≥' : ''}{duration}</span> : null}
        </button>
      )}
    >
      <div className="usage-popover__head">
        <span className="usage-popover__title">{title}</span>
        <span className="usage-popover__meta" data-tooltip={durationTitle}>
          {duration
            ? t('conversation.s1.usage.loadedRoundsWithDuration', { rounds, duration: `${timing.incomplete ? '≥' : ''}${duration}` })
            : t('conversation.s1.usage.loadedRounds', { rounds })}
        </span>
      </div>
      <div className="usage-popover__total">
        <span className="usage-popover__total-value" data-tooltip={`${partial ? '≥' : ''}${total.toLocaleString('en-US')} ${t('conversation.s1.usage.tokenUnit')}`}>{displayTotal}</span>
        <span className="usage-popover__total-unit">{t('conversation.s1.usage.tokenUnit')}</span>
        {cacheHitRate ? <OverallCacheHitBadge rate={cacheHitRate} /> : null}
      </div>
      <UsageBreakdown summary={summary} total={total} />
    </Popover>
  )
}

