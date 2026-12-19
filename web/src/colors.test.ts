import { describe, expect, it } from 'vitest'
import { CANDIDATES, CLASH, distinctColors, oklab, touchingPairs } from './colors'
import { instanceColor } from './instance-edits'

function labDistance(a: readonly number[], b: readonly number[]) {
  const [x, y] = [oklab(a), oklab(b)]
  return Math.hypot(x[0] - y[0], x[1] - y[1], x[2] - y[2])
}

describe('touchingPairs', () => {
  it('pairs groups in the same or touching cubes, corners included, and nothing farther', () => {
    const positions = new Float32Array([
      0.1, 0.1, 0.1, // group 1
      0.2, 0.2, 0.2, // group 2, same cube
      0.6, 0.6, 0.6, // group 3, the next cube across a corner
      2.0, 2.0, 2.0, // group 4, far away
      0.3, 0.3, 0.3, // group 5, unassigned
      0.4, 0.4, 0.4, // group 0
    ])
    const groups = new Uint32Array([1, 2, 3, 4, 5, 0])
    const unassigned = new Uint8Array(6)
    unassigned[5] = 1
    const pairs = touchingPairs(positions, groups, unassigned, 0.5)
    const found = []
    for (let index = 0; index < pairs.length; index += 2) found.push(pairs[index] + '-' + pairs[index + 1])
    expect(found.sort()).toEqual(['1-2', '1-3', '2-3'])
  })

  it('handles an empty field', () => {
    expect(touchingPairs(new Float32Array(3), new Uint32Array(1), new Uint8Array(1)).length).toBe(0)
  })
})

describe('distinctColors', () => {
  it('gives one of two touching look-alikes another color, and leaves look-alikes apart alone', () => {
    // Labels 27 and 28 got a magenta and a violet that looked alike in the forest test E6.
    const colors = new Map([[27, instanceColor('27')], [28, instanceColor('28')], [40, instanceColor('28')], [41, [90, 160, 80]]])
    expect(labDistance(colors.get(27)!, colors.get(28)!)).toBeLessThan(CLASH)
    const changed = distinctColors(colors, [27, 28, 28, 41])
    expect([...changed.keys()]).toEqual([28])
    expect(CANDIDATES.map(String)).toContain(String(changed.get(28)))
    expect(labDistance(colors.get(27)!, changed.get(28)!)).toBeGreaterThanOrEqual(CLASH)
    expect(labDistance(colors.get(41)!, changed.get(28)!)).toBeGreaterThanOrEqual(CLASH)
    // Running it again on the new colors changes nothing.
    const next = new Map(colors)
    next.set(28, changed.get(28)!)
    expect(distinctColors(next, [27, 28, 28, 41]).size).toBe(0)
  })

  it('ignores pairs with groups it has no color for', () => {
    expect(distinctColors(new Map([[1, [200, 0, 0]]]), [1, 2]).size).toBe(0)
  })

  it('has candidates that are all different and on the screen', () => {
    expect(new Set(CANDIDATES.map(String)).size).toBe(CANDIDATES.length)
    for (const color of CANDIDATES) for (const channel of color) expect(channel >= 0 && channel <= 255).toBe(true)
  })
})
