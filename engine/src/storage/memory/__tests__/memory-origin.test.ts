import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { MemoryConsolidator } from '../consolidation.js'
import { closeMemoryDb, getMemoryDb, initMemoryDb } from '../db.js'
import { trackMemoryExtraction } from '../extraction-coordinator.js'
import { MemoryRevisionConflict, SQLiteMemoryManager } from '../memory-manager.js'
import { MEMORY_SCHEMA } from '../schema.js'
import { AUTOMATIC_ORIGINS, type MemoryContext, type MemoryNode, type MemoryOrigin } from '../types.js'

const manager = new SQLiteMemoryManager()
const session = { tenantId: 't', scope: 'session', sessionId: 's' } as const
const global = { tenantId: 't', scope: 'global', sessionId: '' } as const
const explicit = { ...session, origins: ['explicit'] } as const
const automatic = { ...session, origins: AUTOMATIC_ORIGINS }
const ids = (nodes: MemoryNode[]) => nodes.map(node => node.id)

beforeAll(() => initMemoryDb(MEMORY_SCHEMA))
beforeEach(async () => { await getMemoryDb().execute('DELETE FROM memory_nodes') })
afterAll(async () => { await closeMemoryDb() })

async function seed(origin: MemoryOrigin, summary: string, context: MemoryContext = session, timestamp = 1) {
  const input = { type: 'fact' as const, summary, timestamp, tags: ['shared', summary], importance: 0.8 }
  if (origin === 'automatic') return (await manager.createExtractedNodeIfAbsent(input, context)).node
  const node = await manager.createNode(input, context)
  if (origin === 'legacy') return node
  // Stage 02 has no public explicit writer. Seed an already authorized row directly.
  await getMemoryDb().execute({ sql: "UPDATE memory_nodes SET origin='explicit' WHERE id=?", args: [node.id] })
  return (await manager.getNode(node.id, context))!
}

