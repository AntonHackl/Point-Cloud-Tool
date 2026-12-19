import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Autosaver, AutosaveUnavailable } from './autosave'

describe('Autosaver', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('debounces changes into one save', async () => {
    const save = vi.fn(async () => 42)
    const autosaver = new Autosaver(save, 1000)
    autosaver.markDirty()
    autosaver.markDirty()
    expect(autosaver.state.get().status).toBe('pending')
    expect(autosaver.unsaved).toBe(true)
    await vi.advanceTimersByTimeAsync(999)
    expect(save).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(save).toHaveBeenCalledOnce()
    expect(autosaver.state.get()).toMatchObject({ status: 'saved', savedAt: 42 })
    expect(autosaver.unsaved).toBe(false)
  })

  it('saves again when a change arrives during a save', async () => {
    let finish!: (value: number) => void
    const save = vi.fn(() => new Promise<number>(resolve => { finish = resolve }))
    const autosaver = new Autosaver(save, 100)
    autosaver.markDirty()
    await vi.advanceTimersByTimeAsync(100)
    autosaver.markDirty()
    await vi.advanceTimersByTimeAsync(100)
    expect(save).toHaveBeenCalledOnce()
    finish(1)
    await vi.advanceTimersByTimeAsync(100)
    expect(save).toHaveBeenCalledTimes(2)
    finish(2)
    await vi.runAllTimersAsync()
    expect(autosaver.state.get()).toMatchObject({ status: 'saved', savedAt: 2 })
  })

  it('retries failed saves and stops when autosave is off', async () => {
    const save = vi.fn()
      .mockRejectedValueOnce(Error('disk full'))
      .mockResolvedValueOnce(7)
    const autosaver = new Autosaver(save, 10, 1000)
    autosaver.markDirty()
    await vi.advanceTimersByTimeAsync(10)
    expect(autosaver.state.get()).toMatchObject({ status: 'error', error: 'disk full' })
    expect(autosaver.unsaved).toBe(true)
    await vi.advanceTimersByTimeAsync(1000)
    expect(autosaver.state.get()).toMatchObject({ status: 'saved', savedAt: 7 })

    const off = new Autosaver(vi.fn().mockRejectedValue(new AutosaveUnavailable('no folder')), 10)
    off.markDirty()
    await vi.advanceTimersByTimeAsync(10)
    expect(off.state.get().status).toBe('off')
    off.markDirty()
    await vi.runAllTimersAsync()
    expect(off.state.get().status).toBe('off')
  })

  it('flushes immediately and forgets results after a reset', async () => {
    const save = vi.fn(async () => 5)
    const autosaver = new Autosaver(save, 10_000)
    autosaver.markDirty()
    expect(await autosaver.flush()).toBe(true)
    expect(save).toHaveBeenCalledOnce()
    expect(autosaver.state.get().status).toBe('saved')

    autosaver.markDirty()
    autosaver.reset()
    await vi.runAllTimersAsync()
    expect(save).toHaveBeenCalledOnce()
    expect(autosaver.state.get().status).toBe('idle')
  })

  it('tries a failed save again on a flush and reports whether it was stored', async () => {
    const save = vi.fn()
      .mockRejectedValueOnce(Error('offline'))
      .mockRejectedValueOnce(Error('still offline'))
      .mockResolvedValueOnce(3)
    const autosaver = new Autosaver(save, 10, 10_000)
    autosaver.markDirty()
    await vi.advanceTimersByTimeAsync(10)
    expect(autosaver.state.get().status).toBe('error')
    expect(await autosaver.flush()).toBe(false)
    expect(save).toHaveBeenCalledTimes(2)
    expect(autosaver.state.get()).toMatchObject({ status: 'error', error: 'still offline' })
    expect(autosaver.unsaved).toBe(true)
    expect(await autosaver.flush()).toBe(true)
    expect(autosaver.state.get()).toMatchObject({ status: 'saved', savedAt: 3 })
  })

  it('reports idle when the save had nothing to keep', async () => {
    const autosaver = new Autosaver(async () => undefined, 10)
    autosaver.markDirty()
    await vi.advanceTimersByTimeAsync(10)
    expect(autosaver.state.get()).toMatchObject({ status: 'idle', savedAt: undefined })
  })
})
