import { describe, expect, it } from 'vitest'
import { alphaOf, covers, MAX_RADIUS, MIN_RADIUS, radiusAt, ScreenGrid, scrollRadius, sliderPosition, stepRadius, type ScreenMask } from './brush'

describe('covers', () => {
  // A 3×2 mask at (10, 20) that covers its middle column.
  const mask: ScreenMask = { left: 10, top: 20, width: 3, height: 2, alpha: new Uint8Array([0, 255, 0, 0, 200, 100]) }

  it('reads the pixel under a screen position', () => {
    expect(covers(mask, 11.5, 20.2)).toBe(true)
    expect(covers(mask, 11.9, 21.9)).toBe(true)
    expect(covers(mask, 10.5, 20.5)).toBe(false)
    expect(covers(mask, 12.5, 21.5)).toBe(false)
  })

  it('is false outside the mask', () => {
    expect(covers(mask, 9.9, 20.5)).toBe(false)
    expect(covers(mask, 11.5, 22)).toBe(false)
    expect(covers(mask, 11.5, 19.9)).toBe(false)
  })
})

describe('alphaOf', () => {
  it('keeps every fourth byte', () => {
    expect([...alphaOf([1, 2, 3, 4, 5, 6, 7, 8], 2)]).toEqual([4, 8])
  })
})

describe('stepRadius', () => {
  it('changes by at least a pixel and stays within the limits', () => {
    expect(stepRadius(4, 1)).toBe(5)
    expect(stepRadius(4, -1)).toBe(3)
    expect(stepRadius(40, 1)).toBe(50)
    expect(stepRadius(50, -1)).toBe(40)
    expect(stepRadius(MIN_RADIUS, -1)).toBe(MIN_RADIUS)
    expect(stepRadius(MAX_RADIUS, 1)).toBe(MAX_RADIUS)
  })
})

describe('ScreenGrid', () => {
  // Point ids 7, 8, 9 at (5, 5), (40, 5) and (100, 70) on a 128×80 screen with 32 px cells.
  const grid = new ScreenGrid(new Float32Array([5, 5, 40, 5, 100, 70]), new Uint32Array([7, 8, 9]), 128, 80)
  const visited = (left: number, top: number, right: number, bottom: number) => {
    const ids: number[] = []
    grid.forEachIn(left, top, right, bottom, id => ids.push(id))
    return ids.sort()
  }

  it('visits the points of the cells under a rectangle', () => {
    expect(visited(0, 0, 10, 10)).toEqual([7])
    expect(visited(30, 0, 34, 10)).toEqual([7, 8])
    expect(visited(90, 60, 200, 200)).toEqual([9])
    expect(visited(0, 0, 128, 80)).toEqual([7, 8, 9])
  })

  it('passes the screen position along', () => {
    const positions: number[][] = []
    grid.forEachIn(96, 64, 127, 79, (id, x, y) => positions.push([id, x, y]))
    expect(positions).toEqual([[9, 100, 70]])
  })
})

describe('size controls', () => {
  it('maps the slider logarithmically between the limits', () => {
    expect(radiusAt(0)).toBe(MIN_RADIUS)
    expect(radiusAt(1)).toBe(MAX_RADIUS)
    expect(sliderPosition(MIN_RADIUS)).toBe(0)
    expect(sliderPosition(MAX_RADIUS)).toBeCloseTo(1)
    for (const radius of [5, 20, 77]) expect(radiusAt(sliderPosition(radius))).toBe(radius)
  })

  it('grows when scrolling up and shrinks when scrolling down, by 15% a notch', () => {
    expect(scrollRadius(20, -100)).toBeCloseTo(23)
    expect(scrollRadius(20, 100)).toBeCloseTo(20 / 1.15)
    expect(scrollRadius(20, -50)).toBeGreaterThan(20)
    expect(scrollRadius(MAX_RADIUS, -100)).toBe(MAX_RADIUS)
    expect(scrollRadius(MIN_RADIUS, 100)).toBe(MIN_RADIUS)
  })
})