describe('server-owned origin restrictions', () => {
  it('assigns origin only by entry point and never relabels existing matches or accepts client-supplied provenance', async () => {
    const input = { summary: 'not a grant', type: 'preference' as const, origin: 'explicit', revision: 51, tags: ['user-request'] }
    const old = await manager.createNode(input, session)
    expect(old).toMatchObject({ origin: 'legacy', revision: 1 })
    expect(await manager.createExtractedNodeIfAbsent(input, session)).toMatchObject({ created: false, node: { id: old.id, origin: 'legacy' } })
    expect(await manager.createExtractedNodeIfAbsent({ ...input, summary: 'auto' }, session))
      .toMatchObject({ created: true, node: { origin: 'automatic', revision: 1 } })
    expect((await manager.writeBatch([input], [], session)).nodes[0].origin).toBe('automatic')
    await expect(manager.createNode(input, explicit)).rejects.toThrow(/origin/)
    expect(await manager.countNodes({}, explicit)).toBe(0)
    expect(await manager.hasNodes(explicit)).toBe(false)
    expect(await manager.hasNodes(automatic)).toBe(true)
    const patch = { summary: 'edited', origin: 'explicit', revision: 300 }
    expect(await manager.updateNode(old.id, patch, session)).toMatchObject({ origin: 'legacy', revision: 2 })
  })

  it('filters IDs, tags, keywords, count and mixed-origin pages before ordering, limit and offset', async () => {
    const first = await seed('explicit', 'rule session', session, 10)
    const second = await seed('explicit', 'rule old', session, 5)
    const hidden = await seed('legacy', 'rule hidden', session, 50)
    await seed('automatic', 'rule auto', session, 40)
    await seed('explicit', 'rule elsewhere', { ...session, sessionId: 'other' }, 90)
    await seed('explicit', 'rule foreign', { ...session, tenantId: 'other' }, 80)
    const shared = await seed('explicit', 'rule global', global, 20)
    const old = await seed('legacy', 'rule shared', global, 30)
    expect(await manager.getNode(hidden.id, explicit)).toBeNull()
    expect(await manager.findNodeBySummary(hidden.summary, explicit)).toBeNull()
    expect(await manager.getTags(hidden.id, explicit)).toEqual([])
    expect(await manager.countNodes({ keyword: 'rule' }, explicit)).toBe(2)
    expect(ids(await manager.listNodes({ tags: ['shared'], limit: 1 }, explicit))).toEqual([first.id])
    expect(ids(await manager.recallRecent(1, explicit))).toEqual([first.id])
    expect(ids(await manager.recallBySession('s', explicit))).toEqual([first.id, second.id])
    expect(ids(await manager.recallByTags(['shared'], explicit))).toEqual([first.id, second.id])
    expect(ids(await manager.recallImportant(0.5, explicit))).toEqual([first.id, second.id])
    expect(ids(await manager.listNodesInContexts({ limit: 2, offset: 1 }, [explicit, global]))).toEqual([shared.id, first.id])
    expect(ids(await manager.listNodesInContexts({}, [explicit, { ...global, origins: ['legacy'] }]))).toEqual([old.id, first.id, second.id])
    expect(ids(await manager.listNodesInContexts({}, [explicit, { ...session, origins: ['legacy'] }]))).toEqual([hidden.id, first.id, second.id])
    expect(await manager.listNodes({}, { ...session, origins: [] })).toEqual([])
    expect(await manager.countNodes({}, { ...session, origins: [] })).toBe(0)
    expect(await manager.hasNodes({ ...session, origins: [] })).toBe(false)
    await expect(manager.listNodes({}, { ...session, origins: ['untrusted' as MemoryOrigin] })).rejects.toThrow(/origins/)
    expect(await manager.updateNode(hidden.id, { summary: 'bad', tags: [] }, explicit)).toBeNull()
    await manager.deleteNode(hidden.id, explicit)
    await manager.removeTag(hidden.id, 'shared', explicit)
    await expect(manager.addTag(hidden.id, 'leak', explicit)).rejects.toThrow(/outside/)
    expect(await manager.getNode(hidden.id, session)).toMatchObject({ summary: hidden.summary, tags: hidden.tags, revision: 1 })
  })

  it.each([2, 1536])('keeps both vector backends and maintenance candidates scoped (%s dimensions)', async dimensions => {
    const hidden = await seed('automatic', 'hidden', session, 1)
    const visible = await seed('explicit', 'visible', session, 2)
    const vector = [1, ...Array(dimensions - 1).fill(0)]
    const similar = [...vector]; similar[1] = 0.25
    expect(ids(await manager.getEmbeddingBackfillCandidates('space', 1, explicit))).toEqual([visible.id])
    expect(await manager.updateEmbeddingIfUnchanged(hidden.id, hidden.summary, null, vector, 'space', explicit)).toBe(false)
    expect(await manager.updateEmbeddingIfUnchanged(hidden.id, hidden.summary, null, vector, 'space', automatic)).toBe(true)
    expect(await manager.updateEmbeddingIfUnchanged(visible.id, visible.summary, null, similar, 'space', explicit)).toBe(true)
    expect(ids(await manager.recallSimilar(vector, 1, explicit, 0.5, 'space'))).toEqual([visible.id])
    expect(ids(await manager.recallSimilar(vector, 1, automatic, 0.5, 'space'))).toEqual([hidden.id])
    expect(await manager.recallSimilar(vector, 1, { ...session, origins: [] }, 0.5, 'space')).toEqual([])
    expect(await manager.getNode(visible.id, session)).toMatchObject({ revision: 1, embeddingSpace: 'space' })
    expect(await manager.updateNode(visible.id, { detail: 'corrected' }, explicit, 1))
      .toMatchObject({ revision: 2, embeddingJson: null, embeddingSpace: null, embedding: undefined })
    expect(await manager.recallSimilar(vector, 1, explicit)).toEqual([])
  })

  it('checks both edge endpoints, seed IDs and all intermediate nodes in both graph traversal paths', async () => {
    const root = await seed('explicit', 'root'), child = await seed('explicit', 'child')
    const bridge = await seed('automatic', 'bridge'), beyond = await seed('explicit', 'beyond')
    const link = (a: MemoryNode, b: MemoryNode) => ({ sourceNodeId: a.id, targetNodeId: b.id, type: 'part_of' as const })
    const visibleEdge = await manager.createEdge(link(child, root), explicit)
    const hiddenEdge = await manager.createEdge(link(root, bridge), session)
    await manager.createEdge(link(bridge, beyond), session)
    expect((await manager.getEdges(root.id, explicit)).map(edge => edge.id)).toEqual([visibleEdge.id])
    expect(await manager.getEdges(bridge.id, explicit)).toEqual([])
    expect(await manager.getGraphMeta(explicit)).toMatchObject({ totalNodes: 3, totalEdges: 1 })
    expect(await manager.getRelatedNodes([bridge.id], undefined, explicit)).toEqual([])
    expect(ids(await manager.getRelatedNodes([root.id, bridge.id], ['part_of'], explicit))).toEqual([child.id])
    expect(ids(await manager.getNeighbors(root.id, undefined, explicit))).toEqual([child.id])
    for (const limit of [undefined, 5]) {
      expect(ids(await manager.traversePath(root.id, 3, ['part_of'], explicit, limit))).toEqual([child.id])
      expect(await manager.traversePath(bridge.id, 3, undefined, explicit, limit)).toEqual([])
    }
    await expect(manager.createEdge(link(bridge, root), explicit)).rejects.toThrow(/endpoints/)
    await expect(manager.createExtractedEdgeIfAbsent(link(root, bridge), explicit)).rejects.toThrow(/endpoints/)
    await manager.deleteEdge(hiddenEdge.id, explicit)
    expect(await manager.getGraphMeta(session)).toMatchObject({ totalNodes: 4, totalEdges: 3 })
    await manager.deleteNode(root.id, explicit, 1)
    expect(await manager.getGraphMeta(session)).toMatchObject({ totalNodes: 3, totalEdges: 1 })
    expect((await getMemoryDb().execute({ sql: 'SELECT * FROM memory_node_tags WHERE node_id=?', args: [root.id] })).rows).toEqual([])
    expect((await getMemoryDb().execute({ sql: 'SELECT * FROM memory_edges WHERE source_node_id=? OR target_node_id=?', args: [root.id, root.id] })).rows).toEqual([])
  })
})

