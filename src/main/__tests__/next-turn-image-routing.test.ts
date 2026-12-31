import { afterEach, expect, test, vi } from 'vitest'
import type { NextTurnQueueEntry, NextTurnQueueEnvelope, NextTurnQueueScope } from '../../shared/next-turn-queue'
import type { SessionQueueDraft } from '../../shared/session-next-turn-api'
import { applyNextTurnQueueMutation, assertQueueEnvelope, emptyNextTurnQueue } from '../../shared/next-turn-queue-state'
import { mergePendingEntries } from '../../shared/next-turn-merge'
import { assertFrozenQueueRequest, freezeQueueRequest, QueueDispatchNotSentError } from '../next-turn-admission-protocol'
import { EngineQueueGateway, type QueueEnginePort } from '../next-turn-engine-gateway'
import { prepareRemoteChatBody } from '../engine/remote-workspace'

const scope: NextTurnQueueScope = { source: { mode: 'embedded', endpoint: '', accountId: null }, owner: 'work',
  tenantId: 'tenant', namespace: { id: 'ns', generation: 'g' }, taskId: 'work-task' }
const predecessor = { runId: 'run', attemptId: 'attempt', version: 2 }
const ready = { selection: 'explicit', state: 'ready' } as const
const ref = 'image-A'
const disabled = { selection: 'off', state: 'off' } as const
const submission: SessionQueueDraft = { draft: { text: '请补充描述', revision: 1, mentions: [] }, model: { kind: 'engine-default' },
  thinking: { kind: 'inherit' }, resources: { skills: { kind: 'inherit' }, mcpServers: { kind: 'inherit' }, knowledgeBases: { kind: 'inherit' } },
  attachments: [], imageGenerationModelRef: ref, imageDelegation: ready }

function fixture() {
  const signal = new AbortController().signal
  const root: { boundAgentId?: string | null; agentId?: string } = { boundAgentId: 'agent-A' }
  const config = { failProbe: false, accountId: null as string | null, transportFails: false }
  const models = [ref, 'image-B'].map(id => ({ id, modelId: 'shared-name', provider: 'gateway:provider', modelKind: 'image', isEnabled: true }))
  const sent: string[] = []
  const port: QueueEnginePort = {
    snapshot: () => ({ mode: 'embedded', phase: 'ready', baseUrl: 'http://localhost', instanceId: 'test',
      accountId: config.accountId } as ReturnType<QueueEnginePort['snapshot']>),
    signal: () => signal, headers: async () => ({}), allowed: path => path, remoteBody: prepareRemoteChatBody,
    request: async input => {
      const ok = (data: unknown) => ({ ok: true, code: 200, message: '', data: data as never })
      switch (input.path) {
        case '/chat/admission/context': return ok({ protocolVersion: 1, tenantId: scope.tenantId, namespace: scope.namespace,
          sessionId: scope.taskId, predecessor, transport: { toolProfile: 'general', runLifetime: 'durable', subagentProtocol: 2 },
          root: { ...predecessor, status: 'succeeded', workspacePaths: [], ...root } })
        case '/models': return ok(models)
        case '/model-gateways/capabilities': return config.failProbe ? { ok: false, code: 503, data: null as never, message: 'timeout' }
          : ok({ standaloneImageGeneration: true, delegatedImageGeneration: true })
        default: throw new Error('Unexpected request: ' + input.path)
      }
    },
    fetch: async (_url, init) => {
      sent.push(String(init?.body))
      if (config.transportFails) throw new Error('response lost after POST')
      return new Response('', { status: 200 })
    }
  }
  return { root, models, config, sent, signal, gateway: new EngineQueueGateway(port) }
}
const wireFor = (body: Record<string, unknown>) => assertFrozenQueueRequest(scope, freezeQueueRequest(scope, body, 1, predecessor))
const asPending = (id: string, envelope: NextTurnQueueEnvelope): NextTurnQueueEntry => ({ id, revision: 1, createdAt: 1, updatedAt: 1, phase: 'pending', envelope })
afterEach(() => vi.unstubAllGlobals())

test('the trusted session binding and client intent are distinct through edit, merge and frozen dispatch', async () => {
  const { gateway, signal, sent } = fixture()
  const context = await gateway.context(scope)
  const all: NextTurnQueueEntry[] = []
  for (const agentId of [undefined, '', 'agent-B']) {
    const queued = await gateway.envelope(scope, { ...submission, agentId })
    expect(queued.agent).toEqual({ primaryAgentId: 'agent-A', requestedAgentId: agentId ?? null, collaborators: [] })
    const edited = await gateway.editDraft(queued, { ...submission.draft, text: '更正描述', revision: 2 })
    expect(edited.agent).toEqual(queued.agent)
    all.push(asPending('id-' + all.length, edited))
    const body = await gateway.prepare(scope, JSON.parse(JSON.stringify(edited)), context)
    if (agentId === undefined) expect(body).not.toHaveProperty('agentId')
    else expect(body).toHaveProperty('agentId', agentId)
    expect(body).toMatchObject({ imageGenerationModelRef: ref, imageDelegation: ready })
    const wire = wireFor(body)
    await gateway.submit(scope, wire, signal, edited)
    expect(sent.at(-1)).toBe(wire)
  }
  expect(mergePendingEntries(all)).toBeNull()
  expect(mergePendingEntries([all[0], { ...all[0], id: 'same' }])).toMatchObject({ agent: { requestedAgentId: null } })
  const old = structuredClone(all[0].envelope)
  delete old.agent.requestedAgentId
  delete old.imageDelegation
  expect(await gateway.prepare(scope, old, context)).toMatchObject({ agentId: 'agent-A', imageGenerationModelRef: ref })
})

