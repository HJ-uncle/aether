import { describe, expect, it } from 'vitest'
import { reducePayload } from '../engine/chat-payload'
import { mergeContinuationAssistantSegments } from '../engine/chat-timeline'
import { commandJobDisplayLabel, commandToolState, exportCommandJob } from '../engine/command-job-state'
import type { ChatMessage } from '../engine/useChat'
import { serializeMessages } from '../../features/conversation/shared/message-export'
import { defaultRunningDeliveryMode } from '../../features/conversation/shared/root-followup'
import { sessionMessagePresentation, sessionMessageTimeline } from '../../features/conversation/message-timeline'
import { hasRunningProcessSection, sessionProcessSections } from '../../features/conversation/process-sections'
import { canLinkSandboxEscalation, pairEscalationRetryIds } from '../../features/conversation/sandbox-escalation-chain'
import type { CommandJobSnapshot } from '@shared/command-job'

function baseAssistant(overrides: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id: 'msg-1',
    role: 'assistant',
    content: '',
    thinking: '',
    tools: [],
    items: [],
    status: 'streaming',
    createdAt: 1000,
    ...overrides
  }
}

function makeCommandJob(overrides: Partial<CommandJobSnapshot> = {}): CommandJobSnapshot {
  return {
    schemaVersion: 1,
    jobId: 'job-1',
    sessionId: 'sess-1',
    ownerSessionId: 'sess-1',
    version: 1,
    status: 'succeeded',
    command: 'powershell.exe',
    args: ['-NoProfile', '-Command', 'Add-Type -AssemblyName System.Drawing'],
    cwd: 'D:\\workspace',
    background: false,
    createdAt: 1000,
    updatedAt: 2000,
    exitCode: 0,
    signal: null,
    cursor: 1,
    earliestCursor: 0,
    ...overrides
  }
}

