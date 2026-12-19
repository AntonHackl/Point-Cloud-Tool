import { describe, expect, it } from 'vitest'
import { boxOf, focusVisible, groupBoxes, insideBox, neighbourhood, nextFocusMode } from './focus'

// Instances 1 and 2 are 10 m wide and come within 0.3 m at x 10. Instance 3 lies
// inside the box of 2 but far from its points. Point 6 is unassigned, 0.3 m from 1.
const groups = new Uint32Array([1, 1, 2, 2, 3, 3, 0, 0])
const positions = new Float32Array([
  0, 0, 0, 10, 0, 10,
  10.3, 0, 10, 20, 0, 10,
  15, 0, 0, 16, 0, 0,
  -0.3, 0, 0, 50, 0, 0,
])

describe('focus', () => {
  const boxes = groupBoxes(groups, positions, 4)
  const around = (focus: number) => neighbourhood(groups, positions, focus, boxOf(boxes, focus)!, 4)

  it('computes a box per group and leaves empty groups empty', () => {
    expect(boxOf(boxes, 1)).toEqual({ min: [0, 0, 0], max: [10, 0, 10] })
    expect(boxOf(boxes, 9)).toBeUndefined()
    expect(insideBox(boxOf(boxes, 1)!, 5, 0, 5)).toBe(true)
  })

  it('finds touching instances in both directions', () => {
    expect([...around(1).shown]).toEqual([0, 1, 1, 0])
    expect([...around(2).shown]).toEqual([0, 1, 1, 0])
  })

  it('counts points within 1 m, measured between points', () => {
    const pair = (gap: number) => neighbourhood(
      new Uint32Array([1, 2]), new Float32Array([0, 0, 0, gap, 0, 0]), 1, { min: [0, 0, 0], max: [0, 0, 0] }, 3,
    ).shown[2]
    expect(pair(0.9)).toBe(1)
    expect(pair(1.1)).toBe(0)
    // Diagonally 0.8 m on every axis is 1.39 m away, so not a neighbour.
    const diagonal = neighbourhood(
      new Uint32Array([1, 2]), new Float32Array([0, 0, 0, 0.8, 0.8, 0.8]), 1, { min: [0, 0, 0], max: [0, 0, 0] }, 3,
    )
    expect(diagonal.shown[2]).toBe(0)
  })

  it('does not count an instance inside the box whose points are far away', () => {
    expect(around(2).shown[3]).toBe(0)
    expect(around(3).shown[2]).toBe(0)
  })

  it('shows unassigned points only where they touch the instance', () => {
    const { touches } = around(1)
    expect(touches(6)).toBe(true)
    expect(touches(7)).toBe(false)
  })

  it('shows neighbours whole and only the instance when isolated', () => {
    const shown = new Uint8Array([0, 1, 1, 0])
    expect(focusVisible('neighbours', 2, 1, shown, () => false)).toBe(true)
    expect(focusVisible('neighbours', 3, 1, shown, () => true)).toBe(false)
    expect(focusVisible('neighbours', 0, 1, shown, () => true)).toBe(true)
    expect(focusVisible('isolated', 2, 1, shown, () => true)).toBe(false)
    expect(focusVisible('isolated', 1, 1, shown, () => false)).toBe(true)
    expect(focusVisible('normal', 3, 1, shown, () => false)).toBe(true)
  })

  it('cycles through the focus modes', () => {
    expect(nextFocusMode('normal')).toBe('neighbours')
    expect(nextFocusMode('neighbours')).toBe('isolated')
    expect(nextFocusMode('isolated')).toBe('normal')
  })
})

describe('neighbour order', () => {
  it('lists touching instances nearest first, with their distance', () => {
    // Instance 1 at the origin; 2 is 0.8 m away, 3 is 0.2 m away, 4 is 3 m away.
    const groups = new Uint32Array([1, 2, 2, 3, 4])
    const positions = new Float32Array([0, 0, 0, 0.8, 0, 0, 5, 0, 0, 0, 0.2, 0, 0, 0, 3])
    const { neighbours } = neighbourhood(groups, positions, 1, { min: [0, 0, 0], max: [0, 0, 0] }, 5)
    expect(neighbours.map(entry => entry.group)).toEqual([3, 2])
    expect(neighbours[0].distance).toBeCloseTo(0.2)
    expect(neighbours[1].distance).toBeCloseTo(0.8)
  })

  it('orders instances at the same shown distance by instance, so small changes keep the order', () => {
    // 2 and 3 both touch instance 1 (under 5 cm); 3 is a little closer. 4 and 5 both show as 0.3 m.
    const groups = new Uint32Array([1, 3, 2, 5, 4])
    const positions = new Float32Array([0, 0, 0, 0.01, 0, 0, 0, 0.04, 0, 0, 0, 0.27, 0.32, 0, 0])
    const { neighbours } = neighbourhood(groups, positions, 1, { min: [0, 0, 0], max: [0, 0, 0] }, 6)
    expect(neighbours.map(entry => entry.group)).toEqual([2, 3, 4, 5])
  })
})