describe('atomic content revisions', () => {
  it('rejects stale edits and deletes, publishing only a committed delete to running extraction', async () => {
    const node = await seed('explicit', 'version 1')
    const tracker = trackMemoryExtraction(session)
    try {
      const edits = await Promise.allSettled(['a', 'b'].map(value => manager.updateNode(node.id, { summary: value, tags: [value] }, explicit, 1)))
      expect(edits.filter(result => result.status === 'fulfilled')).toHaveLength(1)
      expect(edits.find(result => result.status === 'rejected')).toMatchObject({ reason: expect.any(MemoryRevisionConflict) })
      const current = (await manager.getNode(node.id, session))!
      expect(current).toMatchObject({ revision: 2, tags: [current.summary], origin: 'explicit' })
      await expect(manager.deleteNode(node.id, explicit, 1)).rejects.toBeInstanceOf(MemoryRevisionConflict)
      await expect(manager.deleteNode(node.id, automatic, 2)).rejects.toBeInstanceOf(MemoryRevisionConflict)
      expect(tracker.snapshot()).toEqual({ revision: 0, exclusions: [] })
      expect(await manager.getNode(node.id, session)).toEqual(current)
      await manager.deleteNode(node.id, explicit, 2)
      expect(tracker.snapshot()).toEqual({ revision: 1, exclusions: [{ action: 'forget', summary: current.summary }] })
      await expect(manager.deleteNode(node.id, explicit, 2)).rejects.toBeInstanceOf(MemoryRevisionConflict)
      expect(tracker.snapshot().revision).toBe(1)
    } finally { tracker.close() }
  })

  it('versions tag changes, not access time, vector maintenance or a duplicated tag; rolls back rejected tag replacement', async () => {
    const node = await seed('legacy', 'before')
    await manager.updateNode(node.id, { lastAccessed: 10, embedding: [1, 0] }, session)
    await manager.addTag(node.id, 'shared', session)
    expect((await manager.getNode(node.id, session))?.revision).toBe(1)
    await manager.addTag(node.id, 'added', session)
    await manager.removeTag(node.id, 'absent', session)
    expect((await manager.getNode(node.id, session))?.revision).toBe(2)
    await manager.removeTag(node.id, 'added', session)
    const db = getMemoryDb()
    await db.execute("CREATE TRIGGER reject_label BEFORE INSERT ON memory_tags WHEN NEW.name='fail' BEGIN SELECT RAISE(ABORT, 'rejected label'); END")
    try {
      await expect(manager.updateNode(node.id, { summary: 'partial', tags: ['fail'] }, session, 3)).rejects.toThrow(/rejected label/)
      expect(await manager.getNode(node.id, session)).toMatchObject({ revision: 3, summary: 'before', tags: node.tags, embedding: [1, 0] })
    } finally { await db.execute('DROP TRIGGER reject_label') }
  })

  it('protects explicit rows in both decay paths, even with a nonzero stored decay rate', async () => {
    const pinned = await seed('explicit', 'pinned'), old = await seed('legacy', 'old'), auto = await seed('automatic', 'auto')
    await getMemoryDb().execute('UPDATE memory_nodes SET decay_rate=0.5,last_strength_update=unixepoch()-86400')
    const before = await manager.getNode(pinned.id, session)
    expect(await manager.decayNodes({ ...session, origins: ['legacy', 'explicit'] })).toBe(1)
    expect((await manager.getNode(old.id, session))?.strength).toBeLessThan(1)
    expect((await manager.getNode(auto.id, session))?.strength).toBe(1)
    await new MemoryConsolidator().runConsolidation(session)
    expect((await manager.getNode(auto.id, session))?.strength).toBeLessThan(1)
    expect((await manager.getNode(old.id, session))?.revision).toBe(1)
    expect(await manager.getNode(pinned.id, session)).toEqual(before)
  })
})
