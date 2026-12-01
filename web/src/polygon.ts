export type Point2 = { x: number; y: number }
/** How a finished polygon changes the selection. */
export type SelectionOp = 'replace' | 'add' | 'subtract'

/** Pixels within which a click on the first corner closes the polygon. */
export const SNAP_RADIUS = 10
/** Pixels within which a click on the last corner finishes, as after a double-click. */
const REPEAT_RADIUS = 4

export function operationFor(event: { shiftKey: boolean; ctrlKey: boolean; metaKey: boolean }): SelectionOp {
  if (event.ctrlKey || event.metaKey) return 'subtract'
  return event.shiftKey ? 'add' : 'replace'
}

const distance = (a: Point2, b: Point2) => Math.hypot(a.x - b.x, a.y - b.y)

/** What a left click does to a polygon in progress. */
export function clickAction(corners: readonly Point2[], click: Point2): 'corner' | 'finish' {
  if (corners.length >= 3 && distance(corners[0], click) <= SNAP_RADIUS) return 'finish'
  if (corners.length >= 3 && distance(corners[corners.length - 1], click) <= REPEAT_RADIUS) return 'finish'
  return 'corner'
}

/** True when the cursor would close the polygon, to show the snap. */
export function snapsToStart(corners: readonly Point2[], cursor: Point2 | undefined) {
  return !!cursor && corners.length >= 3 && distance(corners[0], cursor) <= SNAP_RADIUS
}

/**
 * Applies one polygon to the selection mask (1 = selected). `inside` tells
 * whether a point lies in the polygon. Returns the number of selected points.
 */
export function combineSelection(mask: Uint8Array, op: SelectionOp, inside: (point: number) => boolean) {
  let count = 0
  for (let point = 0; point < mask.length; point++) {
    const hit = inside(point)
    const selected = op === 'replace' ? hit : op === 'add' ? mask[point] === 1 || hit : mask[point] === 1 && !hit
    mask[point] = selected ? 1 : 0
    if (selected) count++
  }
  return count
}
