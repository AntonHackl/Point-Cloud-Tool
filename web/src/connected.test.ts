import { describe, expect, it } from 'vitest'
import { connectedPart, connectedParts, partsPerGroup, strayParts } from './connected'

/** Points along x at the given positions, all in group 1 unless `groups` says otherwise. */
function line(xs: number[], groups = xs.map(() => 1)) {
  return { positions: new Float32Array(xs.flatMap(x => [x, 0, 0])), groups: new Uint32Array(groups) }
}

describe('connectedPart', () => {
  it('stops at a gap wider than the cubes can bridge', () => {
    const { positions, groups } = line([0, 0.1, 0.2, 0.3, 2, 2.1])
    expect([...connectedPart(positions, groups, 1, 0.2)]).toEqual([0, 1, 2, 3])
    expect([...connectedPart(positions, groups, 5, 0.2)]).toEqual([4, 5])
  })

  it('bridges the gap when it is large enough', () => {
    const { positions, groups } = line([0, 0.1, 0.2, 0.3, 2, 2.1])
    // The gap from 0.3 to 2 is 1.7 m.
    expect([...connectedPart(positions, groups, 0, 1)]).toEqual([0, 1, 2, 3])
    expect([...connectedPart(positions, groups, 0, 2)]).toEqual([0, 1, 2, 3, 4, 5])
  })

  it('keeps to the group of the clicked point', () => {
    const { positions, groups } = line([0, 0.1, 0.2, 0.3], [1, 2, 1, 1])
    // Point 1 belongs to another group, but the cubes of group 1 still touch around it.
    expect([...connectedPart(positions, groups, 0, 0.15)]).toEqual([0, 2, 3])
    expect([...connectedPart(positions, groups, 1, 0.15)]).toEqual([1])
  })

  it('does not pass through points that are not allowed', () => {
    const { positions, groups } = line([0, 0.1, 0.2, 0.3, 0.4])
    expect([...connectedPart(positions, groups, 0, 0.1, point => point !== 2)]).toEqual([0, 1])
    expect([...connectedPart(positions, groups, 2, 0.1, point => point !== 2)]).toEqual([])
  })

  it('connects cubes that touch at a corner, in 3D', () => {
    const positions = new Float32Array([0.05, 0.05, 0.05, 0.15, 0.15, 0.15, 0.25, 0.25, 0.25, 5, 5, 5])
    const groups = new Uint32Array([3, 3, 3, 3])
    expect([...connectedPart(positions, groups, 2, 0.1)]).toEqual([0, 1, 2])
  })

  it('handles negative coordinates', () => {
    const { positions, groups } = line([-3, -2.9, -2.8, 1])
    expect([...connectedPart(positions, groups, 0, 0.2)]).toEqual([0, 1, 2])
  })

  it('is quick for a million points', () => {
    const count = 1_000_000
    const positions = new Float32Array(count * 3)
    const groups = new Uint32Array(count).fill(1)
    // A 1000 × 1000 grid with 5 cm spacing: one plane, all connected.
    for (let point = 0; point < count; point++) {
      positions[point * 3] = (point % 1000) * 0.05
      positions[point * 3 + 1] = Math.floor(point / 1000) * 0.05
    }
    const start = performance.now()
    const part = connectedPart(positions, groups, 0, 0.2)
    expect(part.length).toBe(count)
    expect(performance.now() - start).toBeLessThan(3000)
  })
})

