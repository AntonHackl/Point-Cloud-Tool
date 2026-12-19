import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { EditOperation } from './api-types/EditOperation'
import { EditConflict, EditQueue, EditRejected, sendEdit, type SendEdit } from './edit-sync'

describe('EditQueue', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('numbers edits after the stored ones and sends them in order', async () => {
    const sent: EditOperation[] = []
    const send: SendEdit = async (url, op, points) => {
      expect(url).toBe('/api/plots/a/edits')
      if (op.kind === 'commit') expect([...points!]).toEqual([1, 2])
      sent.push(op)
    }
    const queue = new EditQueue(vi.fn(), send)
    queue.reset('/api/plots/a/edits', 4)
    expect(queue.push({ kind: 'commit', message: 'm', changes: [{ field: 2, to: { label: '7' }, count: 2 }], points: new Uint32Array([1, 2]) })).toBe(5)
    expect(queue.push({ kind: 'undo', commit: 5 })).toBe(6)
    expect(queue.unsaved).toBe(true)
    expect(await queue.flush()).toBe(true)
    expect(sent).toEqual([
      { seq: 5, kind: 'commit', message: 'm', changes: [{ field: 2, to: { label: '7' }, count: 2 }] },
      { seq: 6, kind: 'undo', commit: 5 },
    ])
    expect(queue.unsaved).toBe(false)
    expect(queue.state.get()).toMatchObject({ pending: 0, retrying: false })
  })

  it('retries failed sends with the same seq', async () => {
    const send = vi.fn<SendEdit>()
      .mockRejectedValueOnce(Error('offline'))
      .mockResolvedValue(undefined)
    const queue = new EditQueue(vi.fn(), send, [500])
    queue.reset('/edits', 0)
    queue.push({ kind: 'redo', commit: 1 })
    expect(await queue.flush()).toBe(false)
    expect(queue.state.get()).toMatchObject({ retrying: true, error: 'offline', pending: 1 })
    await vi.advanceTimersByTimeAsync(500)
    expect(send).toHaveBeenCalledTimes(2)
    expect(send.mock.calls[1][1].seq).toBe(1)
    expect(queue.state.get()).toMatchObject({ retrying: false, pending: 0 })
    expect(await queue.flush()).toBe(true)
  })

  it('drops the queue and reports a refused edit', async () => {
    const onRejected = vi.fn()
    const send = vi.fn<SendEdit>().mockRejectedValue(new EditRejected('The server expected edit 3.'))
    const queue = new EditQueue(onRejected, send)
    queue.reset('/edits', 0)
    queue.push({ kind: 'undo', commit: 1 })
    queue.push({ kind: 'redo', commit: 1 })
    expect(await queue.flush()).toBe(false)
    expect(onRejected).toHaveBeenCalledWith('The server expected edit 3.', false)
    expect(send).toHaveBeenCalledOnce()
    expect(queue.unsaved).toBe(false)
  })

  it('reports a conflict and stops showing the edits as saved', async () => {
    const onRejected = vi.fn()
    const send = vi.fn<SendEdit>()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValue(new EditConflict('Another tab or window changed this plot.'))
    const queue = new EditQueue(onRejected, send)
    queue.reset('/edits', 0)
    queue.push({ kind: 'undo', commit: 1 })
    expect(await queue.flush()).toBe(true)
    expect(queue.state.get().savedAt).toBeDefined()
    queue.push({ kind: 'redo', commit: 1 })
    expect(await queue.flush()).toBe(false)
    expect(onRejected).toHaveBeenCalledWith('Another tab or window changed this plot.', true)
    expect(queue.state.get()).toMatchObject({ pending: 0, retrying: false, savedAt: undefined })
  })

  it('sends an edit queued as soon as the queue was stored', async () => {
    const send = vi.fn<SendEdit>().mockResolvedValue(undefined)
    const queue = new EditQueue(vi.fn(), send)
    queue.reset('/edits', 0)
    queue.push({ kind: 'undo', commit: 1 })
    expect(await queue.flush()).toBe(true)
    queue.push({ kind: 'redo', commit: 1 })
    expect(await queue.flush()).toBe(true)
    expect(send).toHaveBeenCalledTimes(2)
  })

  it('ignores results that arrive after a reset', async () => {
    let finish!: () => void
    const send = vi.fn<SendEdit>(() => new Promise<void>(resolve => { finish = resolve }))
    const queue = new EditQueue(vi.fn(), send)
    queue.reset('/a', 0)
    queue.push({ kind: 'undo', commit: 1 })
    queue.reset('/b', 9)
    finish()
    await vi.runAllTimersAsync()
    expect(queue.state.get().savedAt).toBeUndefined()
    queue.push({ kind: 'redo', commit: 1 })
    finish()
    expect(await queue.flush()).toBe(true)
    expect(send.mock.calls[1]).toEqual(['/b', { seq: 10, kind: 'redo', commit: 1 }, undefined])
  })
})

describe('sendEdit', () => {
  afterEach(() => { vi.unstubAllGlobals() })

  it('tells a conflict from another refused edit', async () => {
    const answer = (status: number) => vi.fn(async () => new Response(JSON.stringify({ error: 'no' }), { status }))
    vi.stubGlobal('fetch', answer(409))
    await expect(sendEdit('/edits', { seq: 1, kind: 'undo', commit: 1 })).rejects.toBeInstanceOf(EditConflict)
    vi.stubGlobal('fetch', answer(400))
    const refused = sendEdit('/edits', { seq: 1, kind: 'undo', commit: 1 })
    await expect(refused).rejects.toBeInstanceOf(EditRejected)
    await expect(refused).rejects.not.toBeInstanceOf(EditConflict)
  })
})
