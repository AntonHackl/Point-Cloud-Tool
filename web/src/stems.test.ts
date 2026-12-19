import { describe, expect, test } from 'vitest'
import { heightsAboveGround, stemsOf, stemsPerGroup } from './stems'

/** Points of a flat ground from (0, 0) to (size, size) at z = 0, every `step` metres. */
function ground(size: number, step = 0.25) {
  const points: number[] = []
  for (let x = 0; x <= size; x += step) for (let y = 0; y <= size; y += step) points.push(x, y, 0)
  return points
}

/** A stem: a thin column at (x, y) from the ground to `top`, every 5 cm, with a crown above `crown`. */
function tree(x: number, y: number, top = 12, crown = 4) {
  const points: number[] = []
  for (let z = 0; z <= top; z += 0.05) {
    points.push(x, y, z)
    if (z >= crown) for (let angle = 0; angle < 6; angle++) {
      const reach = 1.5 * (top - z) / (top - crown)
      points.push(x + reach * Math.cos(angle), y + reach * Math.sin(angle), z)
    }
  }
  return points
}

function plot(...parts: { points: number[]; group: number }[]) {
  const positions = new Float32Array(parts.flatMap(part => part.points))
  const groups = new Uint32Array(positions.length / 3)
  let at = 0
  for (const part of parts) {
    groups.fill(part.group, at, at + part.points.length / 3)
    at += part.points.length / 3
  }
  const unassigned = new Uint8Array(8)
  unassigned[0] = 1
  return { positions, groups, unassigned, heights: heightsAboveGround(positions) }
}

describe('heightsAboveGround', () => {
  test('measures from the lowest points around, not from the plot\'s lowest point', () => {
    // Ground sloping up 1 m per 10 m, a point 2 m above it at x = 20.
    const points: number[] = []
    for (let x = 0; x <= 30; x += 0.5) for (let y = 0; y <= 10; y += 0.5) points.push(x, y, x / 10)
    points.push(20, 5, 4)
    const heights = heightsAboveGround(new Float32Array(points))
    expect(heights[heights.length - 1]).toBeCloseTo(2, 0)
  })
})

describe('stemsPerGroup', () => {
  test('one stem: nothing to report', () => {
    const { positions, groups, unassigned, heights } = plot({ points: ground(20), group: 0 }, { points: tree(10, 10), group: 1 })
    expect(stemsPerGroup(positions, heights, groups, unassigned)).toEqual([])
  })

  test('two stems in one instance, with a point on each about 1.3 m up', () => {
    const { positions, groups, unassigned, heights } = plot(
      { points: ground(20), group: 0 }, { points: [...tree(8, 10), ...tree(11, 10)], group: 1 },
    )
    const [found] = stemsPerGroup(positions, heights, groups, unassigned)
    expect(found).toMatchObject({ group: 1, stems: 2 })
    expect(found.points).toHaveLength(2)
    for (const point of found.points) expect(heights[point]).toBeCloseTo(1.3, 0)
  })

  test('a crown without its stem names the instance whose stem stands below', () => {
    const whole = tree(10, 10)
    const top: number[] = []
    const rest: number[] = []
    for (let i = 0; i < whole.length; i += 3) (whole[i + 2] >= 7 ? top : rest).push(whole[i], whole[i + 1], whole[i + 2])
    const { positions, groups, unassigned, heights } = plot({ points: ground(20), group: 0 }, { points: rest, group: 1 }, { points: top, group: 2 })
    expect(stemsPerGroup(positions, heights, groups, unassigned)).toEqual([{ group: 2, stems: 0, points: [], below: 1 }])
  })

  test('a crown nearest one stem and touching another tree names both, nearest stem first', () => {
    const whole = tree(10, 10)
    const top: number[] = []
    for (let i = 0; i < whole.length; i += 3) if (whole[i + 2] >= 7) top.push(whole[i], whole[i + 1], whole[i + 2])
    // Instance 2's stem stands 4 m away, but a long branch of it runs along the crown's lowest metre.
    const reaching = tree(14, 10)
    for (let x = 10.2; x < 14; x += 0.02) reaching.push(x, 10, 7.5)
    const { positions, groups, unassigned, heights } = plot(
      { points: ground(20), group: 0 }, { points: tree(12.5, 10), group: 1 }, { points: reaching, group: 2 }, { points: top, group: 3 },
    )
    expect(stemsPerGroup(positions, heights, groups, unassigned)).toEqual([{ group: 3, stems: 0, points: [], maybe: [1, 2] }])
  })

  test('a stem with no instance under a crown', () => {
    const whole = tree(10, 10)
    const stem: number[] = []
    const rest: number[] = []
    for (let i = 0; i < whole.length; i += 3) (whole[i + 2] < 3.5 ? stem : rest).push(whole[i], whole[i + 1], whole[i + 2])
    const { positions, groups, unassigned, heights } = plot({ points: [...ground(20), ...stem], group: 0 }, { points: rest, group: 1 })
    expect(stemsPerGroup(positions, heights, groups, unassigned)).toEqual([{ group: 1, stems: 0, points: [], below: 0 }])
  })

  test('a tree on the ground whose stem section another instance holds names no instance', () => {
    // Tree 1's stem from 1 to 3.5 m went to instance 2, whose own stem stands 0.4 m away.
    const whole = tree(10, 10)
    const section: number[] = []
    const rest: number[] = []
    for (let i = 0; i < whole.length; i += 3) {
      const z = whole[i + 2]
      ;(z >= 1 && z < 3.5 && whole[i] === 10 && whole[i + 1] === 10 ? section : rest).push(whole[i], whole[i + 1], z)
    }
    const { positions, groups, unassigned, heights } = plot(
      { points: ground(20), group: 0 }, { points: rest, group: 1 }, { points: [...tree(10.4, 10), ...section], group: 2 },
    )
    expect(stemsPerGroup(positions, heights, groups, unassigned)).toContainEqual({ group: 1, stems: 0, points: [], grounded: true })
  })

  test('low branches in one or two slices are not a second stem', () => {
    const points = tree(10, 10)
    // A branch 2 m out at 2.2-2.8 m above the ground.
    for (let z = 2.2; z < 2.8; z += 0.02) for (let r = 0.3; r <= 2; r += 0.1) points.push(10 + r, 10, z)
    const { positions, groups, unassigned, heights } = plot({ points: ground(20), group: 0 }, { points, group: 1 })
    expect(stemsPerGroup(positions, heights, groups, unassigned)).toEqual([])
  })

  test('skips instances lower than 5 m, such as cars', () => {
    const car: number[] = []
    for (let x = 5; x <= 9; x += 0.1) for (let y = 5; y <= 7; y += 0.1) car.push(x, y, 1.4)
    const { positions, groups, unassigned, heights } = plot({ points: ground(20), group: 0 }, { points: car, group: 1 })
    expect(stemsPerGroup(positions, heights, groups, unassigned)).toEqual([])
  })
})

test('stemsOf without points finds none', () => {
  expect(stemsOf(new Float32Array(0), new Float32Array(0), [])).toEqual({ stems: 0, points: [] })
})