describe('connectedParts', () => {
  it('labels interleaved points by the first point in each part', () => {
    const { positions, groups } = line([-3, 5, -2.9, 2, 5.1, -2.8])
    const { labels, sizes } = connectedParts(positions, 0.5)
    expect([...labels]).toEqual([0, 1, 0, 2, 1, 0])
    expect(sizes).toEqual([3, 2, 1])
    for (let seed = 0; seed < labels.length; seed++) {
      const members = Array.from(labels.keys()).filter(point => labels[point] === labels[seed])
      expect([...connectedPart(positions, groups, seed, 0.5)]).toEqual(members)
    }
  })

  it('includes corner neighbours and keeps separate cubes one empty cube apart', () => {
    const positions = [0, 0, 0, 0.51, 0.51, 0.51, 1.55, 0.51, 0.51]
    const { labels, sizes } = connectedParts(positions, 0.5)
    expect([...labels]).toEqual([0, 0, 1])
    expect(sizes).toEqual([2, 1])
  })

  it('lists the stray parts largest first, and all stray points in plot order', () => {
    // Parts: 0 (3 points, the largest), 1 (1 point), 2 (2 points).
    const labels = [0, 1, 2, 0, 2, 0]
    const stray = strayParts(labels, [3, 1, 2], [10, 11, 12, 13, 14, 15])
    expect(stray.count).toBe(2)
    expect([...stray.points]).toEqual([11, 12, 14])
    expect([...stray.starts]).toEqual([0, 2, 3])
    expect([...stray.parts]).toEqual([12, 14, 11])
    expect(strayParts([0, 0], [2], [4, 5]).count).toBe(0)
    expect(strayParts([], [], []).starts.length).toBe(1)
  })

  it('handles an empty instance and an invalid gap', () => {
    expect(connectedParts([], 0.5).sizes).toEqual([])
    expect(connectedParts([0, 0, 0], 0).sizes).toEqual([])
  })

  it('labels 200,000 points in well under a second', () => {
    const count = 200_000
    const positions = new Float32Array(count * 3)
    // Two connected grids with a stray point every 2 m alongside them.
    for (let point = 0; point < count; point++) {
      const row = Math.floor(point / 500)
      positions[point * 3] = (point % 500) * (row === 0 ? 2 : 0.45)
      positions[point * 3 + 1] = row === 0 ? -5 : row * 0.45 + (row >= 200 ? 2 : 0)
    }
    const start = performance.now()
    const { labels, sizes } = connectedParts(positions, 0.5)
    const elapsed = performance.now() - start
    expect(labels.length).toBe(count)
    expect(sizes.length).toBe(502)
    expect(sizes.slice(-2)).toEqual([99_500, 100_000])
    expect(elapsed).toBeLessThan(750)
  })
})

describe('partsPerGroup', () => {
  it('reports only the groups that fall apart, with their stray points', () => {
    // Group 1: two parts of 3 and 1 points. Group 2: one part. Group 0 is never reported.
    const { positions, groups } = line([0, 0.1, 0.2, 5, 10, 10.1, 20, 30], [1, 1, 1, 1, 2, 2, 0, 0])
    expect(partsPerGroup(positions, groups, 0.2)).toEqual([{ group: 1, parts: 2, stray: 1 }])
  })

  it('handles a plot of 1,000,000 points across 100 groups in well under two seconds', () => {
    const count = 1_000_000
    const positions = new Float32Array(count * 3)
    const groups = new Uint32Array(count)
    for (let point = 0; point < count; point++) {
      const group = point % 100
      groups[point] = group + 1
      // Each group is a lattice of points 0.2 m apart, 20 m from the next group; its first point
      // lies far above it, a stray part of one point.
      const index = Math.floor(point / 100)
      const stray = index === 0
      positions[point * 3] = (group % 10) * 20 + (index % 25) * 0.2
      positions[point * 3 + 1] = Math.floor(group / 10) * 20 + (Math.floor(index / 25) % 20) * 0.2
      positions[point * 3 + 2] = stray ? 40 : Math.floor(index / 500) * 0.2
    }
    const start = performance.now()
    const parts = partsPerGroup(positions, groups, 0.5)
    expect(performance.now() - start).toBeLessThan(2000)
    expect(parts).toHaveLength(100)
    expect(parts.every(entry => entry.stray === 1)).toBe(true)
  })
})
