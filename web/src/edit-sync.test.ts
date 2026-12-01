import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { EditOperation } from './api-types/EditOperation'
import { EditQueue, EditRejected, type SendEdit } from './edit-sync'

describe('EditQueue', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('numbers edits after the stored ones and sends them in order', async () => {
    const sent: EditOperation[] = []
    const send: SendEdit = async (url, op, points) => {
      expect(url).toBe('/api/plots/a/edits')
      if (op.kind === 'assign') expect([...points!]).toEqual([1, 2])
      sent.push(op)
    }
    const queue = new EditQueue(vi.fn(), send)
    queue.reset('/api/plots/a/edits', 4)
    queue.push({ field: 2, kind: 'assign', to: { label: '7' }, points: new Uint32Array([1, 2]) })
    queue.push({ field: 2, kind: 'undo' })
    expect(queue.unsaved).toBe(true)
    expect(await queue.flush()).toBe(true)
    expect(sent).toEqual([
      { seq: 5, field: 2, kind: 'assign', to: { label: '7' } },
      { seq: 6, field: 2, kind: 'undo' },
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
    queue.push({ field: 0, kind: 'redo' })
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
    queue.push({ field: 0, kind: 'undo' })
    queue.push({ field: 0, kind: 'redo' })
    expect(await queue.flush()).toBe(false)
    expect(onRejected).toHaveBeenCalledWith('The server expected edit 3.')
    expect(send).toHaveBeenCalledOnce()
    expect(queue.unsaved).toBe(false)
  })

  it('ignores results that arrive after a reset', async () => {
    let finish!: () => void
    const send = vi.fn<SendEdit>(() => new Promise<void>(resolve => { finish = resolve }))
    const queue = new EditQueue(vi.fn(), send)
    queue.reset('/a', 0)
    queue.push({ field: 0, kind: 'undo' })
    queue.reset('/b', 9)
    finish()
    await vi.runAllTimersAsync()
    expect(queue.state.get().savedAt).toBeUndefined()
    queue.push({ field: 0, kind: 'redo' })
    finish()
    expect(await queue.flush()).toBe(true)
    expect(send.mock.calls[1]).toEqual(['/b', { seq: 10, field: 0, kind: 'redo' }, undefined])
  })
})
