import { describe, expect, it } from 'vitest'
import {
  classFile, hexColor, parseClassFile, parseHexColor, resolveClasses, toDefinitions, validateClasses,
  type ClassDefinition,
} from './class-schema'

const labels = [
  { label: '10', color: [1, 1, 1] as [number, number, number] },
  { label: '2', color: [2, 2, 2] as [number, number, number] },
  { label: '4', color: [4, 4, 4] as [number, number, number] },
]

describe('resolveClasses', () => {
  it('gives unsaved fields default names, plot colors, and keys in label order', () => {
    expect(resolveClasses('classification', labels)).toEqual([
      { value: '2', name: 'Ground', color: [2, 2, 2], key: '1', present: true },
      { value: '4', name: 'Medium vegetation', color: [4, 4, 4], key: '2', present: true },
      { value: '10', name: 'Rail', color: [1, 1, 1], key: '3', present: true },
    ])
    expect(resolveClasses('semantic_pred', labels)[0].name).toBe('Class 2')
    // Names from a dataset's manifest come before the standard LAS names.
    expect(resolveClasses('classification', labels, undefined, { 2: 'floor' })[0].name).toBe('floor')
  })

  it('uses saved names and keys and keeps saved values missing from the plot', () => {
    const saved: ClassDefinition[] = [
      { value: '4', name: 'Stem', color: [9, 9, 9], key: '3' },
      { value: '7', name: 'Crown', color: [8, 8, 8] },
    ]
    const classes = resolveClasses('classification', labels, saved)
    expect(classes.map(entry => [entry.value, entry.name, entry.key, entry.present])).toEqual([
      ['2', 'Ground', undefined, true],
      ['4', 'Stem', '3', true],
      ['7', 'Crown', undefined, false],
      ['10', 'Rail', undefined, true],
    ])
    expect(toDefinitions(classes)[1]).toEqual({ value: '4', name: 'Stem', color: [9, 9, 9], key: '3' })
  })
})

describe('validateClasses', () => {
  const valid: ClassDefinition = { value: '1', name: 'Ground', color: [0, 0, 0], key: '1' }
  it('accepts valid lists and rejects what the server rejects', () => {
    expect(validateClasses([valid])).toBeUndefined()
    expect(validateClasses([])).toMatch(/empty/)
    expect(validateClasses([valid, { ...valid, name: 'Other' }])).toMatch(/twice/)
    expect(validateClasses([valid, { ...valid, value: '2', name: 'Stem' }])).toMatch(/Key 1/)
    expect(validateClasses([{ ...valid, name: '  ' }])).toMatch(/needs a name/)
    expect(validateClasses([{ ...valid, key: 'x' }])).toMatch(/digits/)
    expect(validateClasses([{ ...valid, color: [0, 0, 256] }])).toMatch(/color/)
  })
})

describe('class files', () => {
  it('round-trips class lists and reads project manifests', () => {
    const lists = { classification: [{ value: '2', name: 'Ground', color: [155, 123, 85] as [number, number, number], key: '1' }] }
    expect(parseClassFile(classFile(lists))).toEqual(lists)
    expect(parseClassFile(JSON.stringify({ version: 1, selectedInstanceField: 3, classes: lists }))).toEqual(lists)
    expect(() => parseClassFile('nope')).toThrow(/JSON/)
    expect(() => parseClassFile('{"version":1}')).toThrow(/no class lists/)
    expect(() => parseClassFile('{"classes":{"f":[{"value":"1","name":"","color":[0,0,0]}]}}')).toThrow(/needs a name/)
  })

  it('converts colors to and from hex', () => {
    expect(hexColor([155, 123, 5])).toBe('#9b7b05')
    expect(parseHexColor('#9B7B05')).toEqual([155, 123, 5])
    expect(parseHexColor('red')).toBeUndefined()
  })
})