test('legacy agentId may be empty; boundAgentId null is authoritative, unknown or stale bindings cannot authorize a switch', async () => {
  const { gateway, signal, root, config, sent } = fixture()
  delete root.boundAgentId
  root.agentId = ''
  const legacy = await gateway.envelope(scope, { ...submission, imageDelegation: disabled, imageGenerationModelRef: undefined })
  expect(legacy.agent.primaryAgentId).toBeNull()
  root.agentId = 'not-the-current-binding'
  root.boundAgentId = null
  const context = await gateway.context(scope)
  const noImage = await gateway.prepare(scope, legacy, context)
  expect(noImage).toMatchObject({ imageDelegation: disabled })
  expect(noImage).not.toHaveProperty('agentId')
  expect(noImage).not.toHaveProperty('imageGenerationModelRef')
  const queued = await gateway.envelope(scope, { ...submission, agentId: '' })
  const wire = wireFor(await gateway.prepare(scope, queued, context))
  root.boundAgentId = 'changed'
  await expect(gateway.prepare(scope, queued, context)).rejects.toThrow('绑定已变化')
  await expect(gateway.submit(scope, wire, signal, queued)).rejects.toThrow(QueueDispatchNotSentError)
  config.accountId = 'other-account'
  await expect(gateway.prepare(scope, queued, context)).rejects.toThrow('账号')
  expect(sent).toEqual([])
})

test('mismatched metadata, altered wire, duplicate IDs and explicit choice substitution fail before POST', async () => {
  const { gateway, models, sent, signal } = fixture()
  const context = await gateway.context(scope)
  const envelope = await gateway.envelope(scope, submission)
  for (const changes of [
    { imageDelegation: disabled }, { imageDelegation: { ...ready, token: 'extra' } }, { imageGenerationModelRef: undefined },
    { imageDelegation: { selection: 'bogus', state: 'ready' } }, { agent: { ...envelope.agent, requestedAgentId: ' padded ' } }
  ]) expect(() => assertQueueEnvelope({ ...envelope, ...changes }, scope)).toThrow()
  const prepared = await gateway.prepare(scope, envelope, context)
  for (const override of [{ imageGenerationModelRef: 'image-B' }, { agentId: '' }, { imageDelegation: disabled }]) {
    await expect(gateway.submit(scope, wireFor({ ...prepared, ...override }), signal, envelope)).rejects.toThrow('未发送')
  }
  const [original] = models.splice(0, 1)
  await expect(gateway.prepare(scope, envelope, context)).rejects.toThrow('不可用')
  models.push(original, original)
  await expect(gateway.prepare(scope, envelope, context)).rejects.toThrow('不可用')
  expect(sent).toEqual([])
})

test('pre-POST failure returns the same entry to paused pending, but POST uncertainty is never released this way', async () => {
  const { gateway, config, signal, sent } = fixture()
  const context = await gateway.context(scope)
  const envelope = await gateway.envelope(scope, submission)
  const frozen = freezeQueueRequest(scope, await gateway.prepare(scope, envelope, context), 1, predecessor)
  const wire = assertFrozenQueueRequest(scope, frozen)
  let state = emptyNextTurnQueue(scope)
  state = applyNextTurnQueueMutation(state, 0, { kind: 'enqueue', id: 'entry', envelope, at: 1 })
  expect(() => applyNextTurnQueueMutation(state, state.revision, { kind: 'edit', id: 'entry', entryRevision: 1,
    envelope: { ...envelope, imageGenerationModelRef: 'image-B' }, at: 2 })).toThrow('不能在编辑或合并时替换')
  state = applyNextTurnQueueMutation(state, state.revision, { kind: 'claim', id: 'entry', entryRevision: 1, frozen, at: 2 })
  config.failProbe = true
  await expect(gateway.submit(scope, wire, signal, envelope)).rejects.toThrow(QueueDispatchNotSentError)
  expect(sent).toEqual([])
  state = applyNextTurnQueueMutation(state, state.revision, { kind: 'not-submitted', id: 'entry', reason: '能力暂时不可用', at: 3 })
  expect(state.paused).toBe(true)
  expect(state.entries).toHaveLength(1)
  expect(state.entries[0]).toMatchObject({ phase: 'pending', id: 'entry', envelope })
  expect(state.entries[0]).not.toHaveProperty('frozen')
  config.failProbe = false
  config.transportFails = true
  await expect(gateway.submit(scope, wire, signal, envelope)).rejects.toThrow('response lost after POST')
  expect(sent).toEqual([wire])
})

test('remote forwarding projects only enums; invalid diagnostics cannot authorize a ref', async () => {
  const request = vi.fn(async () => Response.json({ code: 200, data: { runs: [] } }))
  vi.stubGlobal('fetch', request)
  const context = { baseUrl: 'http://localhost', configuredRoot: '', signal: new AbortController().signal, headers: {} }
  const body = { message: '正文', sessionId: scope.taskId, agentId: '', imageGenerationModelRef: ref }
  const valid = await prepareRemoteChatBody({ ...body, imageDelegation: { ...ready, token: 'do-not-send' } }, context)
  expect(valid).toMatchObject({ agentId: '', imageGenerationModelRef: ref })
  expect(valid.imageDelegation).toEqual(ready)
  for (const imageDelegation of [disabled, null, { selection: 'bad', state: 'ready' }]) {
    await expect(prepareRemoteChatBody({ ...body, imageDelegation }, context)).rejects.toThrow('出图配置不一致')
  }
  expect(request).toHaveBeenCalledTimes(1)
})
