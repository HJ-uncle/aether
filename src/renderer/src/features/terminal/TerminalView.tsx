import { useEffect, useRef, useState, type JSX, type MouseEvent, type KeyboardEvent } from 'react'
import { createTerminalScrollbarAddon } from './terminal-scrollbar'
import {
  getWorkspaceState,
  useWorkspace,
  restoreLastFolder
} from '@renderer/core/workspace/workspace-store'
import { assertSessionFileTarget, captureSessionFileTarget, copyIntoWorkspace, writeFile } from '@renderer/core/workspace/fs-client'
import { watchTheme } from '@renderer/core/theme/palette'
import { useApp } from '@renderer/core/app-context'
import { useT } from '@renderer/core/i18n'
import { Icon } from '@renderer/ui/icons'
import { ContextMenu } from '@renderer/ui/ContextMenu'
import { PromptDialog } from '@renderer/ui/PromptDialog'
import { confirmDialog } from '@renderer/ui/ConfirmDialog'
import { toast } from '@renderer/core/toast'
import { ErrorText } from '@renderer/ui/ErrorText'
import { ipcErrorMessage } from '@renderer/core/ipc-error'
import { getEngineSource, getEngineStorageKey } from '@renderer/core/engine/source'
import { useWorkbenchVisible } from '@renderer/core/platform/workbench-visibility'
import { assertWorkspaceTarget, captureWorkspaceTarget } from '@renderer/core/workspace/connection'
import { pushPendingMention } from '@renderer/features/conversation/shared/pending-mentions'
import {
  clearSession,
  closeAllSessions,
  closeOtherSessions,
  closeSession,
  copyTerminalSelection,
  createLocalSession,
  getTerminalState,
  getTerminalActiveIdForScope,
  getTerminalScopeState,
  getSessionStatus,
  isSessionAttached,
  isSessionDead,
  markSessionAttached,
  matchesTerminalScope,
  pasteTerminalClipboard,
  reconnectSession,
  renameSession,
  restartSession,
  setActiveSession,
  terminalScopeKey,
  useTerminalStore,
  type TerminalSession
} from './terminal-store'
import { buildTerminalTheme } from './terminal-theme'
import { useTerminalFit } from './use-terminal-fit'
import { readTerminalOutput } from './terminal-output'
import { setTerminalMenuTarget } from './terminal-menu'
import './terminal-view.css'

/**
 * 终端视图（面板区）
 *
 * 形态对齐 macOS 工具栏：终端内容区 + 顶部紧凑实例标签。
 * 标签栏只是会话切换器——xterm 实例与会话绑定，切换靠 DOM 显隐，
 * 后台会话的 shell 与滚动缓冲始终存活。
 */
