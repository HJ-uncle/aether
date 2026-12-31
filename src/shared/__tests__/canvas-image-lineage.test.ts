// Newly published edits must keep their actual source(s), including when pinned newest-first or restored after restart.
import { expect, test } from 'vitest'
import type { FinalResult, FinalResultItem } from '../final-result'
import { CanvasBoard, CanvasPublicationHistory, canvasImageLinks, canvasPublishedImageLinks, MAX_CANVAS_NODES, type CanvasImage } from '../../renderer/src/features/canvas/canvas-board'

class BoardStorage implements Storage {
  writes = 0
  private readonly values = new Map<string, string>()
  get length(): number { return this.values.size }
  clear(): void { this.values.clear() }
  getItem(key: string): string | null { return this.values.get(key) ?? null }
  key(index: number): string | null { return [...this.values.keys()][index] ?? null }
  removeItem(key: string): void { this.values.delete(key) }
  setItem(key: string, value: string): void { this.writes++; this.values.set(key, value) }
}
function asset(name: string, color: string, source?: FinalResult): FinalResultItem {
  return { id: `entry-${name}`, name: `${name}.png`, assetId: `asset-${name}`, path: `images/${name}.png`, mimeType: 'image/png',
    size: 1024, sha256: color.repeat(64), kind: 'image', ...(source ? { sourceImage: { runId: source.runId, assetId: source.items[0].assetId } } : {}) }
}
function upload(name: string, color: string): FinalResultItem {
  return { ...asset(name, color), sourceAttachment: { messageId: 'user-message', attachmentId: `upload-${name}` } }
}
function publish(time: number, name: string, digest: string, imageInputs?: FinalResultItem[]): FinalResult {
  return { schemaVersion: 1, presentation: 'generated-image', sessionId: 'room', turnId: `t${time}`, runId: `r${time}`,
    publishedAt: time, assistantMessageId: `assistant-${time}`, text: name, items: [asset(name, digest)], imageInputs }
}
function images(board: CanvasBoard): CanvasImage[] { return board.snapshot().nodes.filter((n): n is CanvasImage => n.kind === 'image') }
function edges(board: CanvasBoard): string[] {
  return canvasImageLinks(board.snapshot().nodes).map(({ from, to }) => `${from.result.items[0].name}→${to.result.items[0].name}`).sort()
}

function previewEdges(board: CanvasBoard): string[] {
  return canvasPublishedImageLinks(board.previewImages()).map(({ from, to }) => `${from.result.items[0].name}→${to.result.items[0].name}`).sort()
}

test('画布：先加入混图，再加入历史图，上传保留为可读卡片，原图直连而不移动已有成品', () => {
  const disk = new BoardStorage(), initial = new CanvasBoard(disk, '', 'room')
  const a = publish(10, '蓝猫', 'a'), b = publish(20, '蓝猫修改', 'b', [asset('第一轮输入', 'a', a)])
  const c = publish(30, '混图', 'c', [asset('第二轮输入', 'b', b), upload('用户上传', 'd')])
  initial.addImage(c, c.items[0])
  expect(images(initial)).toHaveLength(2)
  expect(edges(initial)).toEqual(['用户上传.png→混图.png'])
  expect(previewEdges(initial)).toEqual(['用户上传.png→混图.png', '第二轮输入.png→混图.png'].sort())
  const mixed = images(initial).find(n => !n.input)!
  initial.move(mixed.id, { x: -30, y: 610 })
  initial.addImage(b, b.items[0])
  const edited = images(initial).find(n => n.result.runId === b.runId)!
  expect(images(initial)).toHaveLength(3)
  expect(edges(initial)).toEqual(['蓝猫修改.png→混图.png', '用户上传.png→混图.png'].sort())
  initial.addImage(a, a.items[0]); initial.addImage(c, c.items[0])
  const wanted = ['蓝猫.png→蓝猫修改.png', '蓝猫修改.png→混图.png', '用户上传.png→混图.png'].sort()
  expect(images(initial)).toHaveLength(4)
  expect(images(initial).find(n => n.id === edited.id)).toMatchObject({ x: edited.x, y: edited.y })
  expect(edges(initial)).toEqual(wanted)
  expect(previewEdges(initial)).toEqual(wanted)
  expect(images(initial).find(n => n.id === mixed.id)).toMatchObject({ x: -30, y: 610, result: { runId: c.runId } })
  const fromDisk = new CanvasBoard(disk, '', 'room'), uploaded = images(fromDisk).find(n => n.input)!
  const { sourceAttachment, ...storedAsset } = c.imageInputs![1]
  expect(uploaded.sourceAttachment).toEqual(sourceAttachment)
  expect(uploaded.result.items[0]).toEqual(storedAsset); expect(uploaded.result.imageInputs).toBeUndefined()
  expect(edges(fromDisk)).toEqual(wanted)
  fromDisk.remove(edited.id); expect(edges(fromDisk)).toEqual(['用户上传.png→混图.png'])
  fromDisk.undoRemove(); expect(edges(fromDisk)).toEqual(wanted)
  expect(new CanvasBoard(disk, 'other-account', 'room').snapshot().nodes).toHaveLength(0)
})

