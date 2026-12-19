import { describe, expect, it, vi } from 'vitest'
import { PlotTabs, type TabChannel } from './plot-tabs'

/** Channels that deliver to each other, like BroadcastChannel across tabs. */
function channels(count: number) {
  const all: TabChannel[] = []
  for (let i = 0; i < count; i++) {
    const channel: TabChannel = {
      onmessage: null,
      postMessage(data) {
        for (const other of all) if (other !== channel) other.onmessage?.({ data })
      },
    }
    all.push(channel)
  }
  return all
}

describe('PlotTabs', () => {
  it('tells both tabs when they show the same plot', () => {
    const [a, b] = channels(2)
    const sharedA = vi.fn()
    const sharedB = vi.fn()
    const first = new PlotTabs(sharedA, a)
    const second = new PlotTabs(sharedB, b)
    first.show('plot-1')
    second.show('plot-2')
    expect(sharedA).not.toHaveBeenCalled()
    expect(sharedB).not.toHaveBeenCalled()
    second.show('plot-1')
    expect(sharedA).toHaveBeenCalledWith('plot-1')
    expect(sharedB).toHaveBeenCalledWith('plot-1')
  })

  it('stays quiet without a channel or a plot', () => {
    const [a, b] = channels(2)
    const shared = vi.fn()
    new PlotTabs(shared, a).show(undefined)
    new PlotTabs(shared, b).show('plot-1')
    new PlotTabs(shared, undefined).show('plot-1')
    expect(shared).not.toHaveBeenCalled()
  })
})
