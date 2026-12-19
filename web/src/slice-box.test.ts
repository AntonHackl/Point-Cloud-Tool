import { describe, expect, it } from 'vitest'
import { groundAt, knobsOn, sliceGround } from './slice-box'

/** Points on a 10 × 6 m slope rising 0.5 m per metre in x, each `above` metres over the ground. */
function slope(above: number) {
  const xyz: number[] = []
  const heights: number[] = []
  for (let x = 0; x <= 10; x += 0.25) {
    for (let y = 0; y <= 6; y += 0.25) {
      xyz.push(x, y, 100 + 0.5 * x + above)
      heights.push(above)
    }
  }
  return { xyz: new Float32Array(xyz), heights: new Float32Array(heights) }
}

describe('sliceGround', () => {
  it('is flat at the lowest point when heights are measured from it', () => {
    const { xyz } = slope(2)
    const ground = sliceGround(xyz, undefined, undefined, 100)!
    expect([ground.nx, ground.ny]).toEqual([1, 1])
    expect([...ground.z]).toEqual([100, 100, 100, 100])
    expect([ground.x0, ground.y0, ground.cellX, ground.cellY]).toEqual([0, 0, 10, 6])
  })

  it('follows the ground under the points', () => {
    const { xyz, heights } = slope(3)
    const ground = sliceGround(xyz, undefined, heights, 0)!
    expect([ground.nx, ground.ny]).toEqual([10, 6])
    const columns = ground.nx + 1
    for (let row = 0; row <= ground.ny; row++) {
      for (let column = 0; column <= ground.nx; column++) {
        const x = ground.x0 + column * ground.cellX
        // A node takes the mean of the cells around it, so it lies within half a cell's rise.
        expect(Math.abs(ground.z[row * columns + column] - (100 + 0.5 * x))).toBeLessThanOrEqual(0.3)
      }
    }
  })

  it('keeps to the area and fills nodes without points from their neighbours', () => {
    const { xyz, heights } = slope(1)
    // Only the points with x below 3 or above 7: a gap in the middle.
    const area = Uint32Array.from({ length: xyz.length / 3 }, (_, i) => i).filter(i => xyz[i * 3] < 3 || xyz[i * 3] > 7)
    const ground = sliceGround(xyz, area, heights, 0)!
    expect(ground.z.every(z => Number.isFinite(z))).toBe(true)
    const middle = ground.z[Math.floor(ground.nx / 2)]
    expect(middle).toBeGreaterThan(100.5)
    expect(middle).toBeLessThan(104.5)
  })

  it('puts handles at the corners and the middles of the sides, on the ground', () => {
    const { xyz, heights } = slope(2)
    const ground = sliceGround(xyz, undefined, heights, 0)!
    const knobs = knobsOn(ground)
    const spots = Array.from({ length: knobs.length / 3 }, (_, i) => [knobs[i * 3], knobs[i * 3 + 1]])
    expect(spots).toEqual([[0, 0], [5, 0], [10, 0], [10, 3], [10, 6], [5, 6], [0, 6], [0, 3]])
    for (let i = 0; i < 8; i++) expect(knobs[i * 3 + 2]).toBeCloseTo(groundAt(ground, knobs[i * 3], knobs[i * 3 + 1]), 5)
    expect(groundAt(ground, 5, 3)).toBeCloseTo(102.5, 0)
  })

  it('is undefined without points', () => {
    expect(sliceGround(new Float32Array(0), undefined, undefined, 0)).toBeUndefined()
  })
})