test('旧画布只收起有成品记录的自动快照，不写删除记录，手动添加重开仍在', () => {
  const disk = new BoardStorage(), board = new CanvasBoard(disk, '', 'room')
  const a = publish(1, '原图', 'a'), b = publish(2, '成品', 'b', [asset('自动快照', 'a', a), asset('独立输入', 'c')])
  board.addImage(b, b.items[0])
  const output = images(board)[0]
  const snapshots = board.previewImages().filter(n => n.input)
  expect(snapshots).toHaveLength(2)
  const camera = { x: 23, y: 40, zoom: 1.2 }
  const orphan = { ...snapshots[0], id: 'orphan', result: { ...snapshots[0].result, runId: 'unloaded' } }
  const old = { v: 1, nodes: [...snapshots, output, orphan], camera, manualCamera: true, hiddenImages: ['removed'] }
  disk.setItem(disk.key(0)!, JSON.stringify(old))
  const writes = disk.writes, restored = new CanvasBoard(disk, '', 'room')
  expect(restored.snapshot()).toMatchObject({ nodes: [output, { id: 'orphan' }], camera, hiddenImages: ['removed'] })
  expect(disk.writes).toBe(writes)
  const input = b.imageInputs![1]
  restored.revealReference(output.id, input.assetId)
  restored.revealReference(output.id, input.assetId)
  expect(images(restored)).toHaveLength(3)
  const reopened = new CanvasBoard(disk, '', 'room')
  const pinned = images(reopened).find(n => n.pinnedReference)!
  expect(pinned.result.items[0].assetId).toBe(input.assetId)
  expect(edges(reopened)).toContain('独立输入.png→成品.png')
  reopened.remove(pinned.id)
  expect(images(reopened)).toHaveLength(2)
  expect(previewEdges(reopened)).toContain('独立输入.png→成品.png')
  reopened.undoRemove()
  expect(images(reopened)).toContainEqual(pinned)
})

test('画布：先放入原图，后续编辑在原图右侧居中，定位已有来源不重复写盘', () => {
  const disk = new BoardStorage(), board = new CanvasBoard(disk, '', 'room')
  const a = publish(10, '原稿', 'a'), b = publish(20, '编辑', 'b', [asset('底图', 'a', a)])
  board.addImage(a, a.items[0]); board.addImage(b, b.items[0])
  const [original, edited] = images(board)
  expect(original.x + original.width).toBeLessThan(edited.x)
  expect(original.y + original.height / 2).toBe(edited.y + edited.height / 2)
  const writes = disk.writes
  board.revealReference(edited.id, b.imageInputs![0].assetId)
  expect(board.snapshot().selection).toBe(original.id)
  expect(images(board)).toHaveLength(2)
  expect(disk.writes).toBe(writes)
})

test('画布：相同像素可来自不同的图；按成果身份匹配来源，保留独立上传原图，不画自环', () => {
  const board = new CanvasBoard(new BoardStorage(), '', 'room')
  const first = publish(1, '原图甲', 'a'), second = publish(2, '原图乙', 'a')
  board.addImage(first, first.items[0]); board.addImage(second, second.items[0])
  const edit = publish(3, '像素没变', 'a', [asset('快照甲', 'a', first), upload('独立上传', 'a')])
  board.addImage(edit, edit.items[0]); expect(images(board)).toHaveLength(4)
  expect(edges(board)).toEqual(['原图甲.png→像素没变.png', '独立上传.png→像素没变.png'].sort())
  expect(canvasImageLinks(board.snapshot().nodes).every(link => link.from.id !== link.to.id)).toBe(true)
  expect(() => board.addImage({ ...edit, sessionId: 'other' }, edit.items[0])).toThrow(/当前会话/)
  expect(images(board)).toHaveLength(4)
})

