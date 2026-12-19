/**
 * The height slice: a band of heights, in metres above the ground under each point or
 * above the plot's lowest point, outside which points are neither drawn nor selected. Up is +z.
 */

/** What one slider step changes, in metres. */
export const HEIGHT_STEP = 0.1

/** From and to, in metres above the slice's base; `from` < `to`. */
export type HeightSlice = { from: number; to: number }

/** What heights are measured from: the ground under each point, or the plot's lowest point. */
export type HeightBase = 'ground' | 'lowest'

/**
 * The lowest and highest height: the z of the plot's lowest and highest point, in the
 * coordinates of the positions, or from 0 to the highest point above the ground.
 */
export type HeightRange = { lowest: number; highest: number }

/** The lowest and highest z among positions given as x, y, z triples. */
export function heightRangeOf(xyz: ArrayLike<number>): HeightRange {
  let lowest = Infinity
  let highest = -Infinity
  for (let i = 2; i < xyz.length; i += 3) {
    const z = xyz[i]
    if (z < lowest) lowest = z
    if (z > highest) highest = z
  }
  return lowest <= highest ? { lowest, highest } : { lowest: 0, highest: 0 }
}

/** The range of heights above the ground: from 0 to the highest point above it. */
export function groundRangeOf(heights: ArrayLike<number>): HeightRange {
  let highest = 0
  for (let i = 0; i < heights.length; i++) if (heights[i] > highest) highest = heights[i]
  return { lowest: 0, highest }
}

/** Heights above the ground in whole centimetres, as the viewport compares them: from 0 to 655 m. */
export function centimetres(heights: ArrayLike<number>) {
  const result = new Uint16Array(heights.length)
  for (let i = 0; i < heights.length; i++) result[i] = Math.max(0, Math.min(65535, Math.round(heights[i] * 100)))
  return result
}

/** How many steps the sliders have: enough for the top step to reach the highest point. */
export function heightSteps(range: HeightRange) {
  return Math.max(1, Math.ceil((range.highest - range.lowest) / HEIGHT_STEP - 1e-6))
}

/** The height at a slider position, in whole steps from 0 to the top. */
export function heightAt(position: number, range: HeightRange) {
  const step = Math.round(Math.max(0, Math.min(heightSteps(range), position)))
  return roundStep(step * HEIGHT_STEP)
}

/** The slider position of a height, kept to the slider. */
export function heightPosition(height: number, range: HeightRange) {
  return Math.round(Math.max(0, Math.min(heightSteps(range), height / HEIGHT_STEP)))
}

/** The height of the top step, at or just above the highest point. */
export function topHeight(range: HeightRange) {
  return roundStep(heightSteps(range) * HEIGHT_STEP)
}

/**
 * The slice with `from` moved: kept to the plot and at least a step below `to`, which
 * moves up out of the way when needed. Undefined when it covers the whole plot.
 */
export function withFrom(slice: HeightSlice | undefined, from: number, range: HeightRange) {
  const top = topHeight(range)
  const start = clampHeight(from, 0, roundStep(top - HEIGHT_STEP))
  const end = Math.max(slice?.to ?? top, roundStep(start + HEIGHT_STEP))
  return sliceOrWhole({ from: start, to: Math.min(end, top) }, range)
}

/** The slice with `to` moved, as `withFrom`: `from` moves down out of the way when needed. */
export function withTo(slice: HeightSlice | undefined, to: number, range: HeightRange) {
  const top = topHeight(range)
  const end = clampHeight(to, HEIGHT_STEP, top)
  const start = Math.min(slice?.from ?? 0, roundStep(end - HEIGHT_STEP))
  return sliceOrWhole({ from: Math.max(0, start), to: end }, range)
}

/** The slice, or undefined when it covers the whole plot and so limits nothing. */
export function sliceOrWhole(slice: HeightSlice, range: HeightRange): HeightSlice | undefined {
  return slice.from <= 0 && slice.to >= topHeight(range) ? undefined : slice
}

/**
 * The z values a slice keeps, in the coordinates of the positions. An end at the bottom
 * or top of the plot is open, so points there can't fall out by rounding.
 */
export function sliceLimits(slice: HeightSlice, range: HeightRange) {
  return {
    min: slice.from <= 0 ? -Infinity : range.lowest + slice.from,
    max: slice.to >= topHeight(range) ? Infinity : range.lowest + slice.to,
  }
}

/** Whether a point at height `z` (in the coordinates of the positions) is in the z limits. */
export function inLimits(z: number, limits: { min: number; max: number }) {
  return z >= limits.min && z <= limits.max
}

/**
 * The slice as shown: the top step can lie up to a step above the highest point, so an
 * end there shows the plot's real height (34.4 m, not 34.5 m), as "All heights" does.
 */
export function shownSlice(slice: HeightSlice, range: HeightRange): HeightSlice {
  return { from: slice.from, to: Math.min(slice.to, range.highest - range.lowest) }
}

/** A height for display, such as `2.0 m`. */
export function formatHeight(height: number) {
  return height.toFixed(1) + ' m'
}

/** The slice for display, such as `2.0 m – 8.5 m`. */
export function formatSlice(slice: HeightSlice) {
  return formatHeight(slice.from) + ' – ' + formatHeight(slice.to)
}

/** The Height button's text: `Height`, or the slice in short, such as `Height 2–8.5 m`. */
export function heightButtonText(slice: HeightSlice | undefined) {
  if (!slice) return 'Height'
  const short = (height: number) => String(roundStep(height))
  return 'Height ' + short(slice.from) + '–' + short(slice.to) + ' m'
}

function clampHeight(height: number, min: number, max: number) {
  return roundStep(Math.max(min, Math.min(max, Number.isFinite(height) ? height : min)))
}

/** Rounds to whole steps, so sums of steps don't drift (0.30000000000000004). */
function roundStep(height: number) {
  return Math.round(height / HEIGHT_STEP) / Math.round(1 / HEIGHT_STEP)
}
