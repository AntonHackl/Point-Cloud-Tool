/**
 * The depth limit of the Lasso and Brush tools: a far plane, in metres from the
 * camera, beyond which points are neither drawn nor selected. Without a limit the
 * camera's own far plane applies.
 */

/** Distances the slider covers, from close to the camera to the far side of the cloud. */
export type FarRange = { min: number; max: number }

/** Slider steps. The last step means no limit. */
export const FAR_SLIDER_STEPS = 1000

/** The limit at a slider position from 0 to `FAR_SLIDER_STEPS`, on a log scale; undefined at the top. */
export function farLimitAt(position: number, range: FarRange): number | undefined {
  if (position >= FAR_SLIDER_STEPS) return undefined
  const t = Math.max(0, position) / (FAR_SLIDER_STEPS - 1)
  return range.min * (range.max / range.min) ** Math.min(1, t)
}

/** The slider position of a limit, the top step for none. */
export function farSliderPosition(limit: number | undefined, range: FarRange) {
  if (limit === undefined) return FAR_SLIDER_STEPS
  const t = Math.log(limit / range.min) / Math.log(range.max / range.min)
  return Math.round(Math.max(0, Math.min(1, t)) * (FAR_SLIDER_STEPS - 1))
}

/** Scroll distance in pixels that changes the limit by a factor of 1.15, as one wheel notch. */
const WHEEL_NOTCH = 100

/**
 * The limit after scrolling by `delta` pixels: up brings it closer. Scrolling down
 * past the far end of the range removes the limit, and scrolling up from no limit
 * starts at the far end.
 */
export function scrollFarLimit(limit: number | undefined, delta: number, range: FarRange) {
  const from = limit ?? range.max
  const next = Math.max(range.min, from * 1.15 ** (delta / WHEEL_NOTCH))
  if (limit === undefined && delta >= 0) return undefined
  return next > range.max && delta > 0 ? undefined : next
}

/** A limit for display, such as `0.85 m`, `12.4 m`, or `140 m`. */
export function formatFarLimit(limit: number | undefined) {
  if (limit === undefined) return 'Far plane'
  const digits = limit < 1 ? 2 : limit < 100 ? 1 : 0
  return limit.toFixed(digits) + ' m'
}