test('画布：独立上传与唯一一张较早生成的原图字节相同，仍保留上传来源，后来的同字节图片也不补错线', () => {
  const board = new CanvasBoard(new BoardStorage(), '', 'room'), first = publish(1, '原稿', 'a'), later = publish(10, '以后才生成的相同工件', 'b')
  board.addImage(first, first.items[0]); board.addImage(later, later.items[0])
  const edit = publish(2, '编辑', 'c', [upload('快照', 'a'), upload('另一个上传', 'b')])
  board.addImage(edit, edit.items[0])
  expect(edges(board)).toEqual(['快照.png→编辑.png', '另一个上传.png→编辑.png'].sort())
  expect(images(board).filter(n => n.input).map(n => n.result.items[0].name).sort()).toEqual(['快照.png', '另一个上传.png'].sort())
})

test('画布：再次把上传来源加入会话，新的编辑指向当时选中的那一张来源卡，而非同内容的生成图', () => {
  const board = new CanvasBoard(new BoardStorage(), '', 'room')
  const one = publish(1, '最初生成', 'a', [upload('上传来源', 'a')])
  board.addImage(one, one.items[0])
  const snap = images(board).find(n => n.input)!
  const reused = asset('这次的输入', 'a'); reused.sourceImage = { runId: snap.result.runId, assetId: snap.result.items[0].assetId }
  const two = publish(2, '再次编辑', 'b', [reused]); board.addImage(two, two.items[0])
  expect(images(board)).toHaveLength(3)
  expect(edges(board)).toEqual(['上传来源.png→最初生成.png', '上传来源.png→再次编辑.png'].sort())
})

const asMessage = (result: FinalResult): { id: string; finalResult: FinalResult } => ({ id: result.assistantMessageId, finalResult: result })
const chain = (): FinalResult[] => {
  const a = publish(10, '原稿', 'a'), b = publish(20, '第一次编辑', 'b', [asset('编辑时的底图', 'a', a)])
  return [a, b, publish(30, '合成成品', 'c', [asset('合成时的底图', 'b', b), upload('上传的瓶子', 'd')])]
}
test('仅加入合成成品一次：补全已读来源、保留上传、不加载无关同像素图片，只保存和定位一次', () => {
  const [a, b, c] = chain(), disk = new BoardStorage(), board = new CanvasBoard(disk, 'owner', 'room'), history = new CanvasPublicationHistory('room')
  history.observe([a, publish(4, '同像素但独立的图片', 'a'), b].map(asMessage))
  history.observe([asMessage(c)]) // Earlier turns disappeared through pagination, not withdrawal.
  let notified = 0; board.subscribe(() => notified++)
  board.addImage(c, c.items[0], undefined, history.values())
  expect(images(board)).toHaveLength(4)
  expect(edges(board)).toEqual(['原稿.png→第一次编辑.png', '第一次编辑.png→合成成品.png', '上传的瓶子.png→合成成品.png'].sort())
  const root = images(board).find(n => n.result.runId === c.runId && !n.input)!
  expect(board.snapshot()).toMatchObject({ selection: root.id, reveal: 1, fitLineageOnReveal: 1 })
  expect(notified).toBe(1); expect(disk.writes).toBe(1)
  const original = images(board).find(n => n.result.runId === a.runId)!
  board.move(original.id, { x: -90, y: 355 }); board.setCamera({ zoom: 2, x: 150, y: 90 })
  const writes = disk.writes, previous = board.snapshot().nodes
  board.addImage(c, c.items[0], undefined, history.values())
  expect(board.snapshot()).toMatchObject({ nodes: previous, selection: root.id, reveal: 2, fitLineageOnReveal: 1, camera: { zoom: 2, x: 150, y: 90 } })
  expect(disk.writes).toBe(writes)
  const restored = new CanvasBoard(disk, 'owner', 'room')
  expect(restored.snapshot().fitLineageOnReveal).toBeUndefined(); expect(edges(restored)).toEqual(edges(board))
})

test('未加载、来源错配、时间倒置、跨会话或同名资产内容冲突时不建代理卡，后台仍可读实际输入', () => {
  const [a, b, c] = chain(), sameIdWrongBytes = { ...b, items: [{ ...b.items[0], sha256: 'd'.repeat(64) }] }
  for (const loaded of [[a], [a, { ...b, sessionId: 'other' }], [a, sameIdWrongBytes], [a, { ...b, publishedAt: 100 }], [a, b, sameIdWrongBytes]]) {
    const board = new CanvasBoard(new BoardStorage(), '', 'room')
    board.addImage(c, c.items[0], undefined, loaded)
    expect(images(board)).toHaveLength(2)
    expect(edges(board)).toEqual(['上传的瓶子.png→合成成品.png'])
    expect(previewEdges(board)).toEqual(['合成时的底图.png→合成成品.png', '上传的瓶子.png→合成成品.png'].sort())
    const fallback = board.previewImages().find(n => n.upstream?.runId === b.runId)!
    expect(fallback.result.runId).toBe(c.runId); expect(fallback.result.items[0].assetId).toBe(c.imageInputs![0].assetId)
  }
})

