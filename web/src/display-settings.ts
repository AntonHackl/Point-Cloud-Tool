import { createStore, type Store } from './store'

/** How the cloud is drawn. Kept per browser, not per plot. */
export type DisplaySettings = {
  /** Diameter of a point in CSS pixels. */
  pointSize: number
  /** Eye-dome lighting: shades points by depth, so shapes and edges stand out. */
  edl: boolean
  /** How dark eye-dome lighting makes depth edges. */
  edlStrength: number
  /** Ambient occlusion: darkens hollows, such as where stems meet the ground or inside crowns. */
  ssao: boolean
  /** How dark ambient occlusion makes hollows. */
  ssaoStrength: number
  /** How far ambient occlusion looks for hollows, in metres. */
  ssaoRadius: number
  /** How much of their color points outside an isolation keep, from 0 (not drawn) to 1. */
  contextStrength: number
  /** Excludes reviewed instances outside the current focus from selection. */
  protectReviewed: boolean
  /** Lists the instances that fall apart first in the review, most stray points first. */
  strayFirst: boolean
}

/** Smallest and largest point size, in CSS pixels, and the step between sizes. */
export const MIN_POINT_SIZE = 1
export const MAX_POINT_SIZE = 10
export const POINT_SIZE_STEP = 0.5
export const MIN_EDL_STRENGTH = 0.1
export const MAX_EDL_STRENGTH = 3
export const MIN_SSAO_STRENGTH = 0.1
export const MAX_SSAO_STRENGTH = 3
export const MIN_SSAO_RADIUS = 0.1
export const MAX_SSAO_RADIUS = 3
export const DEFAULT_DISPLAY: DisplaySettings = {
  pointSize: 3, edl: false, edlStrength: 1, ssao: false, ssaoStrength: 1, ssaoRadius: 0.5, contextStrength: 0.3, protectReviewed: false,
  strayFirst: false,
}

const STORAGE_KEY = 'point-cloud-tool:display'

/** Keeps a point size within the limits, on a multiple of the step. */
export function clampPointSize(size: number) {
  if (!Number.isFinite(size)) return DEFAULT_DISPLAY.pointSize
  const stepped = Math.round(size / POINT_SIZE_STEP) * POINT_SIZE_STEP
  return Math.max(MIN_POINT_SIZE, Math.min(MAX_POINT_SIZE, stepped))
}

/** The next point size one step smaller or larger, within the limits. */
export function stepPointSize(size: number, direction: 1 | -1) {
  return clampPointSize(size + direction * POINT_SIZE_STEP)
}

/** Keeps an eye-dome lighting strength within the limits, to one decimal. */
export function clampEdlStrength(strength: number) {
  return clampTenths(strength, MIN_EDL_STRENGTH, MAX_EDL_STRENGTH, DEFAULT_DISPLAY.edlStrength)
}

/** Keeps a value within limits, to one decimal, or the fallback when it isn't a number. */
function clampTenths(value: number, min: number, max: number, fallback: number) {
  if (!Number.isFinite(value)) return fallback
  return Math.max(min, Math.min(max, Math.round(value * 10) / 10))
}

/** Keeps an ambient occlusion strength within the limits, to one decimal. */
export function clampSsaoStrength(strength: number) {
  return clampTenths(strength, MIN_SSAO_STRENGTH, MAX_SSAO_STRENGTH, DEFAULT_DISPLAY.ssaoStrength)
}

/** Keeps an ambient occlusion radius within the limits, to a tenth of a metre. */
export function clampSsaoRadius(radius: number) {
  return clampTenths(radius, MIN_SSAO_RADIUS, MAX_SSAO_RADIUS, DEFAULT_DISPLAY.ssaoRadius)
}

/** Keeps a context strength between 0 and 1, in steps of 0.05. */
export function clampContextStrength(strength: number) {
  if (!Number.isFinite(strength)) return DEFAULT_DISPLAY.contextStrength
  return Math.max(0, Math.min(1, Math.round(strength * 20) / 20))
}

/** Reads stored settings, falling back to the defaults for anything missing or invalid. */
export function parseDisplaySettings(text: string | null): DisplaySettings {
  let stored: Partial<Record<keyof DisplaySettings, unknown>> = {}
  try {
    const value: unknown = text ? JSON.parse(text) : {}
    if (value && typeof value === 'object') stored = value
  } catch {
    // Unreadable settings: start from the defaults.
  }
  const { pointSize, edl, edlStrength, ssao, ssaoStrength, ssaoRadius, contextStrength, protectReviewed, strayFirst } = stored
  return {
    pointSize: typeof pointSize === 'number' ? clampPointSize(pointSize) : DEFAULT_DISPLAY.pointSize,
    edl: typeof edl === 'boolean' ? edl : DEFAULT_DISPLAY.edl,
    edlStrength: typeof edlStrength === 'number' ? clampEdlStrength(edlStrength) : DEFAULT_DISPLAY.edlStrength,
    ssao: typeof ssao === 'boolean' ? ssao : DEFAULT_DISPLAY.ssao,
    ssaoStrength: typeof ssaoStrength === 'number' ? clampSsaoStrength(ssaoStrength) : DEFAULT_DISPLAY.ssaoStrength,
    ssaoRadius: typeof ssaoRadius === 'number' ? clampSsaoRadius(ssaoRadius) : DEFAULT_DISPLAY.ssaoRadius,
    contextStrength: typeof contextStrength === 'number' ? clampContextStrength(contextStrength) : DEFAULT_DISPLAY.contextStrength,
    protectReviewed: protectReviewed === true,
    strayFirst: strayFirst === true,
  }
}

/** The display settings, loaded from and saved to local storage when it is available. */
export function createDisplaySettings(storage: Pick<Storage, 'getItem' | 'setItem'> | undefined = safeLocalStorage()): Store<DisplaySettings> {
  let text: string | null = null
  try {
    text = storage?.getItem(STORAGE_KEY) ?? null
  } catch {
    // Storage may be blocked; use the defaults.
  }
  const store = createStore(parseDisplaySettings(text))
  store.subscribe(settings => {
    try {
      storage?.setItem(STORAGE_KEY, JSON.stringify(settings))
    } catch {
      // Not saved; the settings still apply for this session.
    }
  })
  return store
}

function safeLocalStorage() {
  try {
    return typeof localStorage === 'undefined' ? undefined : localStorage
  } catch {
    return undefined
  }
}
