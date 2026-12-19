import { describe, expect, it } from 'vitest'
import { connectedPart } from './connected'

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
