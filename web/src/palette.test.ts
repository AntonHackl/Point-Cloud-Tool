import { describe, expect, it } from 'vitest'
import { filterItems, matchScore, type PaletteItem } from './palette'

const item = (label: string, section?: string): PaletteItem => ({ label, section, run: () => {} })

describe('matchScore', () => {
  it('needs every word of the query in the label', () => {
    expect(matchScore('stem', 'Assign → Stem')).toBeDefined()
    expect(matchScore('assign stem', 'Assign → Stem')).toBeDefined()
    expect(matchScore('assign tree', 'Assign → Stem')).toBeUndefined()
    expect(matchScore('', 'Anything')).toBe(0)
  })

  it('prefers matches at the start of a word', () => {
    expect(matchScore('ex', 'Export LAZ')!).toBeGreaterThan(matchScore('ex', 'Next instance')!)
    expect(matchScore('ins', 'Go to instance 4')!).toBeGreaterThan(matchScore('ins', 'Show margins')!)
  })
})

describe('filterItems', () => {
  const items = [item('Undo'), item('Export LAZ'), item('Stem', 'Assign'), item('Next instance'), item('Low vegetation', 'Assign')]

  it('keeps the given order without a query', () => {
    expect(filterItems(items, ' ').map(entry => entry.label)).toEqual(items.map(entry => entry.label))
  })

  it('matches the section too and ranks better matches first', () => {
    expect(filterItems(items, 'assign').map(entry => entry.label)).toEqual(['Stem', 'Low vegetation'])
    expect(filterItems(items, 'ex').map(entry => entry.label)).toEqual(['Export LAZ', 'Next instance'])
    expect(filterItems(items, 'veg').map(entry => entry.label)).toEqual(['Low vegetation'])
  })
})