export function TerminalView({ active: activeProp, sessionId: sessionIdProp, cwd, onClosePane }: { active?: boolean; sessionId?: string; cwd?: string | null; onClosePane?: () => void } = {}): JSX.Element {
  const t = useT()
  const { engine, settings, settingsLoaded, ready } = useApp()
  const windowVisible = useWorkbenchVisible()
  const visible = windowVisible && activeProp === true
  const sessionScoped = sessionIdProp !== undefined
  const sessionId = sessionScoped ? sessionIdProp.trim() : settings.lastSessionId
  const needsTree = !sessionScoped && cwd === undefined
  const workspace = useWorkspace(visible && settingsLoaded && needsTree)
  const root = sessionScoped ? cwd ?? null : cwd === undefined ? workspace.root : cwd
  const state = useTerminalStore()
  const source = getEngineStorageKey()
  const sessions = state.sessions.filter(session => matchesTerminalScope(session, source, sessionScoped ? sessionId : undefined, root))
  const scopeState = getTerminalScopeState(sessionScoped ? sessionId : undefined, root, source)
  const viewScope = sessionScoped ? terminalScopeKey(source, sessionId, root) : JSON.stringify([source, null])
  const rememberedActiveId = getTerminalActiveIdForScope(sessionScoped ? sessionId : undefined, root, source)
  const activeId = sessions.find(session => session.id === rememberedActiveId)?.id
    ?? sessions.find(session => session.id === state.activeId)?.id
    ?? sessions.at(-1)?.id
  const waitingForRemote = !ready && (engine.snapshot.mode === 'remote' || settings.engineMode === 'remote')
  const canCreate = visible && settingsLoaded && !waitingForRemote && (!sessionScoped || Boolean(sessionId))
  const menuSeq = useRef(0)
  const [menu, setMenu] = useState<{ seq: number; id: string; x: number; y: number; selection: string; anchor: Element } | null>(null)
  const [renaming, setRenaming] = useState<string | null>(null)
  const [attaching, setAttaching] = useState(false)
  const scopeRef = useRef({ root, sessionId, visible })
  scopeRef.current = { root, sessionId, visible }
  const menuSession = sessions.find(session => session.id === menu?.id)
  const menuText = menuSession ? menu?.selection || readTerminalOutput(menuSession.term.buffer.active) : ''
  const renameTarget = sessions.find(session => session.id === renaming)
  const activeSession = sessions.find(session => session.id === activeId)
  const create = (): void => { if (canCreate) void createLocalSession(root ?? undefined, sessionScoped ? sessionId : undefined) }
  // Nothing is left to show once the last terminal closes, so collapse the
  // workspace pane instead of leaving an empty "all closed" placeholder behind.
  const closeOne = (id: string): void => {
    const closingLast = sessions.length <= 1
    closeSession(id)
    if (closingLast) onClosePane?.()
  }
  const closeAll = (): void => {
    const closingAny = sessions.length > 0
    closeAllSessions(sessions.map(session => session.id), sessionScoped ? { sessionId, cwd: root, source } : undefined)
    if (closingAny) onClosePane?.()
  }
  useEffect(() => { if (visible && activeId) setActiveSession(activeId) }, [visible, activeId, viewScope])
  useEffect(() => { setMenu(null); setRenaming(null) }, [visible, viewScope])

  const openMenu = (session: TerminalSession, event: MouseEvent<HTMLElement> | KeyboardEvent<HTMLElement>): void => {
    event.preventDefault()
    event.stopPropagation()
    const rect = event.currentTarget.getBoundingClientRect()
    setMenu({ seq: ++menuSeq.current, id: session.id, x: 'clientX' in event ? event.clientX : rect.left + 12,
      y: 'clientY' in event ? event.clientY : rect.bottom, selection: session.term.getSelection(), anchor: event.currentTarget })
  }

  const addToChat = async (session: TerminalSession, text: string): Promise<void> => {
    if (attaching || !text.trim()) return
    setAttaching(true)
    try {
      const source = getEngineSource()
      const scope = scopeRef.current
      if ((!sessionScoped && !scope.root) || !scope.sessionId || !scope.visible) throw new Error(t('terminal.view.requireWorkspaceAndSession'))
      if (session.source !== getEngineStorageKey()) throw new Error(t('terminal.view.ownerChanged'))
      if (sessionScoped && !matchesTerminalScope(session, session.source, scope.sessionId, scope.root)) throw new Error(t('terminal.view.wrongScope'))
      const fileName = `terminal-${Date.now()}-${crypto.randomUUID().slice(0, 8)}.txt`
      const currentScope = (): void => {
        if (getEngineSource() !== source || !scopeRef.current.visible || scopeRef.current.root !== scope.root || scopeRef.current.sessionId !== scope.sessionId) throw new Error(t('terminal.view.scopeChanged'))
      }
      let relativePath: string
      if (sessionScoped) {
        const target = await captureSessionFileTarget(scope.sessionId, scope.root)
        currentScope()
        await writeFile(`${target.root.replace(/[\\/]+$/, '')}/${fileName}`, text, target)
        assertSessionFileTarget(target)
        relativePath = fileName
      } else {
        const target = captureWorkspaceTarget()
        const result = await copyIntoWorkspace({ root: scope.root!, fileName, data: new TextEncoder().encode(text) })
        assertWorkspaceTarget(target)
        relativePath = result.relativePath
      }
      currentScope()
      pushPendingMention({ displayText: t('terminal.view.outputMention', { title: session.title }), source: 'terminal', path: relativePath }, { sessionId: scope.sessionId, source })
      toast.success(t('terminal.view.outputAdded'))
    } catch (error) {
      toast.error(t('terminal.view.addOutputFailed', { error: ipcErrorMessage(error) }))
    } finally { setAttaching(false) }
  }

  const restart = async (session: TerminalSession): Promise<void> => {
    if (getSessionStatus(session.id) !== 'exited' && !await confirmDialog({
      title: t('terminal.view.restartTitle'), body: t('terminal.view.restartConfirmBody', { title: session.title }), confirmText: t('terminal.view.restartConfirm'), danger: true
    })) return
    await restartSession(session.id)
  }

  useEffect(() => {
    if (!visible || !activeSession || !activeSession.term.element?.getClientRects().length) return
    const selection = activeSession.term.getSelection()
    const output = readTerminalOutput(activeSession.term.buffer.active)
    return setTerminalMenuTarget({
      id: activeSession.id, title: activeSession.title, selection, output,
      status: getSessionStatus(activeSession.id), canCreate, creating: state.creating, attaching,
      canAddToChat: (sessionScoped || Boolean(root)) && Boolean(sessionId) && activeSession.source === source && (!sessionScoped || matchesTerminalScope(activeSession, source, sessionId, root)),
      visibleCount: sessions.length, sessions: sessions.map(session => ({ id: session.id, title: session.title }))
    }, {
      rename: () => setRenaming(activeSession.id),
      addOutputToChat: () => addToChat(activeSession, selection || output),
      restart: () => restart(activeSession),
      copy: () => copyTerminalSelection(selection || output),
      selectAll: () => activeSession.term.selectAll(),
      close: () => closeOne(activeSession.id),
      closeOthers: () => closeOtherSessions(activeSession.id, sessions.map(session => session.id)),
      closeAll,
      select: (id: string) => { if (sessions.some(session => session.id === id)) setActiveSession(id) }
    })
  }, [visible, activeSession, canCreate, state.creating, attaching, sessionScoped, root, sessionId, source, sessions, viewScope])

  // 面板打开时无会话则自动建一个；creating 守卫住 StrictMode/竞态。
  // createFailed 必须一并检查：创建失败（如环境不支持 ConPTY）后若还自动重试，
  // 会陷入"失败→复位→再触发"的无限循环，这里改为停下来等显式操作。
  //
  // 必须先等启动恢复跑完：它是异步的，首帧执行到这里时 root 还是 null，
  // 直接建出来的 shell 会落在主目录、而不是当前项目。
  useEffect(() => {
    if (!canCreate) return
    let cancelled = false
    void (needsTree ? restoreLastFolder() : Promise.resolve()).then(() => {
      if (cancelled) return
      const current = getTerminalState()
      const scoped = getTerminalScopeState(sessionScoped ? sessionId : undefined, root, source)
      const hasSessions = current.sessions.some(session => matchesTerminalScope(session, source, sessionScoped ? sessionId : undefined, root))
      if (hasSessions || current.creating || scoped.createFailed || scoped.closedAll) return
      void createLocalSession((needsTree ? getWorkspaceState().root : root) ?? undefined, sessionScoped ? sessionId : undefined)
    })
    return () => {
      cancelled = true
    }
  }, [canCreate, source, needsTree, sessionScoped, sessionId, root, state.sessions, state.creating, scopeState.createFailed, scopeState.closedAll])

  // 外观/强调色变化（含 'system' 模式的系统切换）→ 热更新全部存活会话的主题
  useEffect(
    () => visible ? watchTheme(() => {
        for (const session of getTerminalState().sessions) {
          session.term.options.theme = buildTerminalTheme()
        }
      }) : undefined,
    [visible]
  )

  return (
    <div className="terminal-view terminal-view--tabs" aria-label={t('terminal.view.aria')}>
      <div className="terminal-view__main">
        {sessions.map((session) => (
          <SessionSlot key={session.id} session={session} active={visible && session.id === activeId} onMenu={openMenu} />
        ))}
        {sessions.length === 0 && waitingForRemote ? (
          <div className="terminal-view__error" role="status">
            <p className="terminal-view__error-title">{t('terminal.view.waitingRemoteTitle')}</p>
            <div className="terminal-view__error-detail">{engine.snapshot.error || scopeState.createFailed ? <ErrorText message={engine.snapshot.error || scopeState.createFailed || ''} fallback={t('terminal.view.remoteUnavailableFallback')} /> : t('terminal.view.remoteUnavailableDesc')}</div>
          </div>
        ) : null}
        {sessions.length === 0 && scopeState.closedAll && !scopeState.createFailed && !waitingForRemote ? (
          <div className="terminal-view__error"><p>{t('terminal.view.allClosed')}</p><button type="button" className="btn" disabled={!canCreate || state.creating} onClick={create}>{t('terminal.view.createTerminal')}</button></div>
        ) : null}
        {/* 创建失败时不再静默留白：用户至少要知道"终端没起来，以及为什么"，
            并有一个显式的重试入口（自动重试会陷入无限循环，见上方 effect）。 */}
        {sessions.length === 0 && scopeState.createFailed && !waitingForRemote ? (
          <div className="terminal-view__error" role="alert">
            <p className="terminal-view__error-title">{t('terminal.view.startFailedTitle')}</p>
            <div className="terminal-view__error-detail"><ErrorText message={scopeState.createFailed} fallback={t('terminal.view.startFailedFallback')} /></div>
            <button
              type="button"
              className="terminal-view__error-retry"
              disabled={!canCreate || state.creating}
              onClick={create}
            >
              {t('terminal.view.retry')}
            </button>
          </div>
        ) : null}
      </div>

      <aside className="terminal-view__side" aria-label={t('terminal.view.listAria')}>
        <div className="terminal-view__side-actions">
          <button
            type="button"
            className="terminal-view__side-btn"
            title={t('terminal.view.clear')}
            aria-label={t('terminal.view.clear')}
            disabled={!activeId}
            onClick={() => { if (activeId) clearSession(activeId) }}
          >
            <Icon name="trash" size={16} />
          </button>
          <button
            type="button"
            className="terminal-view__side-btn"
            title={t('terminal.view.newTerminal')}
            aria-label={t('terminal.view.newTerminal')}
            disabled={!canCreate || state.creating}
            onClick={create}
          >
            <Icon name="plus" size={16} />
          </button>
        </div>
        <div className="terminal-view__list" data-scroll-axis="x" role="tablist" aria-label={t('terminal.view.tabsAria')}>
          {sessions.map((session) => (
            <Item key={session.id} session={session} active={session.id === activeId} onMenu={openMenu} onClose={closeOne} />
          ))}
        </div>
      </aside>
      {visible && menu && menuSession ? (
        <ContextMenu key={menu.seq} x={menu.x} y={menu.y} anchor={menu.anchor} closeOnAnchorPointerDown onClose={() => setMenu(current => current?.seq === menu.seq ? null : current)} items={[
          { id: 'new', label: t('terminal.view.newTerminal'), disabled: !canCreate || state.creating, onSelect: () => { setMenu(null); create() } },
          { id: 'rename', label: t('terminal.view.rename'), onSelect: () => { setMenu(null); setRenaming(menuSession.id) } },
          { id: 'copy', label: t('terminal.view.copy'), separatorBefore: true, hint: navigator.platform.toLowerCase().includes('mac') ? 'Cmd+C' : 'Ctrl+C', disabled: !menu.selection, onSelect: () => { setMenu(null); void copyTerminalSelection(menu.selection) } },
          { id: 'copy-all', label: t('terminal.view.copyAll'), onSelect: () => { setMenu(null); void copyTerminalSelection(readTerminalOutput(menuSession.term.buffer.active)) } },
          { id: 'paste', label: t('terminal.view.paste'), hint: navigator.platform.toLowerCase().includes('mac') ? 'Cmd+V' : 'Ctrl+V', disabled: isSessionDead(menuSession.id), onSelect: () => { setMenu(null); setActiveSession(menuSession.id); void pasteTerminalClipboard(menuSession.id) } },
          { id: 'select-all', label: t('terminal.view.selectAll'), onSelect: () => { setMenu(null); setActiveSession(menuSession.id); menuSession.term.selectAll() } },
          { id: 'add-to-chat', label: t('terminal.view.addToChat'), separatorBefore: true, hint: t(menu.selection ? 'terminal.view.hintSelection' : 'terminal.view.hintAllOutput'), disabled: attaching || !menuText.trim() || (!sessionScoped && !root) || !sessionId || menuSession.source !== source || (sessionScoped && !matchesTerminalScope(menuSession, source, sessionId, root)), onSelect: () => {
            setMenu(null)
            const text = menuText
            if (!text.trim()) toast.info(t('terminal.view.noOutputToAdd'))
            else void addToChat(menuSession, text)
          } },
          { id: 'clear', label: t('terminal.view.clear'), separatorBefore: true, onSelect: () => { setMenu(null); clearSession(menuSession.id) } },
          ...(getSessionStatus(menuSession.id) === 'disconnected' || getSessionStatus(menuSession.id) === 'reconnecting' ? [
            { id: 'reconnect', label: t(getSessionStatus(menuSession.id) === 'reconnecting' ? 'terminal.view.reconnecting' : 'terminal.view.reconnect'), disabled: !canCreate || getSessionStatus(menuSession.id) === 'reconnecting', onSelect: () => { setMenu(null); void reconnectSession(menuSession.id) } }
          ] : []),
          { id: 'restart', label: t('terminal.view.restartTitle'), disabled: !canCreate || state.creating || getSessionStatus(menuSession.id) === 'reconnecting', onSelect: () => { setMenu(null); void restart(menuSession) } },
          { id: 'close', label: t('terminal.view.closeTerminal'), separatorBefore: true, onSelect: () => { setMenu(null); closeOne(menuSession.id) } },
          { id: 'close-others', label: t('terminal.view.closeOthers'), disabled: sessions.length < 2, onSelect: () => { setMenu(null); closeOtherSessions(menuSession.id, sessions.map(session => session.id)) } },
          { id: 'close-all', label: t('terminal.view.closeAll'), onSelect: () => { setMenu(null); closeAll() } }
        ]} />
      ) : null}
      {visible && renameTarget ? <PromptDialog title={t('terminal.view.renameTitle')} label={t('terminal.view.renameLabel')} initialValue={renameTarget.title} onConfirm={value => renameSession(renameTarget.id, value)} onClose={() => setRenaming(null)} /> : null}
    </div>
  )
}

