import { useEffect, useId, useMemo, useRef, useState, type JSX } from 'react'
import { APPROVE_NPM_BUILD, type PendingInteraction } from '@renderer/core/engine/pending'
import { useModels } from '@renderer/core/engine/model-store'
import { getGuardianConfig, updateGuardianConfig } from '@renderer/core/engine/security'
import { getI18nState, useT } from '@renderer/core/i18n'
import { Icon } from '@renderer/ui/icons'
import { FileGlyph } from '../explorer/FileGlyph'
import {
  permissionPresentation,
  type PermissionField,
  type PermissionSection,
  type PermissionValueNode
} from './permission-presentation'
import {
  dismissGuardianEnableNudge,
  observeGuardianPendingReview,
  recordManualPermissionApproval,
  resetGuardianStreak,
  shouldShowGuardianEnableNudge
} from './guardian-streak'

let cachedGuardianProbe: { enabled: boolean; checkedAt: number } | null = null
const GUARDIAN_PROBE_TTL_MS = 30_000
import { groupAgentTools } from '../agents/agent-tool-groups'
import { usePendingCardBodySpace } from './usePendingCardBodySpace'
import { isCommandExecutionTool } from './tool-permission-presentation'
import './permission-card.css'

interface Props {
  pending: PendingInteraction
  blocked: boolean
  submitting: 'reply' | 'full-access' | null
  onReply: (values: string[], fullAccess?: boolean) => void
  sessionId?: string
  allowFullAccess?: boolean
  allowAutomaticWait?: boolean
  docked?: boolean
}

// Protocol regexes matching fixed Chinese engine safety messages.
const GENERIC_SAFETY_FALLBACK = /^安全策略拦截了.+，是否允许执行？$/u

function stripTrailingTarget(text: string, target: string, allowShort: boolean): string | null {
  if (text === target) return ''
  if (target.length < 6 && !allowShort) return null
  const index = text.indexOf(target)
  if (index === -1) return null
  if (target.length < 6 && index > 0 && !/[\s：:]$/u.test(text.slice(0, index))) return null
  const suffix = text.slice(index + target.length).trim()
  if (suffix) return null
  return text.slice(0, index).replace(/[\s：:]+$/u, '').trim()
}

function compactDockedReason(
  reason: string | undefined,
  commands: readonly PermissionSection[],
  fields: readonly PermissionField[],
  hasCommandArgs: boolean,
  dedupFieldLabels: ReadonlySet<string>
): string | undefined {
  const text = reason?.trim()
  if (!text || GENERIC_SAFETY_FALLBACK.test(text)) return undefined
  for (const section of commands) {
    const command = section.text?.trim()
    if (!command) continue
    const stripped = stripTrailingTarget(text, command, !hasCommandArgs)
    if (stripped !== null) return stripped || undefined
  }
  for (const field of fields) {
    if (!dedupFieldLabels.has(field.label) || field.previous !== undefined) continue
    const target = field.value.trim()
    if (!target) continue
    const stripped = stripTrailingTarget(text, target, false)
    if (stripped !== null) return stripped || undefined
  }
  return text
}

function sourceChangeBlockerText(
  blockers: NonNullable<NonNullable<PendingInteraction['sourceChange']>['wait']>['blockers'],
  translate: ReturnType<typeof useT>
): string {
  if (!blockers.length) return translate('interactions.permission.blocker.current')
  if (blockers.some((item) => item.kind === 'command')) {
    return blockers.length > 1
      ? translate('interactions.permission.blocker.tasks', { count: blockers.length })
      : translate('interactions.permission.blocker.otherCommand')
  }
  return blockers.length > 1
    ? translate('interactions.permission.blocker.sessions', { count: blockers.length })
    : translate('interactions.permission.blocker.otherSession')
}

function dockedSourceChangeOptionTitle(description: string | undefined): string | undefined {
  if (!description) return undefined
  return description.replace(/；仅在引擎明确提供此选项时可用。?$/u, '。')
}

interface DetailPage {
  id: string
  label: string
  count?: number
  sections: PermissionSection[]
}

function ToolList({ entries }: { entries: Array<{ id: string; label: string }> }): JSX.Element {
  return (
    <div className="work-permission__tool-groups">
      {groupAgentTools(entries).map((group) => (
        <section className="work-permission__tool-group" key={group.id}>
          <h5>
            {group.label}
            <span>{group.options.length}</span>
          </h5>
          <ul>
            {group.options.map((tool, index) => (
              <li key={tool.id + index} title={tool.id}>
                {tool.label}
              </li>
            ))}
          </ul>
        </section>
      ))}
    </div>
  )
}

