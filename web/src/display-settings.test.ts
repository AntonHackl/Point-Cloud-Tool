import { describe, expect, it } from 'vitest'
import {
  clampEdlStrength, clampPointSize, clampSsaoRadius, createDisplaySettings, DEFAULT_DISPLAY, MAX_POINT_SIZE, MIN_POINT_SIZE, parseDisplaySettings, stepPointSize,
} from './display-settings'

function memoryStorage(initial: Record<string, string> = {}) {
  const items = new Map(Object.entries(initial))
  return {
    items,
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => { items.set(key, value) },
  }
}

describe('point size', () => {
  it('stays within the limits on half-pixel steps', () => {
    expect(clampPointSize(0)).toBe(MIN_POINT_SIZE)
    expect(clampPointSize(99)).toBe(MAX_POINT_SIZE)
    expect(clampPointSize(2.3)).toBe(2.5)
    expect(clampPointSize(Number.NaN)).toBe(DEFAULT_DISPLAY.pointSize)
  })

  it('steps by half a pixel and stops at the ends', () => {
    expect(stepPointSize(3, 1)).toBe(3.5)
    expect(stepPointSize(3, -1)).toBe(2.5)
    expect(stepPointSize(MIN_POINT_SIZE, -1)).toBe(MIN_POINT_SIZE)
    expect(stepPointSize(MAX_POINT_SIZE, 1)).toBe(MAX_POINT_SIZE)
  })
})

describe('stored settings', () => {
  it('falls back to the defaults for missing or broken data', () => {
    expect(parseDisplaySettings(null)).toEqual(DEFAULT_DISPLAY)
    expect(parseDisplaySettings('not json')).toEqual(DEFAULT_DISPLAY)
    expect(parseDisplaySettings('{"pointSize":"big"}')).toEqual(DEFAULT_DISPLAY)
    expect(parseDisplaySettings('{"pointSize":40}')).toEqual({ ...DEFAULT_DISPLAY, pointSize: MAX_POINT_SIZE })
    expect(parseDisplaySettings('{"edl":"yes","edlStrength":null}')).toEqual(DEFAULT_DISPLAY)
  })

  it('keeps eye-dome lighting settings', () => {
    expect(parseDisplaySettings('{"edl":true,"edlStrength":1.84}')).toEqual({ ...DEFAULT_DISPLAY, edl: true, edlStrength: 1.8 })
    expect(clampEdlStrength(0)).toBe(0.1)
    expect(clampEdlStrength(10)).toBe(3)
  })

  it('keeps ambient occlusion settings', () => {
    expect(parseDisplaySettings('{"ssao":true,"ssaoStrength":2,"ssaoRadius":1.26}'))
      .toEqual({ ...DEFAULT_DISPLAY, ssao: true, ssaoStrength: 2, ssaoRadius: 1.3 })
    expect(parseDisplaySettings('{"ssaoRadius":"far"}')).toEqual(DEFAULT_DISPLAY)
    expect(clampSsaoRadius(0)).toBe(0.1)
    expect(clampSsaoRadius(Number.NaN)).toBe(DEFAULT_DISPLAY.ssaoRadius)
  })

  it('loads what was saved and saves changes', () => {
    const storage = memoryStorage({ 'point-cloud-tool:display': '{"pointSize":5}' })
    const settings = createDisplaySettings(storage)
    expect(settings.get().pointSize).toBe(5)
    settings.set({ pointSize: 6.5 })
    expect(createDisplaySettings(storage).get().pointSize).toBe(6.5)
  })

  it('works without storage', () => {
    const settings = createDisplaySettings(undefined)
    settings.set({ pointSize: 4 })
    expect(settings.get().pointSize).toBe(4)
  })

  it('starts with reviewed protection off and remembers changes', () => {
    const storage = memoryStorage()
    const settings = createDisplaySettings(storage)
    expect(settings.get().protectReviewed).toBe(false)
    settings.set({ protectReviewed: true })
    expect(createDisplaySettings(storage).get().protectReviewed).toBe(true)
    expect(parseDisplaySettings('{"protectReviewed":"true"}').protectReviewed).toBe(false)
  })

  it('lists the review by ID until stray first is chosen, and remembers it', () => {
    const storage = memoryStorage()
    const settings = createDisplaySettings(storage)
    expect(settings.get().strayFirst).toBe(false)
    settings.set({ strayFirst: true })
    expect(createDisplaySettings(storage).get().strayFirst).toBe(true)
    expect(parseDisplaySettings('{"strayFirst":1}').strayFirst).toBe(false)
  })
})
