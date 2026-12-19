/** Which points to show around the instance in focus. */
export type FocusMode = 'normal' | 'neighbours' | 'isolated'
export type Box = { min: [number, number, number]; max: [number, number, number] }

/**
 * How a point is drawn. Hidden points are not drawn; context points, outside the
 * scope being worked on, are drawn faded. Neither can be clicked or selected.
 */
export const VISIBLE = 255
export const CONTEXT = 128
export const HIDDEN = 0

/** Instances with a point this close to the focused one are its neighbours, in the plot's units (metres). */
export const NEIGHBOUR_REACH = 1
/** Upper bound for the grid around the focused instance, in cells. Larger instances get coarser cells. */
const MAX_CELLS = 16_000_000

export function nextFocusMode(mode: FocusMode): FocusMode {
  return mode === 'normal' ? 'neighbours' : mode === 'neighbours' ? 'isolated' : 'normal'
}

/**
 * The bounding box of every group, as min x, y, z and max x, y, z per group.
 * Groups without points keep an empty box (min above max).
 */
export function groupBoxes(groups: Uint32Array, positions: Float32Array, groupCount: number) {
  const boxes = new Float32Array(groupCount * 6)
  for (let group = 0; group < groupCount; group++) {
    boxes.fill(Infinity, group * 6, group * 6 + 3)
    boxes.fill(-Infinity, group * 6 + 3, group * 6 + 6)
  }
  for (let point = 0; point < groups.length; point++) {
    const offset = groups[point] * 6
    if (offset >= boxes.length) continue
    for (let axis = 0; axis < 3; axis++) {
      const value = positions[point * 3 + axis]
      if (value < boxes[offset + axis]) boxes[offset + axis] = value
      if (value > boxes[offset + 3 + axis]) boxes[offset + 3 + axis] = value
    }
  }
  return boxes
}

export function boxOf(boxes: Float32Array, group: number): Box | undefined {
  const offset = group * 6
  if (offset + 6 > boxes.length || boxes[offset] > boxes[offset + 3]) return
  return {
    min: [boxes[offset], boxes[offset + 1], boxes[offset + 2]],
    max: [boxes[offset + 3], boxes[offset + 4], boxes[offset + 5]],
  }
}

/** A neighbouring instance and how close it comes, in the plot's units. */
export type Neighbour = { group: number; distance: number }

/**
 * Finds what touches the focused instance: other instances with a point within
 * `reach` (in the plot's units, normally metres) of one of its points, as in
 * Segfix. The focused instance's points are sorted into cells `reach` wide, so
 * each test only measures the distance to points in the 27 cells around it.
 * `neighbours` lists the touching instances, nearest first.
 */
export function neighbourhood(groups: Uint32Array, positions: Float32Array, focus: number, box: Box, groupCount: number, reach = NEIGHBOUR_REACH) {
  let cell = reach
  let size = [0, 0, 0]
  for (;;) {
    size = [0, 1, 2].map(axis => Math.floor((box.max[axis] - box.min[axis]) / cell) + 1)
    if (size[0] * size[1] * size[2] <= MAX_CELLS) break
    cell *= 2
  }
  const cellOf = (point: number, axis: number) => Math.floor((positions[point * 3 + axis] - box.min[axis]) / cell)
  const cellIndex = (i: number, j: number, k: number) => (i * size[1] + j) * size[2] + k
  // Sort the focused instance's points by cell: cell c holds members[starts[c]] to members[starts[c + 1] - 1].
  const starts = new Uint32Array(size[0] * size[1] * size[2] + 1)
  let total = 0
  for (let point = 0; point < groups.length; point++) {
    if (groups[point] !== focus) continue
    starts[cellIndex(cellOf(point, 0), cellOf(point, 1), cellOf(point, 2)) + 1]++
    total++
  }
  for (let c = 1; c < starts.length; c++) starts[c] += starts[c - 1]
  const members = new Uint32Array(total)
  const filled = starts.slice(0, -1)
  for (let point = 0; point < groups.length; point++) {
    if (groups[point] !== focus) continue
    members[filled[cellIndex(cellOf(point, 0), cellOf(point, 1), cellOf(point, 2))]++] = point
  }
  const reachSquared = reach * reach
  /** The squared distance to the nearest point of the instance within reach, or Infinity. Stops at the first one when `any`. */
  const nearest = (point: number, any: boolean) => {
    const x = positions[point * 3], y = positions[point * 3 + 1], z = positions[point * 3 + 2]
    if (x < box.min[0] - reach || x > box.max[0] + reach || y < box.min[1] - reach || y > box.max[1] + reach
      || z < box.min[2] - reach || z > box.max[2] + reach) return Infinity
    let best = Infinity
    const i = cellOf(point, 0), j = cellOf(point, 1), k = cellOf(point, 2)
    for (let a = Math.max(0, i - 1); a <= Math.min(size[0] - 1, i + 1); a++) {
      for (let b = Math.max(0, j - 1); b <= Math.min(size[1] - 1, j + 1); b++) {
        for (let c = Math.max(0, k - 1); c <= Math.min(size[2] - 1, k + 1); c++) {
          const index = cellIndex(a, b, c)
          for (let m = starts[index]; m < starts[index + 1]; m++) {
            const other = members[m]
            const dx = positions[other * 3] - x, dy = positions[other * 3 + 1] - y, dz = positions[other * 3 + 2] - z
            const squared = dx * dx + dy * dy + dz * dz
            if (squared <= reachSquared && squared < best) {
              if (any) return squared
              best = squared
            }
          }
        }
      }
    }
    return best
  }
  const touches = (point: number) => nearest(point, true) !== Infinity
  // Closest distance per instance. Once an instance is within 5 cm, more precision doesn't change the order.
  const closest = new Float64Array(Math.max(groupCount, focus + 1)).fill(Infinity)
  for (let point = 0; point < groups.length; point++) {
    const group = groups[point]
    if (!group || group === focus || closest[group] <= 0.0025) continue
    const squared = nearest(point, false)
    if (squared < closest[group]) closest[group] = squared
  }
  const shown = new Uint8Array(closest.length)
  shown[focus] = 1
  const neighbours: Neighbour[] = []
  for (let group = 1; group < closest.length; group++) {
    if (closest[group] === Infinity) continue
    shown[group] = 1
    neighbours.push({ group, distance: Math.sqrt(closest[group]) })
  }
  // In the order the list shows them: by the distance it shows, touching first, then by instance. Edits change
  // the exact distances a little, and the number keys shouldn't move to other instances because of that.
  neighbours.sort((a, b) => shownDistance(a.distance) - shownDistance(b.distance) || a.group - b.group)
  return { shown, touches, neighbours }
}

/** A neighbour's distance as the list shows it, in tenths of a metre: 0 for touching (under 5 cm). */
export function shownDistance(distance: number) {
  return distance < 0.05 ? 0 : Math.max(1, Math.round(distance * 10))
}

/**
 * Whether a point shows while focusing. Neighbours shows the focused instance
 * and the instances touching it, whole, plus unassigned points touching it.
 * Isolated shows only the focused instance.
 */
export function focusVisible(mode: FocusMode, group: number, focus: number, shown: Uint8Array | undefined, touches: () => boolean) {
  if (mode === 'normal' || group === focus) return true
  if (mode !== 'neighbours') return false
  return group === 0 ? touches() : shown?.[group] === 1
}

export function insideBox(box: Box, x: number, y: number, z: number) {
  return x >= box.min[0] && x <= box.max[0] && y >= box.min[1] && y <= box.max[1] && z >= box.min[2] && z <= box.max[2]
}
