/**
 * 改动文件行
 *
 * 一行 = 一个变更文件：状态着色图标 + 文件名 + 目录 + 增删计数 + 状态角标字母。
 * 设计意图（与源组件一致）：
 * - 文件名按变更类型着色而非只染角标：一眼扫过去能分出新增/删除/修改，
 *   只染角标则整列一个颜色看不出差别。
 * - 增删行数（+N -M）比 M/U 字母更能表达改动大小，二进制与全 0 不显示。
 * - 操作按钮（暂存/取消暂存/放弃更改）hover 才显示：用宽度过渡而非透明，
 *   否则按钮不可见仍占位，会和增删数字之间留出一大片死白。
 * - 冲突文件只留「标记已解决」（= 暂存该文件）：冲突状态下放弃更改语义不明。
 * 与源组件的差异：源没有 hunk 展开；按移植要求保留 hunks 级操作入口
 * （showHunks 时展开 hunksMap 里的 hunk 列表，逐条支持 discardHunk）。
 */
import { useEffect, useMemo, useRef, useState, type JSX, type MouseEvent } from 'react'
import type { GitFileChange, GitHunk } from '@shared/git-types'
import { STATUS_COLOR, STATUS_LETTER, visualKeyOf } from '@renderer/core/git/git-status-visuals'
import { useGitActions } from '@renderer/core/git/git-context'
import { Icon, type IconName } from '@renderer/ui/icons'
import { useT } from '@renderer/core/i18n'

export interface GitChangeRowProps {
  file: GitFileChange
  /** 单选激活态（当前 diff 预览中的文件），与多选 selected 分开着色 */
  active: boolean
  /** 处于多选集合中（Ctrl/Shift 点选命中） */
  selected?: boolean
  /** A moved row can appear before the originating mutation finishes refreshing. */
  writeBusy?: boolean
  onSelect?: (file: GitFileChange, event: MouseEvent) => void
  onOpen?: (file: GitFileChange) => void
  onDiscard?: (file: GitFileChange) => void
  onToggleStage?: (file: GitFileChange) => void
  onContextMenu?: (file: GitFileChange, event: MouseEvent) => void
  /** Use session-scoped hunks when supplied, otherwise query the current store. */
  onLoadHunks?: (file: GitFileChange) => Promise<GitHunk[]>
  /** Use the supplied session mutation or fall back to the current store. */
  onDiscardHunk?: (file: GitFileChange, hunk: GitHunk) => void
  onHunksOpenChange?: (open: boolean) => void
}

function statusIconName(file: GitFileChange): IconName {
  if (file.binary) return 'file-question-outline'
  if (file.conflict) return 'source-merge'
  if (file.changeType === 'added' || file.changeType === 'untracked') return 'file-plus-outline'
  if (file.changeType === 'deleted') return 'file-remove-outline'
  return 'file-edit-outline'
}