function ValueTree({
  nodes,
  depth = 0
}: {
  nodes: PermissionValueNode[]
  depth?: number
}): JSX.Element {
  const t = useT()
  return (
    <dl className="work-permission__value-tree">
      {nodes.map((node, index) => (
        <div key={node.label + index}>
          {node.children ? (
            <>
              <dt className="work-permission__tree-label">{node.label}</dt>
              <dd>
                <details className="work-permission__disclosure" open={depth === 0}>
                  <summary>
                    <span>{t('interactions.permission.itemCount', { count: node.children.length })}</span>
                    <Icon name="chevron-right" size={12} />
                  </summary>
                  {node.children.length ? (
                    <ValueTree nodes={node.children} depth={depth + 1} />
                  ) : (
                    <span>{t('interactions.common.none')}</span>
                  )}
                </details>
              </dd>
            </>
          ) : (
            <>
              <dt>{node.label}</dt>
              <dd>{node.value === '' ? t('interactions.common.empty') : node.value}</dd>
            </>
          )}
        </div>
      ))}
    </dl>
  )
}

function DetailContent({ section }: { section: PermissionSection }): JSX.Element {
  const t = useT()
  return (
    <div className="work-permission__detail-content" data-section={section.id}>
      {section.previous !== undefined ? (
        <div className="work-permission__before">
          <h5>{t('interactions.permission.beforeChange')}</h5>
          {section.previousEntries?.length ? (
            <ToolList entries={section.previousEntries} />
          ) : section.code ? (
            <pre className="work-permission__code">{section.previous || t('interactions.permission.emptyContent')}</pre>
          ) : (
            <p>{section.previous}</p>
          )}
        </div>
      ) : null}
      {section.previous !== undefined ? <h5>{t('interactions.permission.afterChange')}</h5> : null}
      {section.text !== undefined ? (
        section.code ? (
          <pre className="work-permission__code">{section.text || t('interactions.permission.emptyContent')}</pre>
        ) : (
          <p>{section.text}</p>
        )
      ) : null}
      {section.tree ? <ValueTree nodes={section.tree} /> : null}
      {section.facts?.length ? (
        <dl className="work-permission__fields">
          {section.facts.map((field, index) => (
            <div className="work-permission__field" key={field.label + index}>
              <dt>{field.label}</dt>
              <dd>
                {field.previous !== undefined ? (
                  <span className="work-permission__previous">
                    <span>{t('interactions.permission.previousValue')}</span>
                    {field.previous}
                  </span>
                ) : null}
                <span>{field.value}</span>
              </dd>
            </div>
          ))}
        </dl>
      ) : null}
      {section.pluginTools?.length ? (
        <ul className="work-permission__plugin-tools">
          {section.pluginTools.map((tool, index) => (
            <li key={tool.name + index}>
              <h5>{tool.name}</h5>
              <p>{tool.description}</p>
              <details className="work-permission__disclosure">
                <summary>
                  <span>{t('interactions.permission.pluginParamsAndEntry')}</span>
                  <Icon name="chevron-right" size={12} />
                </summary>
                <dl className="work-permission__fields">
                  <div className="work-permission__field">
                    <dt>{t('interactions.permission.pluginEntry')}</dt>
                    <dd>{tool.entry}</dd>
                  </div>
                </dl>
                <pre className="work-permission__code" aria-label={t('interactions.permission.pluginSchemaAria', { name: tool.name })}>
                  {tool.inputSchema}
                </pre>
              </details>
            </li>
          ))}
        </ul>
      ) : null}
      {section.files?.length ? (
        <ul className="work-permission__file-list">
          {section.files.map((file) => (
            <li key={file.path}>
              <details className="work-permission__disclosure work-permission__file">
                <summary title={file.path}>
                  <FileGlyph name={file.path} size={16} />
                  <span className="work-permission__file-name">{file.path}</span>
                  <span className="work-permission__file-size">
                    {t('interactions.permission.lineCount', { count: file.content ? file.content.split(/\r\n|\r|\n/).length : 0 })}
                  </span>
                  <Icon name="chevron-right" size={12} />
                </summary>
                <pre className="work-permission__code" aria-label={t('interactions.permission.fileSourceAria', { path: file.path })}>
                  {file.content}
                </pre>
              </details>
            </li>
          ))}
        </ul>
      ) : null}
      {section.entries ? (
        <ToolList entries={section.entries} />
      ) : section.code && section.items ? (
        <ol className="work-permission__argument-list">
          {section.items.map((item, index) => (
            <li key={index}>
              <span className="work-permission__argument-index" aria-hidden="true">
                {index + 1}
              </span>
              <pre className="work-permission__code" aria-label={t('interactions.permission.argumentAria', { index: index + 1 })}>
                {item || t('interactions.permission.emptyArgument')}
              </pre>
            </li>
          ))}
        </ol>
      ) : section.items ? (
        <ul className="work-permission__resource-list">
          {section.items.map((item, index) => (
            <li key={item + index}>{item}</li>
          ))}
        </ul>
      ) : null}
    </div>
  )
}

