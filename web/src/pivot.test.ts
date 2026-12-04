import { describe, expect, it } from 'vitest'
import { choosePivot, DEPTH_PENALTY } from './pivot'

describe('orbit pivot', () => {
  it('prefers a foreground point a little off the centre to a background point in a gap at the centre', () => {
    const background = { point: 1, distance: 0, depth: 30 }
    const foreground = { point: 2, distance: 8, depth: 10 }
    expect(choosePivot([background, foreground], DEPTH_PENALTY)).toBe(2)
  })

  it('takes the point in the centre when the foreground is only slightly nearer', () => {
    const centre = { point: 1, distance: 0, depth: 10.5 }
    const aside = { point: 2, distance: 6, depth: 10 }
    expect(choosePivot([centre, aside], DEPTH_PENALTY)).toBe(1)
  })

  it('keeps a distant point aimed at when the foreground is far from the centre', () => {
    const aimed = { point: 1, distance: 1, depth: 80 }
    const stray = { point: 2, distance: 45, depth: 5 }
    expect(choosePivot([aimed, stray], DEPTH_PENALTY)).toBe(1)
  })

  it('takes the nearest on screen among points at the same depth', () => {
    expect(choosePivot([{ point: 1, distance: 5, depth: 10 }, { point: 2, distance: 3, depth: 10 }], DEPTH_PENALTY)).toBe(2)
  })

  it('finds nothing without candidates in front of the camera', () => {
    expect(choosePivot([], DEPTH_PENALTY)).toBeUndefined()
    expect(choosePivot([{ point: 1, distance: 0, depth: -2 }], DEPTH_PENALTY)).toBeUndefined()
  })
})
