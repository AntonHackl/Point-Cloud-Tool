import { describe, expect, it } from 'vitest'
import { MAX_SEEDS, NO_PART, SPLIT_VOXEL, splitTrees } from './tree-split'

/** A stem from the ground to 10 m and a crown of discs from 7 to 10 m around (x, y), with which tree each point is. */
function tree(x: number, y: number, radius: number, owner: number, xyz: number[], truth: number[]) {
  for (let step = 0; step <= 100; step++) {
    for (const [dx, dy] of [[0, 0], [0.1, 0], [0, 0.1], [0.1, 0.1]]) {
      xyz.push(x + dx, y + dy, step / 10)
      truth.push(owner)
    }
  }
  for (let layer = 70; layer <= 100; layer++) {
    const z = layer / 10
    for (let i = -Math.floor(radius * 10); i <= radius * 10; i++) {
      for (let j = -Math.floor(radius * 10); j <= radius * 10; j++) {
        const dx = i / 10
        const dy = j / 10
        if (dx * dx + dy * dy > radius * radius) continue
        xyz.push(x + dx, y + dy, z)
        truth.push(owner)
      }
    }
  }
}

/** The index of the point nearest to (x, y, z). */
function nearest(xyz: number[], x: number, y: number, z: number) {
  let best = 0
  let distance = Infinity
  for (let point = 0; point < xyz.length / 3; point++) {
    const squared = (xyz[point * 3] - x) ** 2 + (xyz[point * 3 + 1] - y) ** 2 + (xyz[point * 3 + 2] - z) ** 2
    if (squared < distance) {
      distance = squared
      best = point
    }
  }
  return best
}

describe('splitTrees', () => {
  it('gives each crown point of two trees whose crowns touch to its own stem', () => {
    const xyz: number[] = []
    const truth: number[] = []
    // Crowns of radius 1.55 m around stems 3.2 m apart: their outer points are 0.2 m apart, in
    // neighbouring cubes, so the crowns are connected. (Points of two trees in one cube go together.)
    tree(0, 0, 1.55, 0, xyz, truth)
    tree(3.2, 0, 1.55, 1, xyz, truth)
    const seeds = [nearest(xyz, 0, 0, 1.3), nearest(xyz, 3.2, 0, 1.3)]
    // With cubes smaller than the gap, every point goes to its own stem.
    const { parts, counts, unreached } = splitTrees(Float32Array.from(xyz), seeds, 0.15)
    let wrong = 0
    for (let point = 0; point < truth.length; point++) if (parts[point] !== truth[point]) wrong++
    expect(wrong).toBe(0)
    // With the default cubes, the cut may stray by a cube or two where the crowns touch, no further.
    const coarse = splitTrees(Float32Array.from(xyz), seeds)
    for (let point = 0; point < truth.length; point++) {
      if (Math.abs(xyz[point * 3] - 1.6) > 2 * SPLIT_VOXEL) expect(coarse.parts[point]).toBe(truth[point])
    }
    expect(counts[0] + counts[1]).toBe(truth.length)
    expect(unreached).toBe(0)
    // The crowns touch: from the first stem alone, a path reaches every point of the second tree.
    expect(splitTrees(Float32Array.from(xyz), [seeds[0]]).unreached).toBe(0)
  })

  it('splits the same with clicks at different heights on the stems', () => {
    const xyz: number[] = []
    const truth: number[] = []
    tree(0, 0, 1.55, 0, xyz, truth)
    tree(3.2, 0, 1.55, 1, xyz, truth)
    // One click near the ground, one high on the other stem, just below its crown.
    const { parts } = splitTrees(Float32Array.from(xyz), [nearest(xyz, 0, 0, 0.5), nearest(xyz, 3.2, 0, 6.5)], 0.15)
    let wrong = 0
    for (let point = 0; point < truth.length; point++) if (parts[point] !== truth[point]) wrong++
    expect(wrong).toBe(0)
  })

  it('splits disconnected parts by their seeds and gives a part without a seed to the nearest tree', () => {
    // Three short rods far apart: seeds in the first two; the third is nearer the second.
    const xyz: number[] = []
    for (const x of [0, 5, 7]) for (let z = 0; z <= 2; z += 0.05) xyz.push(x, 0, z)
    const rod = xyz.length / 9
    const { parts, counts, unreached } = splitTrees(Float32Array.from(xyz), [0, rod])
    expect([...parts.slice(0, rod)].every(part => part === 0)).toBe(true)
    expect([...parts.slice(rod)].every(part => part === 1)).toBe(true)
    expect(counts).toEqual([rod, 2 * rod])
    expect(unreached).toBe(rod)
  })

  it('gives everything to a single seed', () => {
    const xyz = [0, 0, 0, 0, 0, 0.1, 9, 9, 9]
    const { parts, counts, unreached } = splitTrees(Float32Array.from(xyz), [1])
    expect([...parts]).toEqual([0, 0, 0])
    expect(counts).toEqual([3])
    expect(unreached).toBe(1)
  })

  it('handles no points and no seeds', () => {
    expect(splitTrees(new Float32Array(0), [0, 1])).toEqual({ parts: new Uint8Array(0), counts: [0, 0], unreached: 0 })
    const none = splitTrees(Float32Array.from([0, 0, 0, 1, 1, 1]), [])
    expect([...none.parts]).toEqual([NO_PART, NO_PART])
    expect(none.counts).toEqual([])
  })

  it('lets the first of two seeds in one cube take it', () => {
    const { counts } = splitTrees(Float32Array.from([0, 0, 0, 0.01, 0, 0]), [0, 1])
    expect(counts).toEqual([2, 0])
  })

  it('refuses seeds that are not points of the instance, and too many seeds', () => {
    expect(() => splitTrees(Float32Array.from([0, 0, 0]), [1])).toThrow()
    expect(() => splitTrees(Float32Array.from([0, 0, 0]), Array(MAX_SEEDS + 1).fill(0))).toThrow()
  })

  it('splits 300,000 points in about a second', () => {
    const xyz = new Float32Array(300_000 * 3)
    let seed = 1
    const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647
    for (let point = 0; point < 300_000; point++) {
      // Two crowns 8 m wide around stems 5 m apart.
      const stem = point % 2 ? 5 : 0
      const z = random() * 20
      const spread = z > 10 ? 4 * random() : 0.2 * random()
      const angle = random() * Math.PI * 2
      xyz.set([stem + spread * Math.cos(angle), spread * Math.sin(angle), z], point * 3)
    }
    const start = performance.now()
    const { counts } = splitTrees(xyz, [0, 1])
    const elapsed = performance.now() - start
    expect(counts[0] + counts[1]).toBe(300_000)
    expect(elapsed).toBeLessThan(3000)
  })
})
