/**
 * Choosing the orbit pivot from the points around the screen centre. The nearest
 * point on screen isn't always the one meant: through a gap between foreground
 * points, a point far behind can sit right at the centre. So deeper points count
 * as farther from the centre than they are.
 */

/** A point drawn near the centre: its smallest distance from it on screen, and its depth from the camera. */
export type PivotCandidate = { point: number; distance: number; depth: number }

/** Minimum point size in CSS pixels for the pivot lookup, which closes gaps between small points. */
export const PIVOT_MIN_POINT_SIZE = 6

/**
 * How many CSS pixels from the centre a point counts as farther for being twice as
 * deep as the nearest point around the centre. The penalty grows in proportion up to
 * that depth and stops there, so a point aimed at right in the centre still wins over
 * stray foreground points near the edge of the search area.
 */
export const DEPTH_PENALTY = 40

/** The point to orbit around, or undefined without candidates. `penalty` is `DEPTH_PENALTY` in screen pixels. */
export function choosePivot(candidates: Iterable<PivotCandidate>, penalty: number): number | undefined {
  const list = [...candidates].filter(candidate => candidate.depth > 0)
  let front = Infinity
  for (const { depth } of list) front = Math.min(front, depth)
  let best: number | undefined
  let bestScore = Infinity
  for (const { point, distance, depth } of list) {
    const score = distance + penalty * Math.min(1, (depth - front) / front)
    if (score < bestScore) {
      bestScore = score
      best = point
    }
  }
  return best
}