test('已加载的回滚或部分撤回会替换原清单；翻页不会恢复旧来源，仍能使用直接快照', () => {
  const [a, b, c] = chain(), another = asset('同一次发布的其它图片', 'd')
  for (const change of [[asMessage({ ...b, items: [] })], [asMessage({ ...b, items: [another] })], [{ id: b.assistantMessageId }]]) {
    const history = new CanvasPublicationHistory('room'), board = new CanvasBoard(new BoardStorage(), '', 'room')
    history.observe([asMessage(a), asMessage(b)]); history.observe(change); history.observe([asMessage(c)])
    board.addImage(c, c.items[0], undefined, history.values())
    expect(images(board)).toHaveLength(2)
    expect(edges(board)).toEqual(['上传的瓶子.png→合成成品.png'])
    expect(previewEdges(board)).toEqual(['合成时的底图.png→合成成品.png', '上传的瓶子.png→合成成品.png'].sort())
  }
})

test('容量紧张时先保留成品和绑定上传，再逐层带入原图；放不下成品和上传则不改现有卡、选中项或存储', () => {
  const [a, b, c] = chain()
  for (const space of [1, 2, 3, 4]) {
    const disk = new BoardStorage(), board = new CanvasBoard(disk, 'owner', 'room')
    for (let i = 0; i < MAX_CANVAS_NODES - space; i++) board.addNote({ x: 1000 + i * 320, y: 300 })
    const old = board.snapshot(), writes = disk.writes
    const pin = (): void => board.addImage(c, c.items[0], undefined, [a, b])
    if (space === 1) {
      expect(pin).toThrow(/剩余位置/); expect(board.snapshot()).toBe(old); expect(disk.writes).toBe(writes)
    } else {
      pin(); expect(disk.writes).toBe(writes + 1)
      expect(board.snapshot().fitLineageOnReveal).toBeUndefined()
      expect(board.snapshot().nodes.slice(0, old.nodes.length)).toEqual(old.nodes)
      expect(board.snapshot().nodes).toHaveLength(MAX_CANVAS_NODES); expect(images(board)).toHaveLength(space)
      const expected = ['上传的瓶子.png→合成成品.png']
      if (space >= 3) expected.push('第一次编辑.png→合成成品.png')
      if (space === 4) expected.push('原稿.png→第一次编辑.png')
      expect(edges(board)).toEqual(expected.sort())
      if (space === 2) expected.push('合成时的底图.png→合成成品.png')
      if (space === 3) expected.push('编辑时的底图.png→第一次编辑.png')
      expect(previewEdges(board)).toEqual(expected.sort())
      const reopened = new CanvasBoard(disk, 'owner', 'room')
      expect(edges(reopened)).toEqual(edges(board))
      expect(previewEdges(reopened)).toEqual(previewEdges(board))
    }
  }
})

test('手动加入引用历史上传的成品：带入有绑定的原始上传，不带入旧输出', () => {
  const [a, b, c] = chain(), previousUpload = c.imageInputs![1], reused = asset('新一轮使用的上传图', 'd')
  reused.sourceImage = { runId: c.runId, assetId: previousUpload.assetId }
  const target = publish(42, '新的编辑', 'e', [reused]); const board = new CanvasBoard(new BoardStorage(), '', 'room')
  board.addImage(target, target.items[0], undefined, [a, b, c])
  expect(images(board)).toHaveLength(2); expect(edges(board)).toEqual(['上传的瓶子.png→新的编辑.png'])
  expect(images(board).find(n => n.input)).toMatchObject({ sourceAttachment: previousUpload.sourceAttachment,
    result: { runId: c.runId, items: [{ assetId: previousUpload.assetId, sha256: previousUpload.sha256 }] } })
})

