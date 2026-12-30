import { expect, test } from 'vitest'
import { normalizeSessionState } from '../sessions/state'
import { dispatchChatRequest } from '../../core/engine/chat-send-request'
import { queueEntryDraft, queueSubmission } from '../../core/engine/session-queue-entry'
import { followupSelectionLimitation, queuedRootFollowupLimitation } from '../conversation/next-turn-queue'
import type { NextTurnQueueEntry, NextTurnQueueEnvelope } from '@shared/next-turn-queue'

const sessionId = 'work-fixture'
const ready = { selection: 'explicit', state: 'ready' } as const
const image = { imageGenerationModelRef: 'image-A', imageDelegation: ready }
function pending(agentId?: string): NextTurnQueueEntry {
  const { agentId: requested, ...draft } = queueSubmission('补充普通文本', { sessionId, agentId, ...image })
  const envelope: NextTurnQueueEnvelope = { ...draft, workspace: { kind: 'local-workspace', identity: 'ws' },
    agent: { primaryAgentId: 'agent-A', requestedAgentId: requested ?? null, collaborators: [] },
    memory: { kind: 'inherit' }, security: { policy: 'engine-session' }, attachments: [] }
  return { id: 'entry', revision: 1, phase: 'pending', createdAt: 1, updatedAt: 1, envelope }
}

for (const choice of [undefined, '', 'agent-B']) {
  test(`home and session round-trip, direct /chat and editable queue preserve ${JSON.stringify(choice)}`, async () => {
    const initial = { homeAgentId: choice, tasks: [{ id: sessionId, title: '任务', createdAt: 1, agentId: choice }] }
    const reload = normalizeSessionState(JSON.parse(JSON.stringify(normalizeSessionState(initial))))
    expect(reload.homeAgentId).toBe(choice)
    expect(reload.tasks[0].agentId).toBe(choice)
    const bodies: Record<string, unknown>[] = []
    for (const remote of [true, false]) {
      await dispatchChatRequest(async body => { bodies.push(body) }, '正文', { ...image, agentId: reload.tasks[0].agentId, sessionId }, remote)
    }
    for (const wire of [...bodies, queueSubmission('排队', { ...image, agentId: choice, sessionId }), queueEntryDraft(pending(choice))]) {
      if (choice === undefined) expect(wire).not.toHaveProperty('agentId')
      else expect(wire).toHaveProperty('agentId', choice)
      expect(wire).toMatchObject(image)
    }
  })
}

test('missing or malformed legacy choices do not become an explicit unbind', () => {
  for (const value of [null, '   ', ' padded ', 0, {}]) {
    const restored = normalizeSessionState({ homeAgentId: value, tasks: [{ id: sessionId, title: '任务', createdAt: 1, agentId: value }] })
    expect(restored).not.toHaveProperty('homeAgentId')
    expect(restored.tasks[0]).not.toHaveProperty('agentId')
  }
})

test('immediate text keeps the effective binding; changes to Agent, media connection, base or parameters need a new turn', () => {
  const run = { boundAgentId: 'agent-A', requestConfig: { ...image } }
  expect(followupSelectionLimitation(run)).toBe('')
  expect(followupSelectionLimitation(run, 'agent-A', { image: { kind: 'explicit', connectionId: 'image-A' } })).toBe('')
  expect(followupSelectionLimitation(run, undefined, { image: { kind: 'explicit', connectionId: 'image-B' } })).toContain('下一轮')
  expect(followupSelectionLimitation(run, undefined, { image: { kind: 'off' } })).toContain('下一轮')
  expect(followupSelectionLimitation({ boundAgentId: null, requestConfig: { agentId: 'stale' } }, '')).toBe('')
  expect(followupSelectionLimitation({ requestConfig: { agentId: 'agent-A' } }, '')).toContain('下一轮')
  for (const choice of [undefined, 'agent-A']) expect(queuedRootFollowupLimitation(pending(choice), { run })).toBe('')
  for (const choice of ['', 'agent-B']) expect(queuedRootFollowupLimitation(pending(choice), { run })).toContain('下一轮')
  const entry = pending()
  for (const override of [
    { imageGenerationModelRef: 'image-B' }, { mediaTurnOverrides: { version: 1 } }, { imageEditBase: {} },
    { imageGenerationModelRef: undefined, imageDelegation: { selection: 'explicit', state: 'missing' } }
  ]) {
    const envelope = { ...entry.envelope, ...override } as NextTurnQueueEnvelope
    expect(queuedRootFollowupLimitation({ ...entry, envelope }, { run })).not.toBe('')
  }
})
