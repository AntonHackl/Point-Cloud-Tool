import { describe, expect, it } from 'vitest'
import { clickAction, combineSelection, operationFor, snapsToStart } from './polygon'

const square = [{ x: 0, y: 0 }, { x: 100, y: 0 }, { x: 100, y: 100 }]

describe('polygon clicks', () => {
  it('adds corners until the polygon has three, then closes on the first corner', () => {
    expect(clickAction(square.slice(0, 2), { x: 2, y: 2 })).toBe('corner')
    expect(clickAction(square, { x: 50, y: 50 })).toBe('corner')
    expect(clickAction(square, { x: 6, y: 6 })).toBe('finish')
    expect(clickAction(square, { x: 12, y: 0 })).toBe('corner')
  })

  it('finishes on a second click at the last corner, as with a double-click', () => {
    expect(clickAction(square, { x: 102, y: 101 })).toBe('finish')
    expect(clickAction(square.slice(0, 2), { x: 100, y: 0 })).toBe('corner')
  })

  it('shows the snap only near the first corner of a closable polygon', () => {
    expect(snapsToStart(square, { x: 3, y: 4 })).toBe(true)
    expect(snapsToStart(square, undefined)).toBe(false)
    expect(snapsToStart(square.slice(0, 2), { x: 0, y: 0 })).toBe(false)
  })

  it('reads the selection operation from the modifier keys', () => {
    expect(operationFor({ shiftKey: false, ctrlKey: false, metaKey: false })).toBe('replace')
    expect(operationFor({ shiftKey: true, ctrlKey: false, metaKey: false })).toBe('add')
    expect(operationFor({ shiftKey: false, ctrlKey: true, metaKey: false })).toBe('subtract')
    expect(operationFor({ shiftKey: true, ctrlKey: false, metaKey: true })).toBe('subtract')
  })
})

describe('combineSelection', () => {
  const hits = (points: number[]) => (point: number) => points.includes(point)

  it('replaces, adds to, and removes from the selection', () => {
    const mask = new Uint8Array(6)
    expect(combineSelection(mask, 'replace', hits([0, 1, 2]))).toBe(3)
    expect(combineSelection(mask, 'add', hits([2, 4]))).toBe(4)
    expect([...mask]).toEqual([1, 1, 1, 0, 1, 0])
    expect(combineSelection(mask, 'subtract', hits([1, 3, 4]))).toBe(2)
    expect([...mask]).toEqual([1, 0, 1, 0, 0, 0])
    expect(combineSelection(mask, 'replace', hits([5]))).toBe(1)
    expect([...mask]).toEqual([0, 0, 0, 0, 0, 1])
  })

  it('clears marks other than selection, such as the edit flash', () => {
    const mask = new Uint8Array([2, 2, 1])
    expect(combineSelection(mask, 'add', hits([0]))).toBe(2)
    expect([...mask]).toEqual([1, 0, 1])
  })
})
