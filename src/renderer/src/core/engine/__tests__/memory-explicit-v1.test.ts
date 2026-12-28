import { describe, expect, it } from 'vitest'
import { parseMemoryPreferences, parseMemorySettings } from '../memory'
import { buildToolResponse, normalizePending, normalizePendingPermission, pendingKindLabel } from '../pending'
import { permissionPresentation } from '../../../features/interactions/permission-presentation'

describe('renderer memory policy v1 and memory_change confirmation protocol', () => {
  it('parses v1 mode and memoryPolicyVersion while staying backward compatible with legacy payloads', () => {
    expect(parseMemoryPreferences({ globalEnabled: false, sessionDefaultEnabled: true, enabled: true, mode: 'explicit', memoryPolicyVersion: 1 }))
      .toEqual({ globalEnabled: false, sessionDefaultEnabled: true, enabled: true, mode: 'explicit', memoryPolicyVersion: 1 })
    expect(parseMemoryPreferences({ globalEnabled: false, sessionDefaultEnabled: false, enabled: true }))
      .toEqual({ globalEnabled: false, sessionDefaultEnabled: false, enabled: true })

    expect(parseMemorySettings({
      sessionId: 's1', memoryScope: 'off', effectiveScope: 'off', enabled: true,
      globalEnabled: false, sessionDefaultEnabled: true, sessionOverride: null, sessionEnabled: false,
      effectiveScopes: [], mode: 'explicit', memoryPolicyVersion: 1
    }, 's1')).toMatchObject({ mode: 'explicit', memoryPolicyVersion: 1, effectiveScopes: [] })
  })

  it('normalizes memory_change permission frames, ignores ask_user alias, and preserves exact sealed option IDs', () => {
    const aliasAsk = normalizePending({
      ask_user: {
        toolCallId: 'tc-mem-1',
        question: '确认记住？',
        options: ['remember:session', 'remember:global', 'cancel']
      }
    })
    expect(aliasAsk).toBeNull()

    const pending = normalizePendingPermission({
      requestId: 'tc-mem-1',
      toolName: 'remember',
      description: '确认记住以下内容？',
      args: { content: '默认使用简体中文', type: 'preference', tags: ['lang'] },
      options: ['remember:session', 'remember:global', 'cancel'],
      memoryChange: {
        action: 'remember',
        summary: '默认使用简体中文',
        memoryType: 'preference',
        options: [
          { id: 'remember:session', label: '仅在本会话记住', action: 'remember', scope: 'session' },
          { id: 'remember:global', label: '记住到所有会话（全局）', action: 'remember', scope: 'global' },
          { id: 'cancel', label: '取消', action: 'cancel' }
        ],
        expiresAt: Date.now() + 60_000
      }
    })
    expect(pending).not.toBeNull()
    expect(pendingKindLabel(pending!)).toBe('记忆体')
    expect(pending!.options.map(o => o.value)).toEqual(['remember:session', 'remember:global', 'cancel'])
    expect(buildToolResponse(pending!, ['remember:global'])).toEqual({
      toolCallId: 'tc-mem-1',
      name: 'remember',
      output: 'remember:global'
    })

    const pres = permissionPresentation(pending!)
    expect(pres.title).toBe('确认写入记忆体')
    expect(pres.destructive).toBe(false)
    expect(pres.fields).toContainEqual({ label: '记忆体内容', value: '默认使用简体中文' })
    expect(pres.fields).toContainEqual({ label: '类型', value: '偏好' })
  })

  it('presents update diffs and destructive forget confirmations accurately', () => {
    const updatePending = normalizePendingPermission({
      requestId: 'tc-upd-1',
      toolName: 'remember',
      description: '确认更新记忆体？',
      memoryChange: {
        action: 'update',
        summary: '缩进用 2 个空格',
        previousSummary: '缩进用 Tab',
        memoryType: 'preference',
        options: [
          { id: 'update:session:n1', label: '更新到本会话', action: 'update', scope: 'session', targetId: 'n1' },
          { id: 'cancel', label: '取消', action: 'cancel' }
        ],
        expiresAt: Date.now() + 60_000
      }
    })!
    const updatePres = permissionPresentation(updatePending)
    expect(updatePres.title).toBe('确认更新记忆体')
    expect(updatePres.destructive).toBe(false)
    expect(updatePres.fields).toContainEqual({ label: '记忆体内容', value: '缩进用 2 个空格', previous: '缩进用 Tab' })

    const forgetPending = normalizePendingPermission({
      requestId: 'tc-del-1',
      toolName: 'forget',
      description: '确认忘记？',
      memoryChange: {
        action: 'forget',
        summary: '临时测试偏好',
        memoryType: 'fact',
        options: [
          { id: 'forget:session:n2', label: '删除这条会话记忆体', action: 'forget', scope: 'session', targetId: 'n2' },
          { id: 'cancel', label: '取消', action: 'cancel' }
        ],
        expiresAt: Date.now() + 60_000
      }
    })!
    const forgetPres = permissionPresentation(forgetPending)
    expect(forgetPres.title).toBe('确认忘记记忆体')
    expect(forgetPres.destructive).toBe(true)
  })
})
