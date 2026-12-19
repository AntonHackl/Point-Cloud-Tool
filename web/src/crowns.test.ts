import { describe, expect, test } from 'vitest'
import { crownPieces, largestPart } from './crowns'

/** A stem at (x, y): a column every 5 cm from the ground to 4 m. */
function stem(x: number, y: number) {
  const points: number[] = []
  for (let z = 0; z <= 4; z += 0.05) points.push(x, y, z)
  return points
}

/** A box of points every `step` metres. */
function box(from: [number, number, number], to: [number, number, number], step = 0.25) {
  const points: number[] = []
  for (let x = from[0]; x <= to[0] + 1e-9; x += step) {
    for (let y = from[1]; y <= to[1] + 1e-9; y += step) for (let z = from[2]; z <= to[2] + 1e-9; z += step) points.push(x, y, z)
  }
  return points
}

/** Two trees 6 m apart, 14 m tall, with crowns 3 m across from 5 m up, and a part of tree 2's crown labelled `piece`. */
function twoTrees(piece: number) {
  const parts = [
    { points: stem(0, 0), group: 1 },
    { points: box([-1.5, -1.5, 5], [1.5, 1.5, 14]), group: 1 },
    { points: stem(6, 0), group: 2 },
    // Tree 2's crown: the side facing away from tree 1 keeps its label, the rest may be given away.
    { points: box([6.25, -1.5, 5], [7.5, 1.5, 14]), group: 2 },
    { points: box([4.5, -1.5, 5], [6, 1.5, 14]), group: piece },
  ]
  const positions = new Float32Array(parts.flatMap(part => part.points))
  const groups = new Uint32Array(positions.length / 3)
  let at = 0
  for (const part of parts) {
    groups.fill(part.group, at, at + part.points.length / 3)
    at += part.points.length / 3
  }
  // The ground is flat at z = 0, so the heights are the z values.
  const heights = Float32Array.from({ length: groups.length }, (_, point) => positions[point * 3 + 2])
  const unassigned = new Uint8Array(4)
  unassigned[0] = 1
  return { positions, groups, heights, unassigned, piece: parts[4].points.length / 3 }
}

describe('crownPieces', () => {
  test('marks part of a crown given to the tree next to it, and names that tree', () => {
    const { positions, groups, heights, unassigned, piece } = twoTrees(1)
    const found = crownPieces(positions, heights, groups, unassigned)
    expect(found.map(({ group, to }) => ({ group, to }))).toEqual([{ group: 1, to: 2 }])
    // Only points of the piece that lie much nearer tree 2's stem: none of tree 1's own crown.
    const [{ points, cubes }] = found
    expect(points.every(point => positions[point * 3] > 3)).toBe(true)
    expect(points.length).toBeGreaterThan(piece / 2)
    expect(cubes).toBeGreaterThanOrEqual(300)
  })

  test('leaves trees whose crowns keep to their own space', () => {
    const { positions, groups, heights, unassigned } = twoTrees(2)
    expect(crownPieces(positions, heights, groups, unassigned)).toEqual([])
  })

  test('gives a taller tree more reach: a short tree beside it does not claim its crown', () => {
    // Tree 1, 14 m, reaches 4 m towards a 3 m tall shrub instance 2 m beside its stem.
    const parts = [
      { points: stem(0, 0), group: 1 },
      { points: box([-4, -2, 5], [4, 2, 14]), group: 1 },
      { points: stem(2.5, 3), group: 2 },
      { points: box([2, 2.5, 0], [3, 3.5, 3]), group: 2 },
    ]
    const positions = new Float32Array(parts.flatMap(part => part.points))
    const groups = new Uint32Array(positions.length / 3)
    let at = 0
    for (const part of parts) {
      groups.fill(part.group, at, at + part.points.length / 3)
      at += part.points.length / 3
    }
    const heights = Float32Array.from({ length: groups.length }, (_, point) => positions[point * 3 + 2])
    expect(crownPieces(positions, heights, groups, Uint8Array.of(1, 0, 0))).toEqual([])
  })

  test('skips points with no instance and needs two stems', () => {
    const { positions, groups, heights } = twoTrees(1)
    expect(crownPieces(positions, heights, groups, Uint8Array.of(1, 0, 1))).toEqual([])
  })
})

describe('largestPart', () => {
  test('takes the part with the most points, its cubes touching at corners too', () => {
    const positions = new Float32Array([0.1, 0.1, 0.1, 0.6, 0.6, 0.6, 0.7, 0.7, 0.7, 5, 5, 5])
    expect(largestPart(positions, [0, 1, 2, 3])).toEqual({ points: [0, 1, 2], cubes: 2 })
  })
})
