import { describe, expect, it } from 'vitest'
import {
  centimetres, formatSlice, groundRangeOf, heightAt, heightButtonText, heightPosition, heightRangeOf, heightSteps, inLimits, shownSlice, sliceLimits, topHeight,
  withFrom, withTo,
} from './height-slice'

// Positions are relative to the centre of the file's bounds, so the ground sits below zero.
const range = { lowest: -12.34, highest: 18.2 }

describe('the plot heights', () => {
  it('finds the lowest and highest z among the positions', () => {
    expect(heightRangeOf(new Float32Array([5, 5, 1, -3, 9, -2, 0, 0, 4]))).toEqual({ lowest: -2, highest: 4 })
  })

  it('has a range even without points', () => {
    expect(heightRangeOf(new Float32Array())).toEqual({ lowest: 0, highest: 0 })
    expect(heightSteps({ lowest: 0, highest: 0 })).toBe(1)
  })

  it('measures from the ground from 0 to the highest point above it', () => {
    expect(groundRangeOf(Float32Array.of(0, 2.5, 31.27, 0.4))).toEqual({ lowest: 0, highest: Math.fround(31.27) })
    expect(groundRangeOf(new Float32Array())).toEqual({ lowest: 0, highest: 0 })
  })

  it('keeps heights above the ground in whole centimetres, as the viewport compares them', () => {
    expect([...centimetres(Float32Array.of(0, 1.234, 1.996, -0.2, 900))]).toEqual([0, 123, 200, 0, 65535])
  })
})

describe('the sliders', () => {
  it('step by 0.1 m up to the highest point', () => {
    expect(heightSteps(range)).toBe(306)
    expect(topHeight(range)).toBe(30.6)
    expect(heightAt(0, range)).toBe(0)
    expect(heightAt(20, range)).toBe(2)
    expect(heightAt(85, range)).toBe(8.5)
    expect(heightAt(306, range)).toBe(30.6)
  })

  it('give each height back its position, and keep outside values to the ends', () => {
    for (const position of [0, 1, 3, 77, 305, 306]) expect(heightPosition(heightAt(position, range), range)).toBe(position)
    expect(heightAt(-5, range)).toBe(0)
    expect(heightAt(9999, range)).toBe(30.6)
    expect(heightPosition(-1, range)).toBe(0)
    expect(heightPosition(100, range)).toBe(306)
  })

  it('reach the highest point exactly when the height is whole steps', () => {
    expect(heightSteps({ lowest: 0, highest: 30 })).toBe(300)
    expect(heightSteps({ lowest: 0.1, highest: 0.4 })).toBe(3)
  })
})

describe('a slice', () => {
  it('is none while it covers the whole plot', () => {
    expect(withFrom(undefined, 0, range)).toBeUndefined()
    expect(withTo(undefined, 30.6, range)).toBeUndefined()
    expect(withTo({ from: 2, to: 8 }, 30.6, range)).toEqual({ from: 2, to: 30.6 })
    expect(withFrom({ from: 2, to: 30.6 }, 0, range)).toBeUndefined()
  })

  it('starts from the whole plot', () => {
    expect(withFrom(undefined, 2, range)).toEqual({ from: 2, to: 30.6 })
    expect(withTo(undefined, 8.5, range)).toEqual({ from: 0, to: 8.5 })
  })

  it('pushes the other end along, keeping a step between them', () => {
    expect(withFrom({ from: 2, to: 8 }, 9, range)).toEqual({ from: 9, to: 9.1 })
    expect(withTo({ from: 2, to: 8 }, 1, range)).toEqual({ from: 0.9, to: 1 })
    expect(withFrom({ from: 2, to: 8 }, 8, range)).toEqual({ from: 8, to: 8.1 })
    expect(withTo({ from: 2, to: 8 }, 0, range)).toEqual({ from: 0, to: 0.1 })
    expect(withFrom({ from: 2, to: 8 }, 30.6, range)).toEqual({ from: 30.5, to: 30.6 })
  })

  it('keeps to the plot and to whole steps', () => {
    expect(withFrom({ from: 2, to: 8 }, -4, range)).toEqual({ from: 0, to: 8 })
    expect(withTo({ from: 2, to: 8 }, 99, range)).toEqual({ from: 2, to: 30.6 })
    expect(withFrom({ from: 2, to: 8 }, 0.1 + 0.2, range)).toEqual({ from: 0.3, to: 8 })
    expect(withFrom({ from: 2, to: 8 }, NaN, range)).toEqual({ from: 0, to: 8 })
  })

  it('keeps the z values between its ends, open at the bottom and top of the plot', () => {
    const limits = sliceLimits({ from: 1, to: 6 }, range)
    expect(limits.min).toBeCloseTo(-11.34)
    expect(limits.max).toBeCloseTo(-6.34)
    expect(inLimits(-12, limits)).toBe(false)
    expect(inLimits(-9, limits)).toBe(true)
    expect(inLimits(-6, limits)).toBe(false)
    expect(sliceLimits({ from: 0, to: 6 }, range).min).toBe(-Infinity)
    expect(sliceLimits({ from: 1, to: 30.6 }, range).max).toBe(Infinity)
  })

  it('shows as its two heights', () => {
    expect(formatSlice({ from: 2, to: 8.5 })).toBe('2.0 m – 8.5 m')
    const range = { lowest: 0, highest: 34.40001 }
    expect(topHeight(range)).toBe(34.5)
    expect(formatSlice(shownSlice({ from: 2, to: topHeight(range) }, range))).toBe('2.0 m – 34.4 m')
    expect(shownSlice({ from: 2, to: 8 }, range)).toEqual({ from: 2, to: 8 })
    expect(heightButtonText(undefined)).toBe('Height')
    expect(heightButtonText({ from: 2, to: 8 })).toBe('Height 2–8 m')
    expect(heightButtonText({ from: 0.5, to: 12.3 })).toBe('Height 0.5–12.3 m')
  })
})
