import { describe, expect, it } from 'vitest'
import { percent } from './areas-menu'

describe('percent', () => {
  it('shows 100 % only when every point is covered', () => {
    expect(percent(0, 0)).toBe('0 %')
    expect(percent(1, 4)).toBe((25).toLocaleString() + ' %')
    expect(percent(999_999, 1_000_000)).toBe((99.9).toLocaleString() + ' %')
    expect(percent(5, 5)).toBe((100).toLocaleString() + ' %')
  })
})