describe('P0: multi-step text/thinking separation and chronological export', () => {
  it('keeps intra-step streaming seamless while inserting paragraph breaks across tool boundaries', () => {
    let msg = baseAssistant()
    msg = reducePayload(msg, { thinking: 'Step 1 ' })
    msg = reducePayload(msg, { thinking: 'thinking.' })
    msg = reducePayload(msg, { content: '开始裁切：' })
    msg = reducePayload(msg, { content: '先运行脚本。' })
    msg = reducePayload(msg, { toolCall: { id: 'tool-1', name: 'execute_cmd', args: { command: 'powershell.exe' } } })
    msg = reducePayload(msg, { toolResult: { id: 'tool-1', name: 'execute_cmd', result: '{}', success: false } })
    msg = reducePayload(msg, { thinking: 'Now retry unsandboxed.' })
    msg = reducePayload(msg, { content: '沙箱拦截，改用宿主执行。' })

    expect(msg.thinking).toBe('Step 1 thinking.\n\nNow retry unsandboxed.')
    expect(msg.content).toBe('开始裁切：先运行脚本。\n\n沙箱拦截，改用宿主执行。')
  })

  it('separates continuation content and thinking unless resuming mid-text after max_tokens', () => {
    const prev = baseAssistant({
      id: 'm1',
      runId: 'run-1',
      attemptId: 'att-1',
      content: '第一步说明：',
      thinking: 'First thought.',
      items: [
        { kind: 'thinking', text: 'First thought.' },
        { kind: 'content', text: '第一步说明：' },
        { kind: 'tool', id: 't1' }
      ],
      tools: [{ id: 't1', name: 'execute_cmd', args: '{}', result: '', state: 'done' }]
    })
    const next = baseAssistant({
      id: 'm2',
      runId: 'run-1',
      attemptId: 'att-2',
      content: '审批恢复后继续。',
      thinking: 'Resumed thought.',
      items: [
        { kind: 'thinking', text: 'Resumed thought.' },
        { kind: 'content', text: '审批恢复后继续。' }
      ]
    })
    const merged = mergeContinuationAssistantSegments([prev, next], {
      runId: 'run-1',
      previousAttemptId: 'att-1',
      previousMessageId: 'm1',
      attemptId: 'att-2',
      messageId: 'm2'
    })
    expect(merged).toHaveLength(1)
    expect(merged[0].content).toBe('第一步说明：\n\n审批恢复后继续。')
    expect(merged[0].thinking).toBe('First thought.\n\nResumed thought.')

    const truncatedPrev = baseAssistant({
      id: 'm3',
      runId: 'run-2',
      attemptId: 'att-1',
      run: { runId: 'run-2', sessionId: 's', turnId: 't', userMessageId: 'u', assistantMessageId: 'm3', status: 'failed', stopReason: 'max_tokens', modelId: 'm', workspacePaths: [], createdAt: 1, updatedAt: 1, version: 1, pending: [] },
      content: 'const x = ',
      items: [{ kind: 'content', text: 'const x = ' }]
    })
    const truncatedNext = baseAssistant({
      id: 'm4',
      runId: 'run-2',
      attemptId: 'att-2',
      content: '42',
      items: [{ kind: 'content', text: '42' }]
    })
    const seamless = mergeContinuationAssistantSegments([truncatedPrev, truncatedNext], {
      runId: 'run-2',
      previousAttemptId: 'att-1',
      previousMessageId: 'm3',
      attemptId: 'att-2',
      messageId: 'm4'
    })
    expect(seamless[0].content).toBe('const x = 42')
  })

  it('exports assistant messages in chronological item order and distinguishes sandbox-blocked vs elevated commands', () => {
    const blockedJob = makeCommandJob({
      jobId: 'job-blocked',
      sandbox: {
        requestedMode: 'workspace-write',
        effectiveMode: 'workspace-write',
        enforced: true,
        mechanism: 'windows-appcontainer',
        blocked: true,
        blockedCategory: 'language_mode'
      }
    })
    const elevatedJob = makeCommandJob({
      jobId: 'job-elevated',
      sandbox: {
        requestedMode: 'none',
        effectiveMode: 'none',
        enforced: false,
        mechanism: 'none'
      }
    })
    expect(commandToolState(blockedJob)).toBe('error')
    expect(commandJobDisplayLabel(blockedJob)).toContain('沙箱')
    expect(exportCommandJob(blockedJob)).toContain('language_mode')
    expect(exportCommandJob(elevatedJob)).toContain('宿主提权')

    const message = baseAssistant({
      status: 'done',
      thinking: 'Check crop\n\nRetry elevated',
      content: '先尝试裁切。\n\n提权后完成。',
      tools: [
        { id: 't1', name: 'execute_cmd', args: JSON.stringify({ command: 'powershell.exe' }), result: '', state: 'error', commandJob: blockedJob },
        { id: 't2', name: 'execute_cmd', args: JSON.stringify({ command: 'powershell.exe', unsandboxed: true }), result: '', state: 'done', commandJob: elevatedJob }
      ],
      items: [
        { kind: 'thinking', text: 'Check crop' },
        { kind: 'content', text: '先尝试裁切。' },
        { kind: 'tool', id: 't1' },
        { kind: 'thinking', text: 'Retry elevated' },
        { kind: 'tool', id: 't2' },
        { kind: 'content', text: '提权后完成。' }
      ]
    })
    const exported = serializeMessages([message])
    const idxFirstText = exported.indexOf('先尝试裁切。')
    const idxBlocked = exported.indexOf('job-blocked')
    const idxElevated = exported.indexOf('job-elevated')
    const idxFinalText = exported.indexOf('提权后完成。')
    expect(idxFirstText).toBeGreaterThan(-1)
    expect(idxBlocked).toBeGreaterThan(idxFirstText)
    expect(idxElevated).toBeGreaterThan(idxBlocked)
    expect(idxFinalText).toBeGreaterThan(idxElevated)
  })
})

describe('P1: smart default delivery mode during active runs', () => {
  it('defaults to current for healthy or waiting runs, and switches to next on errors, sandbox blocks, image batches, or pending queue', () => {
    const healthyRun = { runId: 'run-1', status: 'running' as const }
    const healthyMsg = baseAssistant({ runId: 'run-1', tools: [{ id: 't1', name: 'read_file', args: '{}', result: '', state: 'done' }] })

    expect(defaultRunningDeliveryMode({ messages: [healthyMsg], run: healthyRun, queuedCount: 0 })).toBe('current')
    expect(defaultRunningDeliveryMode({ messages: [healthyMsg], run: { runId: 'run-1', status: 'waiting' }, queuedCount: 0 })).toBe('current')
    expect(defaultRunningDeliveryMode({ messages: [healthyMsg], run: healthyRun, queuedCount: 1 })).toBe('next')
    expect(defaultRunningDeliveryMode({
      messages: [healthyMsg],
      run: { runId: 'run-1', status: 'running', imageBatch: { frames: [{ index: 1, prompt: 'a', state: 'succeeded', assetId: 'a1' }] } }
    })).toBe('next')

    const erroredMsg = baseAssistant({
      runId: 'run-1',
      tools: [{ id: 't2', name: 'execute_cmd', args: '{}', result: '', state: 'error' }]
    })
    expect(defaultRunningDeliveryMode({ messages: [erroredMsg], run: healthyRun })).toBe('next')

    const sandboxBlockedMsg = baseAssistant({
      runId: 'run-1',
      tools: [{
        id: 't3',
        name: 'execute_cmd',
        args: '{}',
        result: '',
        state: 'done',
        commandJob: makeCommandJob({
          sandbox: {
            requestedMode: 'workspace-write',
            effectiveMode: 'workspace-write',
            enforced: true,
            mechanism: 'windows-appcontainer',
            blocked: true,
            blockedCategory: 'language_mode'
          }
        })
      }]
    })
    expect(defaultRunningDeliveryMode({ messages: [sandboxBlockedMsg], run: healthyRun })).toBe('next')
  })
})