/** 右侧列表项：终端图标 + 标题，激活高亮，退出置灰，悬停显示关闭 */
type TerminalMenuHandler = (session: TerminalSession, event: MouseEvent<HTMLElement> | KeyboardEvent<HTMLElement>) => void

function Item({ session, active, onMenu, onClose }: { session: TerminalSession; active: boolean; onMenu: TerminalMenuHandler; onClose: (id: string) => void }): JSX.Element {
  const t = useT()
  const dead = isSessionDead(session.id)
  const suffix = {
    running: '',
    disconnected: t('terminal.view.statusDisconnected'),
    exited: t('terminal.view.statusExited'),
    reconnecting: t('terminal.view.statusReconnecting')
  }[getSessionStatus(session.id)]
  return (
    <div
      role="tab"
      aria-selected={active}
      tabIndex={0}
      aria-haspopup="menu"
      title={t('terminal.view.itemTitle', { title: session.title, suffix })}
      className={`terminal-view__item${active ? ' is-active' : ''}${dead ? ' is-dead' : ''}`}
      onClick={() => setActiveSession(session.id)}
      onContextMenu={event => onMenu(session, event)}
      onKeyDown={event => {
        if (event.target !== event.currentTarget) return
        if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) onMenu(session, event)
        else if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); setActiveSession(session.id) }
      }}
    >
      <Icon name="terminal" size={16} />
      <span className="terminal-view__item-label">
        {session.title}{suffix}
      </span>
      <button
        type="button"
        className="terminal-view__item-close"
        aria-label={t('terminal.view.closeAria', { title: session.title })}
        onClick={(event) => {
          event.stopPropagation()
          onClose(session.id)
        }}
      >
        <Icon name="close" size={16} />
      </button>
    </div>
  )
}

/**
 * xterm 只能 open 一次；切换视图时只迁移已有 DOM，
 * 隐藏视图不认领挂载点，避免抢走当前视图的输出或焦点。
 * attached 标记由 store 的登记表持有，这里只读不写会话对象。
 */
function SessionSlot({ session, active, onMenu }: {
  session: TerminalSession
  active: boolean
  onMenu: TerminalMenuHandler
}): JSX.Element {
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const el = ref.current
    if (!active || !el) return
    if (!isSessionAttached(session.id)) {
      session.term.open(el)
      session.term.loadAddon(createTerminalScrollbarAddon())
      markSessionAttached(session.id)
    } else if (session.term.element && session.term.element.parentElement !== el) {
      el.appendChild(session.term.element)
      session.term.refresh(0, session.term.rows - 1)
    }
    session.term.focus()
  }, [active, session])
  useTerminalFit(ref, session, active)
  return <div ref={ref} className="terminal-view__session" style={{ display: active ? 'block' : 'none' }}
    onContextMenu={event => onMenu(session, event)}
    onKeyDown={event => {
      if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) onMenu(session, event)
    }} />
}