test('间接引用无绑定的历史快照只保留本轮实际输入，显式查看才加入画布，不带入旧输出', () => {
  const previousUpload = asset('无绑定的历史快照', 'd'), previous = publish(30, '旧输出', 'c', [previousUpload])
  const reused = asset('新一轮使用的上传图', 'd')
  reused.sourceImage = { runId: previous.runId, assetId: previousUpload.assetId }
  const target = publish(42, '新的编辑', 'e', [reused]), disk = new BoardStorage(), board = new CanvasBoard(disk, '', 'room')
  board.addImage(target, target.items[0], undefined, [previous])
  expect(images(board)).toHaveLength(1); expect(edges(board)).toEqual([])
  expect(previewEdges(board)).toEqual(['新一轮使用的上传图.png→新的编辑.png'])
  board.revealReference(images(board)[0].id, reused.assetId)
  expect(images(board)).toHaveLength(2); expect(edges(board)).toEqual(['新一轮使用的上传图.png→新的编辑.png'])
  const snapshot = images(board).find(n => n.input)!
  expect(snapshot.upstream).toEqual(reused.sourceImage)
  expect(board.snapshot().selection).toBe(snapshot.id)
  expect(edges(new CanvasBoard(disk, '', 'room'))).toEqual(edges(board))
  expect(snapshot.result.items[0]).toMatchObject({ assetId: reused.assetId, sha256: previousUpload.sha256 })
})

test('同一 sourceAttachment 跨轮复用只保留一张参考卡并连向各自输出；无来源旧记录与独立上传不误合并', () => {
  const canonical = { messageId: 'msg-1', attachmentId: 'att-bottle' }
  const input1: FinalResultItem = { ...asset('瓶子', 'd'), assetId: 'in-1', id: 'in-1', sourceAttachment: canonical }
  const input2: FinalResultItem = { ...asset('瓶子', 'd'), assetId: 'in-2', id: 'in-2', sourceAttachment: canonical }
  const legacyNoOrigin: FinalResultItem = { ...asset('瓶子', 'd'), assetId: 'in-legacy', id: 'in-legacy' }
  const independentUpload: FinalResultItem = { ...asset('瓶子', 'd'), assetId: 'in-ind', id: 'in-ind', sourceAttachment: { messageId: 'msg-4', attachmentId: 'att-other' } }
  const r1 = publish(1, '成图一', '1', [input1])
  const r2 = publish(2, '成图二', '2', [input2])
  const r3 = publish(3, '旧记录成图', '3', [legacyNoOrigin])
  const r4 = publish(4, '独立上传成图', '4', [independentUpload])

  const disk = new BoardStorage(), history = new CanvasPublicationHistory('room'), board = new CanvasBoard(disk, 'owner', 'room')
  history.observe([{ id: r1.assistantMessageId, finalResult: r1 }, { id: r2.assistantMessageId, finalResult: r2 }])
  board.syncPublications(history)
  expect(images(board).filter(n => n.input)).toHaveLength(1)
  const sharedCard = images(board).find(n => n.input)!
  board.move(sharedCard.id, { x: 88, y: 144 })
  expect(edges(board)).toEqual(['瓶子.png→成图一.png', '瓶子.png→成图二.png'].sort())

  // The unbound legacy snapshot remains available only in the viewer.
  history.observe([{ id: r3.assistantMessageId, finalResult: r3 }, { id: r4.assistantMessageId, finalResult: r4 }])
  board.syncPublications(history)
  expect(images(board).filter(n => n.input).map(n => n.result.items[0].assetId).sort()).toEqual(['in-1', 'in-ind'])
  expect(edges(board)).toEqual(['瓶子.png→成图一.png', '瓶子.png→成图二.png', '瓶子.png→独立上传成图.png'].sort())
  expect(canvasPublishedImageLinks(board.previewImages()).map(({ from, to }) => [from.result.items[0].assetId, to.result.runId]).sort())
    .toEqual([['in-1', r1.runId], ['in-1', r2.runId], ['in-ind', r4.runId], ['in-legacy', r3.runId]])
  expect(images(board).find(n => n.id === sharedCard.id)).toMatchObject({ x: 88, y: 144 })

  // Removing the shared attachment card keeps it hidden when a third turn reuses the same sourceAttachment.
  board.removeMany([sharedCard.id])
  const input5: FinalResultItem = { ...asset('瓶子', 'd'), assetId: 'in-5', id: 'in-5', sourceAttachment: canonical }
  const r5 = publish(5, '成图三', '5', [input5])
  history.observe([{ id: r5.assistantMessageId, finalResult: r5 }])
  board.syncPublications(history)
  expect(images(board).filter(n => n.input).map(n => n.result.items[0].assetId)).toEqual(['in-ind'])

  // If the original carrier r1 is withdrawn, undoRemove rebinds the shared card to surviving publication r2.
  history.observe([{ id: r1.assistantMessageId, finalResult: null }])
  board.syncPublications(history)
  board.undoRemove()
  const restored = images(board).find(n => n.input && n.sourceAttachment?.attachmentId === canonical.attachmentId)
  expect(restored?.result.runId).toBe(r2.runId)
  expect(edges(board)).toContain('瓶子.png→成图二.png')
  expect(edges(board)).toContain('瓶子.png→成图三.png')
})