describe('P2 Step 1 & 2: Turn->Item reduction and collapsible process narration', () => {
  it('reclassifies pre-tool narration via turnItem events and folds it inside one collapsible ProcessSection', () => {
    let msg = baseAssistant()
    msg = reducePayload(msg, { turnItem: { itemId: 't1:w0:i0:reasoning', kind: 'reasoning', phase: 'started', role: 'process' } })
    msg = reducePayload(msg, { thinking: '先生成两张图再检查。' })
    msg = reducePayload(msg, { turnItem: { itemId: 't1:w0:i0:text', kind: 'answer', phase: 'started' } })
    msg = reducePayload(msg, { content: '生成完成，现在裁切为精确 4:3：' })
    msg = reducePayload(msg, { turnItem: { itemId: 't1:w0:i0:reasoning', kind: 'reasoning', phase: 'completed', role: 'process' } })
    msg = reducePayload(msg, { turnItem: { itemId: 't1:w0:i0:text', kind: 'narration', phase: 'completed', role: 'process' } })
    msg = reducePayload(msg, { toolStart: { toolCallId: 'cmd-1', name: 'execute_cmd', args: { command: 'powershell.exe' } } })
    msg = reducePayload(msg, { toolResult: { id: 'cmd-1', name: 'execute_cmd', result: '{}', success: false } })
    msg = reducePayload(msg, { turnItem: { itemId: 't1:w0:i1:text', kind: 'answer', phase: 'started' } })
    msg = reducePayload(msg, { content: '已完成两张原生 2K 4:3 图片。' })
    msg = reducePayload(msg, { turnItem: { itemId: 't1:w0:i1:text', kind: 'answer', phase: 'completed', role: 'answer' } })
    msg = { ...msg, status: 'done' }

    const timeline = sessionMessageTimeline(msg)
    const presentation = sessionMessagePresentation(timeline, undefined, undefined, false)
    expect(presentation).toHaveLength(2)
    expect(presentation[0].kind).toBe('process')
    expect(presentation[1]).toMatchObject({ kind: 'answer', text: '已完成两张原生 2K 4:3 图片。' })

    const processSeg = presentation[0]
    if (processSeg.kind !== 'process') throw new Error('expected process segment')
    const sections = sessionProcessSections(processSeg.segments)
    // Process narration stays inside the single collapsible ProcessSection (not spilled out).
    expect(sections).toHaveLength(1)
    expect(sections[0].kind).toBe('section')
    if (sections[0].kind === 'section') {
      expect(sections[0].narrationCount).toBe(1)
      expect(sections[0].toolCount).toBe(1)
    }
  })

  it('auto-classifies pre-tool prose as process narration for legacy engines without turnItem frames', () => {
    let msg = baseAssistant()
    msg = reducePayload(msg, { content: '先核实上一步状态：' })
    msg = reducePayload(msg, { toolStart: { toolCallId: 'list-1', name: 'list_files', args: {} } })
    msg = reducePayload(msg, { toolResult: { id: 'list-1', name: 'list_files', result: '[]', success: true } })
    msg = { ...msg, status: 'done' }

    const timeline = sessionMessageTimeline(msg)
    const presentation = sessionMessagePresentation(timeline, undefined, undefined, false)
    // Interrupted after tool without final answer: pre-tool narration must NOT be promoted to an answer.
    expect(presentation.some(seg => seg.kind === 'answer')).toBe(false)
    expect(presentation).toHaveLength(1)
    expect(presentation[0].kind).toBe('process')
    if (presentation[0].kind === 'process') {
      const sections = sessionProcessSections(presentation[0].segments)
      expect(sections).toHaveLength(1)
      expect(sections[0].kind).toBe('section')
    }
  })
})

