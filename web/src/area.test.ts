import { describe, expect, it } from 'vitest'
import { decodeRanges, encodeRanges } from './area'

const pairs = (bytes: Uint8Array) => [...new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4)]

describe('area ranges', () => {
  it('encodes runs of points as ranges and back', () => {
    const points = new Uint32Array([0, 1, 2, 5, 9, 10])
    const bytes = encodeRanges(points)
    expect(pairs(bytes)).toEqual([0, 3, 5, 1, 9, 2])
    expect([...decodeRanges(bytes.buffer as ArrayBuffer, 11)]).toEqual([...points])
  })

  it('encodes nothing as no ranges', () => {
    expect(encodeRanges(new Uint32Array(0)).byteLength).toBe(0)
  })

  it('refuses ranges that do not fit the plot', () => {
    const ranges = (...values: number[]) => new Uint32Array(values).buffer
    expect(() => decodeRanges(ranges(8, 3), 10)).toThrow()
    expect(() => decodeRanges(ranges(0, 3, 3, 1), 10)).toThrow()
    expect(() => decodeRanges(ranges(4, 1, 0, 1), 10)).toThrow()
    expect(() => decodeRanges(ranges(0, 0), 10)).toThrow()
    expect(() => decodeRanges(new ArrayBuffer(4), 10)).toThrow()
  })
})
