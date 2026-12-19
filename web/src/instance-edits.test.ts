import { describe, expect, it } from 'vitest'
import { instanceColor } from './instance-edits'

describe('instanceColor', () => {
  it('gives labels 0 to 19 distinct palette colors and hashes the rest as the server does', () => {
    const small = Array.from({ length: 20 }, (_, label) => instanceColor(String(label)).join(','))
    expect(new Set(small).size).toBe(20)
    expect(instanceColor('0')).toEqual([78, 121, 167])
    expect(instanceColor('19')).toEqual([160, 60, 160])
    for (const label of ['20', '-1', '123456']) {
      for (const channel of instanceColor(label)) expect(channel >= 70 && channel <= 240).toBe(true)
    }
  })
})