describe('P2 Step 3: sandbox-blocked -> elevated retry linked chain', () => {
  it('links sandbox-blocked command and its unsandboxed retry across intermediate thinking/narration into one expandable chain', () => {
    const blockedJob: CommandJobSnapshot = {
      schemaVersion: 1,
      jobId: 'job-sbx-1',
      sessionId: 's1',
      ownerSessionId: 's1',
      version: 2,
      status: 'failed',
      command: 'powershell.exe',
      args: ['-NoProfile', '-Command', 'Add-Type -AssemblyName System.Drawing'],
      cwd: 'D:\\work',
      background: false,
      exitCode: 0,
      signal: null,
      createdAt: 1,
      updatedAt: 2,
      cursor: 1,
      earliestCursor: 0,
      sandbox: {
        requestedMode: 'workspace-write',
        effectiveMode: 'workspace-write',
        mechanism: 'windows-appcontainer',
        enforced: true,
        blocked: true,
        blockedCategory: 'language_mode'
      }
    }
    const elevatedJob: CommandJobSnapshot = {
      ...blockedJob,
      jobId: 'job-host-2',
      status: 'succeeded',
      sandbox: {
        requestedMode: 'none',
        effectiveMode: 'none',
        mechanism: 'none',
        enforced: false
      }
    }
    const blockedTool = {
      id: 'cmd-1',
      name: 'execute_cmd',
      args: JSON.stringify({ command: 'powershell.exe', args: ['-NoProfile', '-Command', 'Add-Type -AssemblyName System.Drawing'] }),
      result: '',
      state: 'error' as const,
      commandJob: blockedJob
    }
    const retryTool = {
      id: 'cmd-2',
      name: 'execute_cmd',
      args: JSON.stringify({
        command: 'powershell.exe',
        args: ['-NoProfile', '-Command', 'Add-Type -AssemblyName System.Drawing'],
        unsandboxed: true,
        escalationReason: 'ConstrainedLanguage blocked System.Drawing'
      }),
      result: '',
      state: 'done' as const,
      commandJob: elevatedJob
    }
    const msg = baseAssistant({
      status: 'done',
      tools: [blockedTool, retryTool],
      items: [
        { kind: 'content', text: '现在裁切为精确 4:3：', role: 'process', phase: 'completed' },
        { kind: 'tool', id: 'cmd-1' },
        { kind: 'thinking', text: 'ConstrainedLanguage blocked Add-Type, retry unsandboxed.' },
        { kind: 'content', text: '沙箱受限，申请宿主提权执行：', role: 'process', phase: 'completed' },
        { kind: 'tool', id: 'cmd-2' },
        { kind: 'content', text: '裁切已完成。', role: 'answer', phase: 'completed' }
      ]
    })

    const timeline = sessionMessageTimeline(msg)
    const presentation = sessionMessagePresentation(timeline, undefined, undefined, false)
    expect(presentation).toHaveLength(2)
    expect(presentation[1]).toMatchObject({ kind: 'answer', text: '裁切已完成。' })

    const processSeg = presentation[0]
    if (processSeg.kind !== 'process') throw new Error('expected process segment')
    const sections = sessionProcessSections(processSeg.segments)
    expect(sections).toHaveLength(1)
    const section = sections[0]
    if (section.kind !== 'section') throw new Error('expected section')

    const chain = section.segments.find(item => item.kind === 'escalation-chain')
    expect(chain).toBeDefined()
    if (!chain || chain.kind !== 'escalation-chain') throw new Error('expected escalation-chain')
    expect(chain.blocked.id).toBe('cmd-1')
    expect(chain.retry.id).toBe('cmd-2')
    expect(chain.blockedCategory).toBe('language_mode')
    expect(chain.escalationReason).toBe('ConstrainedLanguage blocked System.Drawing')
    expect(chain.between.map(item => item.kind)).toEqual(['thinking', 'content'])
    // Neither standalone blocked nor retry remains unlinked in the section.
    expect(section.segments.filter(item => item.kind === 'tools' || item.kind === 'tool')).toHaveLength(0)

    // Export links the retry back to the sandbox-blocked job.
    expect(pairEscalationRetryIds(msg.tools).get('cmd-2')?.id).toBe('cmd-1')
    const exported = serializeMessages([msg])
    expect(exported).toContain('job-sbx-1')

    // Running/waiting retry inside an escalation chain still reports the section as running.
    const waitingRetry = { ...retryTool, state: 'waiting' as const }
    const waitingMsg = { ...msg, status: 'streaming' as const, tools: [blockedTool, waitingRetry] }
    const waitingPres = sessionMessagePresentation(sessionMessageTimeline(waitingMsg), undefined, undefined, true)
    const waitingProc = waitingPres[0]
    if (waitingProc.kind !== 'process') throw new Error('expected waiting process')
    expect(hasRunningProcessSection(sessionProcessSections(waitingProc.segments), false)).toBe(true)

    // Different executables must never be falsely linked.
    const unrelatedRetry = {
      ...retryTool,
      id: 'cmd-node',
      args: JSON.stringify({ command: 'node', args: ['-v'], unsandboxed: true, escalationReason: 'other' }),
      commandJob: { ...elevatedJob, jobId: 'job-node', command: 'node', args: ['-v'] }
    }
    expect(canLinkSandboxEscalation(blockedTool, unrelatedRetry, false)).toBe(false)
  })
})