export function GitChangeRow({
  file,
  active,
  selected,
  writeBusy = false,
  onSelect,
  onOpen,
  onDiscard,
  onToggleStage,
  onContextMenu,
  onLoadHunks,
  onDiscardHunk,
  onHunksOpenChange
}: GitChangeRowProps): JSX.Element {
  const t = useT()
  const { discardHunk, readClient } = useGitActions()
  const [hunksOpen, setHunksOpen] = useState(false)
  const [externalHunks, setExternalHunks] = useState<GitHunk[]>([])
  const [hunkError, setHunkError] = useState('')
  const [hunkLoading, setHunkLoading] = useState(false)
  const generation = useRef(0)
  useEffect(
    () => () => {
      generation.current += 1
    },
    [file.path, file.staged]
  )
  const fileName = file.path.split('/').pop() ?? file.path
  const dirName = useMemo(() => {
    const parts = file.path.split('/')
    parts.pop()
    return parts.join('/')
  }, [file.path])

  const visualKey = visualKeyOf(file)
  const statusLetter = STATUS_LETTER[visualKey]
  const statusColor = STATUS_COLOR[visualKey]

  /** 二进制没有行数概念，全 0 时也不占位，免得一排 +0 -0 干扰视线 */
  const showStats = !file.binary && (file.additions > 0 || file.deletions > 0)

  const hunks = hunksOpen ? externalHunks : []

  const loadHunks = async (): Promise<void> => {
    const request = ++generation.current
    setHunkLoading(true)
    setHunkError('')
    try {
      const next = onLoadHunks
        ? await onLoadHunks(file)
        : await readClient(async (client) => {
            const result = await client.gitDiff(file.path, file.staged)
            if (!result.success) throw new Error(result.error ?? t('git.changeRow.loadHunksFailed'))
            return result.diff?.hunks ?? []
          })
      if (request === generation.current) setExternalHunks(next)
    } catch (error) {
      if (request === generation.current)
        setHunkError(error instanceof Error ? error.message : String(error))
    } finally {
      if (request === generation.current) setHunkLoading(false)
    }
  }

  const rowClass = ['git-row', 'group', selected ? 'is-selected' : active ? 'is-active' : '']
    .filter(Boolean)
    .join(' ')

  return (
    <>
      <div
        className={rowClass}
        title={file.path}
        role="button"
        tabIndex={0}
        aria-label={file.staged ? t('git.changeRow.fileStagedAria', { path: file.path }) : t('git.changeRow.fileUnstagedAria', { path: file.path })}
        onClick={(e) => onSelect?.(file, e)}
        onKeyDown={(event) => {
          if (
            event.target === event.currentTarget &&
            (event.key === 'Enter' || event.key === ' ')
          ) {
            event.preventDefault()
            event.currentTarget.click()
          }
        }}
        onDoubleClick={() => onOpen?.(file)}
        onContextMenu={(e) => onContextMenu?.(file, e)}
      >
        {/* 图标染状态色：包一层 span 用 currentColor 上色 */}
        <span className="git-row__icon" style={{ color: statusColor }}>
          <Icon name={statusIconName(file)} size={16} />
        </span>
        <span
          className={`git-row__name${file.changeType === 'deleted' ? ' is-deleted' : ''}`}
          style={{ color: statusColor }}
          title={file.conflict ? t('git.changeRow.conflictTitle', { name: fileName }) : undefined}
        >
          {fileName}
        </span>
        <span className="git-row__dir">{dirName}</span>
        {showStats ? (
          <span className="git-row__stats">
            {file.additions > 0 ? <span className="git-row__add">+{file.additions}</span> : null}
            {file.deletions > 0 ? <span className="git-row__del">-{file.deletions}</span> : null}
          </span>
        ) : null}
        <div className={`git-row__actions${file.conflict ? ' git-row__actions--conflict' : ''}`}>
          {file.conflict ? (
            <button
              type="button"
              className="git-row__btn"
              title={t('git.changeRow.markResolved')}
              disabled={writeBusy}
              onClick={(e) => {
                e.stopPropagation()
                onToggleStage?.(file)
              }}
            >
              <Icon name="check" size={16} className="git-row__add" />
            </button>
          ) : (
            <>
              <button
                type="button"
                className="git-row__btn"
                title={file.staged ? t('git.changeRow.unstage') : t('git.changeRow.stage')}
                disabled={writeBusy}
                onClick={(e) => {
                  e.stopPropagation()
                  onToggleStage?.(file)
                }}
              >
                <Icon name={file.staged ? 'close' : 'plus'} size={16} />
              </button>
              <button
                type="button"
                className="git-row__btn"
                title={t('git.changeRow.discard')}
                disabled={writeBusy}
                onClick={(e) => {
                  e.stopPropagation()
                  onDiscard?.(file)
                }}
              >
                <Icon name="undo" size={16} />
              </button>
              <button
                type="button"
                className="git-row__btn"
                title={hunksOpen ? t('git.changeRow.collapseHunks') : t('git.changeRow.expandHunks')}
                onClick={(e) => {
                  e.stopPropagation()
                  const next = !hunksOpen
                  setHunksOpen(next)
                  onHunksOpenChange?.(next)
                  if (next) void loadHunks()
                }}
              >
                <Icon name={hunksOpen ? 'chevron' : 'chevron-right'} size={16} />
              </button>
            </>
          )}
        </div>
        <span className="git-row__code" style={{ color: statusColor }}>
          {statusLetter}
        </span>
      </div>
      {hunksOpen ? (
        <div className="git-row__hunks">
          {hunkError ? (
            <div className="git-row__hunk git-row__hunk--empty" role="alert">
              {hunkError}
            </div>
          ) : hunkLoading ? (
            <div className="git-row__hunk git-row__hunk--empty" role="status">
              {t('git.changeRow.loadingHunks')}
            </div>
          ) : hunks.length === 0 ? (
            <div className="git-row__hunk git-row__hunk--empty">{t('git.changeRow.noHunks')}</div>
          ) : (
            hunks.map((h) => (
              <div key={h.id} className="git-row__hunk">
                <span className="git-row__hunk-range">
                  @@ -{h.oldStart},{h.oldLines} +{h.newStart},{h.newLines} @@
                </span>
                {h.heading ? <span className="git-row__hunk-heading">{h.heading}</span> : null}
                {!file.staged ? (
                  <button
                    type="button"
                    className="git-row__btn"
                    title={t('git.changeRow.discardHunk')}
                    disabled={writeBusy}
                    onClick={(e) => {
                      e.stopPropagation()
                      if (onDiscardHunk) onDiscardHunk(file, h)
                      else
                        void discardHunk(file.path, h.id).then((result) => {
                          if (result.success) void loadHunks()
                          else setHunkError(result.error ?? t('git.changeRow.discardHunkFailed'))
                        })
                    }}
                  >
                    <Icon name="undo" size={16} />
                  </button>
                ) : null}
              </div>
            ))
          )}
        </div>
      ) : null}
    </>
  )
}
