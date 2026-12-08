import { describe, expect, it } from 'vitest'
import { AreaHistory, movesFirst, tick } from './area-history'

const points = (...values: number[]) => new Uint32Array(values)
const none = points()

describe('AreaHistory', () => {
  it('moves back and forth over changes and drops the ones after a new change', () => {
    const history = new AreaHistory()
    const isolated = points(0, 1, 2)
    const narrowed = points(1, 2)
    history.record({ message: 'Isolated', after: isolated, selection: { before: isolated, after: isolated } })
    history.record({ message: 'Narrowed', before: isolated, after: narrowed, selection: { before: narrowed, after: narrowed } })
    expect(history.back()?.message).toBe('Narrowed')
    expect(history.backTarget?.message).toBe('Isolated')
    expect(history.forward()?.after).toBe(narrowed)
    expect(history.forward()).toBeUndefined()

    history.back()
    history.record({ message: 'Cut', before: isolated, after: points(0), selection: { before: points(1, 2), after: none } })
    expect(history.forwardTarget).toBeUndefined()
    expect(history.back()?.message).toBe('Cut')
    expect(history.back()?.message).toBe('Isolated')
    expect(history.back()).toBeUndefined()
  })

  it('keeps the latest hundred changes', () => {
    const history = new AreaHistory()
    for (let i = 0; i < 105; i++) history.record({ message: String(i), selection: { before: none, after: none } })
    let count = 0
    while (history.back()) count++
    expect(count).toBe(100)
  })
})

describe('AreaHistory budget', () => {
  it('drops the oldest changes once they hold too many points, but keeps the newest', () => {
    const history = new AreaHistory()
    const big = new Uint32Array(30_000_000)
    for (let i = 0; i < 3; i++) history.record({ message: String(i), after: big, selection: { before: none, after: none } })
    expect(history.back()?.message).toBe('2')
    expect(history.back()?.message).toBe('1')
    expect(history.back()).toBeUndefined()
    const huge = new Uint32Array(70_000_000)
    history.record({ message: 'huge', after: huge, selection: { before: none, after: none } })
    expect(history.back()?.message).toBe('huge')
  })
})

describe('movesFirst', () => {
  it('undoes the change made last and redoes the one made first', () => {
    const earlier = { at: tick() }
    const later = { at: tick() }
    expect(movesFirst('undo', later, earlier)).toBe(true)
    expect(movesFirst('undo', earlier, later)).toBe(false)
    expect(movesFirst('redo', earlier, later)).toBe(true)
    // Changes from before the plot opened count as the oldest.
    expect(movesFirst('undo', {}, earlier)).toBe(false)
    expect(movesFirst('undo', earlier, undefined)).toBe(true)
    expect(movesFirst('undo', undefined, earlier)).toBe(false)
  })
})