/** One inspector panel at a time keeps both navigation and the decision within reach. */
export function PermissionCard({
  pending,
  blocked,
  submitting,
  onReply,
  sessionId,
  allowFullAccess = true,
  allowAutomaticWait = true,
  docked = false
}: Props): JSX.Element {
  const t = useT()
  const i18nRevision = getI18nState().revision
  const presentation = useMemo(() => permissionPresentation(pending), [pending, i18nRevision])
  const { models } = useModels()
  const titleId = useId(),
    panelId = useId()
  const [selectedPage, setSelectedPage] = useState<string | null>(null)
  const [detailsExpanded, setDetailsExpanded] = useState(false)
  const [pendingAction, setPendingAction] = useState<string | null>(null)
  const activeAction = submitting ? pendingAction : null
  const [guardianDisableState, setGuardianDisableState] = useState<'idle' | 'saving' | 'disabled' | 'error'>('idle')
  const [guardianEnabled, setGuardianEnabled] = useState<boolean | null>(() => {
    if (pending.guardianReview) return true
    if (cachedGuardianProbe && Date.now() - cachedGuardianProbe.checkedAt < GUARDIAN_PROBE_TTL_MS) {
      return cachedGuardianProbe.enabled
    }
    return null
  })
  const [guardianNudgeState, setGuardianNudgeState] = useState<'idle' | 'saving' | 'enabled' | 'dismissed' | 'error'>('idle')
  const panel = useRef<HTMLDivElement>(null)
  const guardianPendingKey = pending.requestId || pending.toolCallId || pending.question
  const [buildConsent, setBuildConsent] = useState<string | null>(null)
  const buildRequest = JSON.stringify([sessionId, pending.runId, guardianPendingKey, pending.toolCallId])
  const offerBuild = Boolean(presentation.sandboxEscalation && pending.npmBuildApproval)
  const approveBuild = offerBuild && buildConsent === buildRequest
  const guardianStreakWarning = useMemo(
    () => observeGuardianPendingReview(sessionId, guardianPendingKey, pending.guardianReview),
    [sessionId, guardianPendingKey, pending.guardianReview, i18nRevision]
  )
  useEffect(() => {
    if (pending.guardianReview) {
      setGuardianEnabled(true)
      cachedGuardianProbe = { enabled: true, checkedAt: Date.now() }
      return
    }
    if (cachedGuardianProbe && Date.now() - cachedGuardianProbe.checkedAt < GUARDIAN_PROBE_TTL_MS) {
      setGuardianEnabled(cachedGuardianProbe.enabled)
      return
    }
    let alive = true
    void getGuardianConfig()
      .then((cfg) => {
        cachedGuardianProbe = { enabled: cfg.enabled, checkedAt: Date.now() }
        if (alive) setGuardianEnabled(cfg.enabled)
      })
      .catch(() => {
        if (alive) setGuardianEnabled(null)
      })
    return () => {
      alive = false
    }
  }, [pending.guardianReview])
  const showGuardianEnableNudge =
    !presentation.sandboxEscalation &&
    guardianNudgeState !== 'dismissed' &&
    guardianNudgeState !== 'enabled' &&
    shouldShowGuardianEnableNudge(sessionId, {
      guardianEnabled,
      allowFullAccess,
      hasGuardianReview: Boolean(pending.guardianReview)
    })
  const handleReplyWithTracking = (answers: string[], fullAccess?: boolean): void => {
    if (answers.includes('approved') && !fullAccess && !pending.guardianReview && !presentation.sandboxEscalation) {
      recordManualPermissionApproval(sessionId, guardianPendingKey)
    }
    onReply(approveBuild && answers[0] === 'approved' ? [APPROVE_NPM_BUILD] : answers, fullAccess)
  }
  const handleEnableGuardianFromNudge = async (): Promise<void> => {
    if (guardianNudgeState === 'saving') return
    setGuardianNudgeState('saving')
    try {
      const updated = await updateGuardianConfig({ enabled: true })
      cachedGuardianProbe = { enabled: updated.enabled, checkedAt: Date.now() }
      setGuardianEnabled(updated.enabled)
      setGuardianNudgeState(updated.enabled ? 'enabled' : 'error')
    } catch {
      setGuardianNudgeState('error')
    }
  }
  const handleDismissGuardianNudge = (): void => {
    dismissGuardianEnableNudge()
    setGuardianNudgeState('dismissed')
  }
  const handleDisableGuardian = async (): Promise<void> => {
    if (guardianDisableState === 'saving' || guardianDisableState === 'disabled') return
    setGuardianDisableState('saving')
    try {
      await updateGuardianConfig({ enabled: false })
      cachedGuardianProbe = { enabled: false, checkedAt: Date.now() }
      setGuardianEnabled(false)
      resetGuardianStreak(sessionId)
      setGuardianDisableState('disabled')
    } catch {
      setGuardianDisableState('error')
    }
  }
  const modelLabel = (value: string): string => {
    const model = models.find((item) => item.id === value || item.modelId === value)
    return model?.displayName || model?.modelId || value
  }
  const sourceChangeWait = pending.sourceChange?.wait
  const waitingForExternalWriter = allowAutomaticWait && Boolean(sourceChangeWait)
  const dockedSourceConflict = docked && Boolean(pending.sourceChange) && !waitingForExternalWriter
  const descriptionLabel = t('interactions.field.description')
  const modelFieldLabel = t('interactions.field.model')
  const metadataFieldLabels = new Set([
    modelFieldLabel,
    t('interactions.field.temperature'),
    t('interactions.field.version'),
    t('interactions.field.runtime')
  ])
  const dockedDedupFieldLabels = new Set([
    t('interactions.tool.field.filePath'),
    t('interactions.tool.field.dirPath'),
    t('interactions.tool.field.url')
  ])
  const dockedSourceChangeHiddenFields = new Set([
    t('interactions.tool.field.expectedHash'),
    t('interactions.tool.field.createOnly'),
    t('interactions.tool.field.trailingNewline')
  ])
  const description = presentation.fields.find(
    (field) => field.label === descriptionLabel && field.previous === undefined
  )
  const metadata = presentation.fields.filter(
    (field) =>
      metadataFieldLabels.has(field.label) && field.previous === undefined
  )
  const fields = presentation.fields.filter(
    (field) =>
      field !== description &&
      !metadata.includes(field) &&
      !(dockedSourceConflict && field.previous === undefined && dockedSourceChangeHiddenFields.has(field.label))
  )
  const commands = presentation.sections.filter((section) => section.id === 'command')
  const hasCommandArgs = presentation.sections.some(
    (section) => section.id === 'command-arguments' && Boolean(section.items?.length)
  )
  const promotedConflictReason = dockedSourceConflict
    ? presentation.sections.find((section) => section.id === 'reason')?.text?.trim()
    : undefined
  const rawReason = dockedSourceConflict
    ? presentation.reason || promotedConflictReason
    : presentation.reason
  const reasonText = docked
    ? compactDockedReason(rawReason, commands, fields, hasCommandArgs, dockedDedupFieldLabels)
    : presentation.reason
  const visibleSections = dockedSourceConflict
    ? presentation.sections.filter(
        (section) =>
          section.id !== 'file-operation' &&
          !(promotedConflictReason && section.id === 'reason')
      )
    : presentation.sections
  const resources = visibleSections.filter((section) =>
    ['skills', 'mcpServers', 'knowledgeBases'].includes(section.id)
  )
  const instructions = visibleSections.filter((section) => section.id === 'systemPrompt')
  const tools = visibleSections.filter((section) => section.id === 'allowedTools')
  const extra = visibleSections.filter(
    (section) => ![...commands, ...resources, ...instructions, ...tools].includes(section)
  )
  const pages: DetailPage[] = presentation.kind
    ? visibleSections
        .filter((section) => section.id !== 'command')
        .map((section) => ({
          id: section.id,
          label: section.label,
          count: section.pluginTools?.length ?? section.files?.length,
          sections: [section]
        }))
    : [
        ...(instructions.length
          ? [{ id: 'instructions', label: t('interactions.permission.agentField.systemPrompt'), sections: instructions }]
          : []),
        ...(resources.length
          ? [
              {
                id: 'resources',
                label: t('interactions.permission.tab.resources'),
                count: resources.reduce((sum, section) => sum + (section.items?.length ?? 0), 0),
                sections: resources
              }
            ]
          : []),
        ...(tools.length
          ? [{ id: 'tools', label: t('interactions.permission.agentField.allowedTools'), count: tools[0].items?.length, sections: tools }]
          : []),
        ...(extra.length ? [{ id: 'other', label: t('interactions.permission.tab.moreDetails'), sections: extra }] : [])
      ]
  const activePage =
    selectedPage === 'raw' || pages.some((page) => page.id === selectedPage)
      ? selectedPage
      : docked
        ? null
        : (pages[0]?.id ?? null)
  const currentPage = pages.find((page) => page.id === activePage)
  usePendingCardBodySpace(panel, activePage)
  const compactDockedCommand = docked && isCommandExecutionTool(pending.toolName) && commands.length === 1
  const inlineDockedReason = docked && !compactDockedCommand && Boolean(reasonText)
  const inlineDockedFields = docked && !compactDockedCommand && fields.length > 0 && fields.every((field) => field.previous === undefined)
  const hasOverview = Boolean(
    presentation.summary ||
    description ||
    fields.length ||
    metadata.length ||
    (!inlineDockedReason && reasonText) ||
    commands.length
  )
  const selectPage = (id: string): void => {
    if (id === activePage) {
      if (docked) setSelectedPage(null)
      return
    }
    setSelectedPage(id)
    // A previous long section must not leave the next section scrolled past its heading.
    if (panel.current) panel.current.scrollTop = 0
  }
  const options = pending.memoryChange
    ? [...pending.options]
    : [...pending.options].sort(
        (a, b) => Number(a.value === 'approved') - Number(b.value === 'approved')
      )
  // Neither source conflicts, memory confirmations nor a one-shot sandbox exception grant session-wide access.
  const canGrantFullAccess = allowFullAccess && !pending.sourceChange && !pending.memoryChange && !presentation.sandboxEscalation &&
    options.some(option => option.value === 'approved')
  const rawButton = (
    <button
      type="button"
      className={`work-permission__more${activePage === 'raw' ? ' is-selected' : ''}`}
      aria-label={t('interactions.permission.fullArgs')}
      title={t('interactions.permission.fullArgs')}
      aria-expanded={activePage === 'raw'}
      aria-controls={panelId}
      onClick={() => {
        if (compactDockedCommand) setDetailsExpanded(true)
        selectPage('raw')
      }}
    >
      <Icon name="dots-horizontal" size={18} />
    </button>
  )
  if (waitingForExternalWriter) {
    const blockerText = sourceChangeBlockerText(sourceChangeWait?.blockers ?? [], t)
    return (
      <div
        className={`work-permission work-permission--waiting${docked ? ' work-permission--docked' : ''}`}
        aria-label={docked ? t('interactions.permission.sourceProtection') : undefined}
        aria-labelledby={docked ? undefined : titleId}
      >
        {!docked ? (
          <header className="work-permission__header">
            <Icon name="clock-outline" size={18} />
            <h3 id={titleId}>{t('interactions.permission.sourceProtection')}</h3>
            <span className="work-permission__state">{t('interactions.permission.autoResume')}</span>
          </header>
        ) : null}
        <div className="work-permission__wait" role="status" aria-live="polite">
          <Icon name="sync" size={15} />
          <span>{t('interactions.permission.waitingBlocker', { blocker: blockerText })}</span>
        </div>
      </div>
    )
  }
  const inlineDockedCommandBar = docked && !compactDockedCommand && commands.length === 1 && pages.length > 0
  const commandArguments = presentation.sections
    .filter(section => section.id === 'command-arguments')
    .flatMap(section => section.items ?? [])
    .join(' ')
  const detailBar = pages.length ? (
    <div className="work-permission__detailbar" role="group" aria-label={t('interactions.permission.configDetailsAria')}>
      <div className="work-permission__segments">
        {pages.map((page) => (
          <button
            type="button"
            key={page.id}
            aria-label={page.label}
            aria-expanded={activePage === page.id}
            aria-controls={panelId}
            className={activePage === page.id ? 'is-selected' : ''}
            onClick={() => selectPage(page.id)}
          >
            {page.label}
            {page.count !== undefined ? (
              <span aria-hidden="true">{page.count}</span>
            ) : null}
          </button>
        ))}
      </div>
      {rawButton}
    </div>
  ) : null
  const buildOption = offerBuild ? (
    <label className="work-permission__build-option">
      <input type="checkbox" disabled={blocked} checked={approveBuild}
        onChange={event => setBuildConsent(event.target.checked ? buildRequest : null)} />
      <span>
        {t('interactions.permission.buildOptionPrefix')}{' '}
        <code>npm run build</code>
        {t('interactions.common.listSeparator')}
        <code>docs:check</code>
        {t('interactions.common.listSeparator')}
        <code>docs:review</code>{' '}
        {t('interactions.permission.buildOptionSuffix')}
      </span>
    </label>
  ) : null
  const resolvedConfirmLabel = approveBuild ? t('interactions.permission.allowTurnBuild') :
    presentation.guardianNotice && presentation.confirmLabel === t('interactions.permission.allowShort')
      ? t('interactions.permission.allowAnywayShort')
      : presentation.confirmLabel
  const guardianNudgeBar = showGuardianEnableNudge ? (
    <div className={`work-permission__guardian-nudge${compactDockedCommand ? ' work-permission__guardian-nudge--compact' : ''}`} role="note">
      <Icon name="shield" size={13} />
      <span className="work-permission__guardian-text">
        {t('interactions.guardian.nudgePrefix')}{' '}
        <strong>Guardian</strong>{' '}
        {t('interactions.guardian.nudgeSuffix')}
        {guardianNudgeState === 'error' ? t('interactions.guardian.nudgeError') : ''}
      </span>
      <div className="work-permission__guardian-nudge-actions">
        <button
          type="button"
          className="btn btn--sm btn--primary"
          disabled={guardianNudgeState === 'saving'}
          onClick={() => void handleEnableGuardianFromNudge()}
        >
          {guardianNudgeState === 'saving' ? t('interactions.guardian.enabling') : t('interactions.guardian.enableOneClick')}
        </button>
        <button
          type="button"
          className="btn btn--sm"
          disabled={guardianNudgeState === 'saving'}
          onClick={handleDismissGuardianNudge}
        >
          {t('interactions.guardian.dontAskAgain')}
        </button>
      </div>
    </div>
  ) : guardianNudgeState === 'enabled' ? (
    <div className={`work-permission__guardian-nudge${compactDockedCommand ? ' work-permission__guardian-nudge--compact' : ''}`} role="status">
      <Icon name="shield" size={13} />
      <span className="work-permission__guardian-text">{t('interactions.guardian.enabledNotice')}</span>
    </div>
  ) : null
  const headingTitle = dockedSourceConflict
    ? t('interactions.permission.sourceConflictHeading', { title: presentation.title })
    : presentation.title
  if (compactDockedCommand) {
    return (
      <div className="work-permission work-permission--docked work-permission--compact-command" aria-labelledby={titleId}>
        <header className="work-permission__header">
          <div className="work-permission__header-main">
            <Icon name="shield" size={18} />
            <h3 id={titleId}>{headingTitle}</h3>
          </div>
        </header>
        {presentation.sandboxEscalation && !detailsExpanded ? (
          <p className="work-permission__escalation" role="note">
            {t('interactions.permission.escalationReason', { reason: presentation.sandboxEscalation })}
          </p>
        ) : null}
        {buildOption}
        <div className="work-permission__command-bar">
          <pre
            className="work-permission__command"
            aria-label={commands[0].label}
            title={`${commands[0].text}${commandArguments ? ` ${commandArguments}` : ''}`}
          >
            {commands[0].text}{commandArguments ? ` ${commandArguments}` : ''}
          </pre>
          <div className="work-permission__command-tools">
            <button
              type="button"
              className="work-permission__details-toggle"
              aria-expanded={detailsExpanded}
              aria-controls={`${panelId}-details`}
              onClick={() => {
                setDetailsExpanded(value => !value)
                if (detailsExpanded) setSelectedPage(null)
              }}
            >
              {t('interactions.permission.viewCommandDetails')}
              <Icon name={detailsExpanded ? 'chevron-up' : 'chevron-down'} size={12} />
            </button>
            {!pages.length ? rawButton : null}
          </div>
          <div className="work-permission__decisions">
            {options.map(option => (
              <button
                key={option.value}
                type="button"
                className={`btn${option.value === 'approved' ? ' btn--primary' : ''}`}
                data-pending-action={activeAction === option.value ? 'true' : undefined}
                disabled={blocked}
                title={option.description}
                onClick={() => {
                  setPendingAction(option.value)
                  handleReplyWithTracking([option.value])
                }}
              >
                {option.value === 'approved' ? resolvedConfirmLabel : option.label}
              </button>
            ))}
          </div>
        </div>
        {presentation.guardianNotice ? (
          <div
            className={`work-permission__guardian work-permission__guardian--${presentation.guardianNotice.tone} work-permission__guardian--compact`}
            role="note"
            aria-label={t('interactions.guardian.reviewNoticeAria')}
          >
            <Icon name={presentation.guardianNotice.isFallback ? 'info' : 'shield'} size={13} />
            <span className="work-permission__guardian-text">
              <strong>{presentation.guardianNotice.headline}</strong>
              {presentation.guardianNotice.durationText ? (
                <span className="work-permission__guardian-duration"> · {presentation.guardianNotice.durationText}</span>
              ) : null}
              {presentation.guardianNotice.reason ? (
                <span className="work-permission__guardian-reason"> · {presentation.guardianNotice.reason}</span>
              ) : null}
            </span>
          </div>
        ) : null}
        {guardianStreakWarning ? (
          <div
            className={`work-permission__guardian-breaker work-permission__guardian-breaker--compact work-permission__guardian-breaker--${guardianStreakWarning.kind}`}
            role="status"
          >
            <span className="work-permission__guardian-text">
              <strong>{guardianDisableState === 'disabled' ? t('interactions.guardian.disabledHeadline') : guardianStreakWarning.headline}</strong>
              <span className="work-permission__guardian-reason">
                {' · '}
                {guardianDisableState === 'disabled'
                  ? t('interactions.guardian.disabledDetail')
                  : guardianDisableState === 'error'
                    ? t('interactions.guardian.disableError')
                    : guardianStreakWarning.detail}
              </span>
            </span>
            {guardianStreakWarning.canDisableGuardian && guardianDisableState !== 'disabled' ? (
              <button
                type="button"
                className="btn btn--sm"
                disabled={guardianDisableState === 'saving'}
                onClick={() => void handleDisableGuardian()}
              >
                {guardianDisableState === 'saving' ? t('interactions.guardian.disabling') : t('interactions.guardian.disableAction')}
              </button>
            ) : null}
          </div>
        ) : null}
        {guardianNudgeBar}
        {detailsExpanded ? (
          <section id={`${panelId}-details`} className="work-permission__command-details" aria-label={t('interactions.permission.commandDetailsAria')}>
            {reasonText ? <p className="work-permission__reason">{reasonText}</p> : null}
            {presentation.sections.filter(section => section.id === 'description').map(section => (
              <p className="work-permission__reason" key={section.id}>{section.text}</p>
            ))}
            {fields.length ? (
              <dl className="work-permission__fields">
                {fields.map((field, index) => (
                  <div className="work-permission__field" key={field.label + index}>
                    <dt>{field.label}</dt>
                    <dd><span>{field.value}</span></dd>
                  </div>
                ))}
              </dl>
            ) : null}
            {detailBar}
            {activePage && (currentPage || activePage === 'raw') ? (
              <div ref={panel} id={panelId} className="work-permission__body" role="region" aria-label={t('interactions.permission.operationDetailsAria')} tabIndex={0}>
                {activePage === 'raw' ? (
                  <pre className="work-permission__raw">{presentation.raw}</pre>
                ) : currentPage?.sections.map(section => (
                  <section className="work-permission__section" key={section.id} aria-label={section.label}>
                    <DetailContent section={section} />
                  </section>
                ))}
              </div>
            ) : null}
            {canGrantFullAccess ? (
              <div className="work-permission__access-options">
                <div id={`${panelId}-access`} className="work-permission__access-detail">
                  <p>{t('interactions.permission.fullAccessDescription')}</p>
                  <button
                    type="button"
                    className="work-permission__access"
                    data-pending-action={activeAction === 'full-access' ? 'true' : undefined}
                    disabled={blocked}
                    aria-label={t('interactions.permission.fullAccessAria')}
                    title={t('interactions.permission.fullAccessTitle')}
                    onClick={() => {
                      setPendingAction('full-access')
                      onReply(['approved'], true)
                    }}
                  >
                    <Icon name="shield" size={14} />
                    {submitting === 'full-access' ? t('interactions.permission.fullAccessSubmitting') : t('interactions.permission.fullAccessAction')}
                  </button>
                </div>
              </div>
            ) : null}
          </section>
        ) : null}
      </div>
    )
  }
  return (
    <div
      className={`work-permission${docked ? ' work-permission--docked' : ''}`}
      aria-labelledby={titleId}
    >
      <header className={`work-permission__header${presentation.destructive ? ' is-destructive' : ''}`}>
        <div className="work-permission__header-main">
          <Icon
            name={
              dockedSourceConflict
                ? 'alert-circle'
                : presentation.destructive
                  ? 'trash'
                  : /^agent_(?:do_)?/.test(pending.toolName)
                    ? 'account-outline'
                    : presentation.kind === 'plugin'
                      ? 'extensions'
                      : presentation.kind === 'management'
                        ? pending.toolName.startsWith('knowledge_')
                          ? 'book-open'
                          : pending.toolName.startsWith('skill_')
                            ? 'package-variant-closed'
                            : pending.toolName.startsWith('cron_')
                              ? 'clock-outline'
                              : pending.toolName.startsWith('mcp_')
                                ? 'plug'
                                : 'extensions'
                        : 'shield'
            }
            size={18}
          />
          <h3 id={titleId}>{headingTitle}</h3>
          {inlineDockedReason ? (
            <p
              className={`work-permission__reason${dockedSourceConflict || presentation.destructive ? ' work-permission__reason--neutral' : ''}`}
              title={reasonText}
            >
              {reasonText}
            </p>
          ) : null}
        </div>
        {!pages.length ? rawButton : null}
      </header>
      {buildOption}
      {presentation.guardianNotice ? (
        <div
          className={`work-permission__guardian work-permission__guardian--${presentation.guardianNotice.tone}`}
          role="note"
          aria-label={t('interactions.guardian.reviewNoticeAria')}
        >
          <Icon name={presentation.guardianNotice.isFallback ? 'info' : 'shield'} size={14} />
          <span className="work-permission__guardian-text">
            <strong>{presentation.guardianNotice.headline}</strong>
            {presentation.guardianNotice.durationText ? (
              <span className="work-permission__guardian-duration"> · {presentation.guardianNotice.durationText}</span>
            ) : null}
            {presentation.guardianNotice.reason ? (
              <span className="work-permission__guardian-reason"> · {presentation.guardianNotice.reason}</span>
            ) : null}
          </span>
        </div>
      ) : null}
      {guardianStreakWarning ? (
        <div
          className={`work-permission__guardian-breaker work-permission__guardian-breaker--${guardianStreakWarning.kind}`}
          role="status"
        >
          <span className="work-permission__guardian-text">
            <strong>{guardianDisableState === 'disabled' ? t('interactions.guardian.disabledHeadline') : guardianStreakWarning.headline}</strong>
            <span className="work-permission__guardian-reason">
              {' · '}
              {guardianDisableState === 'disabled'
                ? t('interactions.guardian.disabledDetail')
                : guardianDisableState === 'error'
                  ? t('interactions.guardian.disableError')
                  : guardianStreakWarning.detail}
            </span>
          </span>
          {guardianStreakWarning.canDisableGuardian && guardianDisableState !== 'disabled' ? (
            <button
              type="button"
              className="btn btn--sm"
              disabled={guardianDisableState === 'saving'}
              onClick={() => void handleDisableGuardian()}
            >
              {guardianDisableState === 'saving' ? t('interactions.guardian.disabling') : t('interactions.guardian.disableAction')}
            </button>
          ) : null}
        </div>
      ) : null}
      {hasOverview ? (
        <div className="work-permission__overview">
          {presentation.summary ? (
            <p className="work-permission__summary">{presentation.summary}</p>
          ) : null}
          {description ? <p className="work-permission__description">{description.value}</p> : null}
          {!inlineDockedCommandBar && fields.length ? (
            <dl className={`work-permission__fields${inlineDockedFields ? ' work-permission__fields--inline' : ''}`}>
              {fields.map((field, index) => (
                <div className="work-permission__field" key={field.label + index}>
                  <dt>{field.label}</dt>
                  <dd>
                    {field.previous !== undefined ? (
                      <span className="work-permission__previous">
                        <span>{t('interactions.permission.previousValue')}</span>
                        {field.label === modelFieldLabel ? modelLabel(field.previous) : field.previous}
                      </span>
                    ) : null}
                    <span>{field.label === modelFieldLabel ? modelLabel(field.value) : field.value}</span>
                  </dd>
                </div>
              ))}
            </dl>
          ) : null}
          {metadata.length ? (
            <dl className="work-permission__metadata">
              {metadata.map((field) => (
                <div key={field.label}>
                  <dt>{field.label}</dt>
                  <dd title={field.value}>
                    {field.label === modelFieldLabel ? modelLabel(field.value) : field.value}
                  </dd>
                </div>
              ))}
            </dl>
          ) : null}
          {!inlineDockedReason && reasonText ? (
            <p className="work-permission__reason">{reasonText}</p>
          ) : null}
          {inlineDockedCommandBar ? (
            <div className="work-permission__command-bar">
              <pre className="work-permission__command" aria-label={commands[0].label}>
                {commands[0].text}
              </pre>
              {detailBar}
            </div>
          ) : (
            commands.map((section) => (
              <pre className="work-permission__command" aria-label={section.label} key={section.id}>
                {section.text}
              </pre>
            ))
          )}
          {inlineDockedCommandBar && fields.length ? (
            <dl className={`work-permission__fields work-permission__fields--command-meta${inlineDockedFields ? ' work-permission__fields--inline' : ''}`}>
              {fields.map((field, index) => (
                <div className="work-permission__field" key={field.label + index}>
                  <dt>{field.label}</dt>
                  <dd>
                    <span>{field.label === modelFieldLabel ? modelLabel(field.value) : field.value}</span>
                  </dd>
                </div>
              ))}
            </dl>
          ) : null}
        </div>
      ) : null}

      {(!inlineDockedCommandBar && pages.length) || (activePage && (currentPage || activePage === 'raw')) ? (
        <div className="work-permission__inspector">
          {!inlineDockedCommandBar ? detailBar : null}
          {activePage && (currentPage || activePage === 'raw') ? (
            <div
              ref={panel}
              id={panelId}
              className="work-permission__body"
              role="region"
              aria-label={t('interactions.permission.operationDetailsAria')}
              tabIndex={0}
            >
              {activePage === 'raw' ? (
                <pre className="work-permission__raw">{presentation.raw}</pre>
              ) : (
                currentPage?.sections.map((section) => (
                  <section
                    className="work-permission__section"
                    key={section.id}
                    aria-label={section.label}
                  >
                    {currentPage.sections.length > 1 ||
                    currentPage.id === 'resources' ||
                    currentPage.id === 'other' ? (
                      <h4>{section.label}</h4>
                    ) : null}
                    <DetailContent section={section} />
                  </section>
                ))
              )}
            </div>
          ) : null}
        </div>
      ) : null}

      {guardianNudgeBar}
      <footer className="work-permission__footer">
        {canGrantFullAccess ? (
          <button
            type="button"
            className="work-permission__access"
            data-pending-action={activeAction === 'full-access' ? 'true' : undefined}
            disabled={blocked}
            aria-label={t('interactions.permission.fullAccessAria')}
            title={t('interactions.permission.fullAccessTitle')}
            onClick={() => {
              setPendingAction('full-access')
              handleReplyWithTracking(['approved'], true)
            }}
          >
            <Icon name="shield" size={14} />
            {submitting === 'full-access' ? t('interactions.permission.fullAccessSubmitting') : t('interactions.permission.fullAccessAction')}
          </button>
        ) : null}
        <div className="work-permission__decisions">
          {options.map((option) => {
            const isMemoryAction = Boolean(pending.memoryChange) && option.value !== 'cancel'
            const primaryChoice = option.value === 'approved' || (dockedSourceConflict && option.value === 'recheck') || isMemoryAction
            const isDanger = presentation.destructive && (option.value === 'approved' || isMemoryAction)
            return (
              <button
                key={option.value}
                type="button"
                className={`btn${primaryChoice ? (isDanger ? ' btn--danger' : ' btn--primary') : ''}`}
                data-pending-action={activeAction === option.value ? 'true' : undefined}
                disabled={blocked}
                title={dockedSourceConflict ? dockedSourceChangeOptionTitle(option.description) : option.description}
                onClick={() => {
                  setPendingAction(option.value)
                  handleReplyWithTracking([option.value])
                }}
              >
                {option.value === 'approved' ? resolvedConfirmLabel : option.label}
              </button>
            )
          })}
        </div>
      </footer>
    </div>
  )
}
