import { describe, expect, it } from 'vitest'
import { suggestTouching, touchingInstances, TOUCH_REACH } from './touching'

/** A plot built from vertical columns of points 5 cm apart, each with its group. */
function plot(columns: { x: number; y?: number; from: number; to: number; group: number }[]) {
  const xyz: number[] = []
  const groups: number[] = []
  const of = columns.map(() => [] as number[])
  columns.forEach(({ x, y = 0, from, to, group }, column) => {
    for (let z = from; z < to - 1e-9; z += 0.05) {
      of[column].push(groups.length)
      xyz.push(x, y, z)
      groups.push(group)
    }
  })
  return { positions: new Float32Array(xyz), groups: new Uint32Array(groups), of: of.map(points => Uint32Array.from(points)) }
}

const sorted = (...lists: Uint32Array[]) => Uint32Array.from(lists.flatMap(list => [...list])).sort()

describe('touchingInstances', () => {
  it('names the tree a far chunk of its stem was given to, not the instance that holds it', () => {
    // Tree 1's stem lost 3 to 6 m to instance 2, whose own tree stands 5 m away.
    const { positions, groups, of } = plot([
      { x: 0, from: 0, to: 3, group: 1 }, { x: 0, from: 3, to: 6, group: 2 }, { x: 0, from: 6, to: 12, group: 1 },
      { x: 5, from: 0, to: 12, group: 2 },
    ])
    const result = touchingInstances(positions, groups, of[1])
    expect(result.touches.map(touch => touch.group)).toEqual([1])
    // The chunk's ends: the points within reach of 2.95 m below and 6 m above.
    const ends = [...of[1]].filter(point => positions[point * 3 + 2] - 2.95 <= TOUCH_REACH + 1e-6 || 6 - positions[point * 3 + 2] <= TOUCH_REACH + 1e-6)
    expect(result.touches[0].touching).toBe(ends.length)
    expect(result).toMatchObject({ total: of[1].length, sampled: false })
  })

  it('does not send the base of that tree to the instance whose stray part it touches', () => {
    const { positions, groups, of } = plot([
      { x: 0, from: 0, to: 3, group: 1 }, { x: 0, from: 3, to: 6, group: 2 }, { x: 0, from: 6, to: 12, group: 1 },
      { x: 5, from: 0, to: 12, group: 2 },
    ])
    // The base touches only the chunk, a stray part of 2.
    expect(touchingInstances(positions, groups, of[0]).touches).toEqual([])
  })

  it('never suggests unassigned points', () => {
    const { positions, groups, of } = plot([{ x: 0, from: 0, to: 3, group: 1 }, { x: 0.1, from: 0, to: 3, group: 0 }])
    expect(touchingInstances(positions, groups, of[0]).touches).toEqual([])
    // An unassigned stem section goes to the tree around it.
    const stem = plot([{ x: 0, from: 0, to: 0.5, group: 1 }, { x: 0, from: 0.5, to: 4.5, group: 0 }, { x: 0, from: 4.5, to: 12, group: 1 }])
    expect(touchingInstances(stem.positions, stem.groups, stem.of[1]).touches.map(touch => touch.group)).toEqual([1])
  })

  it('ranks by the selected points touched, and shows two at most', () => {
    // Instance 1 runs alongside the whole selection, 2 along half of it, 3 only at its top.
    const { positions, groups, of } = plot([
      { x: 0, from: 0, to: 4, group: 9 }, { x: 0.1, from: 0, to: 4, group: 1 }, { x: -0.1, from: 0, to: 2, group: 2 },
      { x: 0, from: 4.05, to: 6, group: 3 },
    ])
    const result = touchingInstances(positions, groups, of[0])
    expect(result.touches.map(touch => touch.group)).toEqual([1, 2])
    expect(result.touches[0].touching).toBe(of[0].length)
    // The 40 points beside 2, and 4 above its top that are still within reach of it (0.1 m aside).
    expect(result.touches[1].touching).toBe(44)
  })

  it('leaves out the instances that make up the selection, but not one it took a few points of', () => {
    // A lasso around a chunk of 2 that also took the bottom of tree 1 above it.
    const { positions, groups, of } = plot([
      { x: 0, from: 3, to: 6, group: 2 }, { x: 0, from: 6, to: 6.3, group: 1 }, { x: 0, from: 6.3, to: 12, group: 1 },
      { x: 5, from: 0, to: 12, group: 2 },
    ])
    const selection = sorted(of[0], of[1])
    const result = touchingInstances(positions, groups, selection)
    expect(result.touches.map(touch => touch.group)).toEqual([1])
    // The selected points of 1 don't count for 1: the chunk's top touches them.
    expect(result.touches[0].touching).toBeLessThan(of[0].length)
  })

  it('says nothing for a selection that is not mostly one label', () => {
    const { positions, groups, of } = plot([
      { x: 0, from: 0, to: 4, group: 1 }, { x: 0.1, from: 0, to: 4, group: 2 }, { x: 0.2, from: 0, to: 4, group: 3 },
    ])
    expect(touchingInstances(positions, groups, sorted(of[0], of[1], of[2])).touches).toEqual([])
  })

  it('says nothing when no instance touches the selection', () => {
    const { positions, groups, of } = plot([{ x: 0, from: 0, to: 4, group: 1 }, { x: 1, from: 0, to: 4, group: 2 }])
    expect(touchingInstances(positions, groups, of[0]).touches).toEqual([])
  })

  it('samples a large selection and scales the counts back up', () => {
    const { positions, groups, of } = plot([{ x: 0, from: 0, to: 10, group: 9 }, { x: 0.1, from: 0, to: 10, group: 1 }])
    const result = touchingInstances(positions, groups, of[0], TOUCH_REACH, 50)
    expect(result.sampled).toBe(true)
    expect(result.touches).toEqual([{ group: 1, touching: of[0].length }])
  })
})

describe('suggestTouching', () => {
  it('drops instances whose main part touches too little, and those that touch a few points', () => {
    const touches = [{ group: 4, touching: 100 }, { group: 5, touching: 80 }, { group: 6, touching: 60 }, { group: 7, touching: 5 }]
    // 4 touches with stray parts only, 5 with its main part, 6 is in one piece; 7 touches under 1%.
    const main = new Map([[4, 3], [5, 50], [6, undefined], [7, undefined]])
    expect(suggestTouching(touches, main, 1, 1000).touches).toEqual([{ group: 5, touching: 80 }, { group: 6, touching: 60 }])
    expect(suggestTouching(touches, main, 3, 1000)).toMatchObject({ sampled: true, touches: [{ group: 5, touching: 240 }, { group: 6, touching: 180 }] })
  })
})
