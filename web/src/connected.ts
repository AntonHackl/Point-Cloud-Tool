/** The gap, in metres, at which an instance falls apart into parts for the review list and Select stray parts. */
export const STRAY_GAP = 0.5

/**
 * The part of a label that hangs together, for the Wand's connected mode: from the clicked
 * point, every point of the same group that can be reached in steps across gaps of about
 * `gap` metres. The points are binned into cubes of that size, and cubes that touch, even
 * at a corner, connect. So points closer than `gap` always stay together, and the part may
 * bridge a gap up to the cubes' diagonal across two cubes (about 3.5 × `gap`) at worst.
 * That is coarse, but it takes a fraction of a second for a million points, and a car
 * parked next to another, or a chunk of a tree that hangs in its neighbour, comes apart at
 * the gap a user picks by trying.
 *
 * Only points `allowed` accepts are taken and passed through, so the part stays within
 * the area and leaves hidden points out. Returns the points in ascending order.
 */
export function connectedPart(
  positions: ArrayLike<number>,
  groups: ArrayLike<number>,
  seed: number,
  gap: number,
  allowed: (point: number) => boolean = () => true,
): Uint32Array {
  const group = groups[seed]
  if (group === undefined || !allowed(seed) || !(gap > 0)) return new Uint32Array(0)
  let candidates = new Uint32Array(1024)
  let count = 0
  for (let point = 0; point < groups.length; point++) {
    if (groups[point] !== group || !allowed(point)) continue
    if (count === candidates.length) {
      const grown = new Uint32Array(candidates.length * 2)
      grown.set(candidates)
      candidates = grown
    }
    candidates[count++] = point
  }
  const { cubeOf, labels, flood } = binPoints(positions, count, gap, candidates)
  const seedIndex = binarySearch(candidates, count, seed)
  flood(cubeOf[seedIndex], 0)
  let taken = 0
  for (let index = 0; index < count; index++) if (labels[cubeOf[index]] === 0) taken++
  const part = new Uint32Array(taken)
  taken = 0
  for (let index = 0; index < count; index++) if (labels[cubeOf[index]] === 0) part[taken++] = candidates[index]
  return part
}

/**
 * Labels every part of a single instance, given packed xyz for its selectable points.
 * The parts use the Wand's cube connectivity and are numbered in first-point order.
 */
export function connectedParts(positions: ArrayLike<number>, gap: number) {
  const count = positions.length / 3
  const sizes: number[] = []
  if (!count || !(gap > 0)) return { labels: new Int32Array(0), sizes }

  const { cubeOf, labels, flood } = binPoints(positions, count, gap)
  for (let cube = 0; cube < labels.length; cube++) {
    if (labels[cube] !== -1) continue
    flood(cube, sizes.length)
    sizes.push(0)
  }
  const pointLabels = cubeOf.map(cube => {
    const label = labels[cube]
    sizes[label]++
    return label
  })
  return { labels: pointLabels, sizes }
}

/**
 * The parts of an instance other than its largest (`connectedParts` labels and sizes; ties keep
 * the part with the earliest point), for the instance's point `indices`. `points` holds all of
 * them in plot order; `parts` holds them again part by part, largest first, part `k` running
 * from `starts[k]` to `starts[k + 1]`, each in plot order.
 */
export function strayParts(labels: ArrayLike<number>, sizes: readonly number[], indices: ArrayLike<number>) {
  let largest = 0
  for (let part = 1; part < sizes.length; part++) {
    if (sizes[part] > sizes[largest]) largest = part
  }
  const order = sizes.map((_, part) => part).filter(part => part !== largest).sort((a, b) => sizes[b] - sizes[a] || a - b)
  const rank = new Int32Array(sizes.length).fill(-1)
  order.forEach((part, k) => { rank[part] = k })
  const starts = new Uint32Array(order.length + 1)
  for (let k = 0; k < order.length; k++) starts[k + 1] = starts[k] + sizes[order[k]]
  const next = starts.slice(0, order.length)
  const points = new Uint32Array(starts[order.length])
  const parts = new Uint32Array(points.length)
  for (let index = 0, taken = 0; index < labels.length; index++) {
    const k = rank[labels[index]]
    if (k < 0) continue
    points[taken++] = indices[index]
    parts[next[k]++] = indices[index]
  }
  return { count: order.length, points, parts, starts }
}

/** Bins the candidate points once, then labels cubes by flooding from a starting cube. */
function binPoints(positions: ArrayLike<number>, count: number, gap: number, candidates?: Uint32Array) {
  const low = [Infinity, Infinity, Infinity]
  const high = [-Infinity, -Infinity, -Infinity]
  for (let index = 0; index < count; index++) {
    const point = candidates ? candidates[index] : index
    for (let axis = 0; axis < 3; axis++) {
      const cube = Math.floor(positions[point * 3 + axis] / gap)
      if (cube < low[axis]) low[axis] = cube
      if (cube > high[axis]) high[axis] = cube
    }
  }
  const sizeX = high[0] - low[0] + 1
  const sizeY = high[1] - low[1] + 1
  const keyOf = (x: number, y: number, z: number) => x + sizeX * (y + sizeY * z)
  // Each occupied cube gets an index; the points remember theirs.
  const cubeOf = new Int32Array(count)
  const cubes = new Map<number, number>()
  const cubeX: number[] = []
  const cubeY: number[] = []
  const cubeZ: number[] = []
  for (let index = 0; index < count; index++) {
    const point = candidates ? candidates[index] : index
    const x = Math.floor(positions[point * 3] / gap) - low[0]
    const y = Math.floor(positions[point * 3 + 1] / gap) - low[1]
    const z = Math.floor(positions[point * 3 + 2] / gap) - low[2]
    const key = keyOf(x, y, z)
    let cube = cubes.get(key)
    if (cube === undefined) {
      cube = cubeX.length
      cubes.set(key, cube)
      cubeX.push(x)
      cubeY.push(y)
      cubeZ.push(z)
    }
    cubeOf[index] = cube
  }
  const labels = new Int32Array(cubeX.length).fill(-1)
  const queue = new Int32Array(cubeX.length)
  function flood(start: number, label: number) {
    let tail = 1
    labels[start] = label
    queue[0] = start
    for (let head = 0; head < tail; head++) {
      const cube = queue[head]
      const x = cubeX[cube]
      const y = cubeY[cube]
      const z = cubeZ[cube]
      for (let dz = -1; dz <= 1; dz++) {
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            const nx = x + dx
            const ny = y + dy
            if (nx < 0 || ny < 0 || nx >= sizeX || ny >= sizeY) continue
            const next = cubes.get(keyOf(nx, ny, z + dz))
            if (next === undefined || labels[next] !== -1) continue
            labels[next] = label
            queue[tail++] = next
          }
        }
      }
    }
  }
  return { cubeOf, labels, flood }
}

function binarySearch(values: Uint32Array, count: number, value: number) {
  let low = 0
  let high = count - 1
  while (low < high) {
    const middle = (low + high) >> 1
    if (values[middle] < value) low = middle + 1
    else high = middle
  }
  return low
}

/** How an instance falls apart: its number of connected parts, and its points outside the largest one. */
export type GroupParts = { group: number; parts: number; stray: number }

/**
 * The connected parts of every group at once (group 0, no label, is skipped), with the
 * cube connectivity of `connectedParts`. Each point is binned once, so a whole plot takes
 * about as long as one large instance per million points. Only groups that fall apart
 * are returned.
 */
export function partsPerGroup(positions: ArrayLike<number>, groups: ArrayLike<number>, gap: number): GroupParts[] {
  let highest = 0
  for (let point = 0; point < groups.length; point++) if (groups[point] > highest) highest = groups[point]
  const starts = new Uint32Array(highest + 2)
  for (let point = 0; point < groups.length; point++) starts[groups[point] + 1]++
  for (let group = 1; group < starts.length; group++) starts[group] += starts[group - 1]
  // The points ordered by group, so each group's coordinates can be packed in one pass.
  const order = new Uint32Array(groups.length)
  const next = starts.slice(0, highest + 1)
  for (let point = 0; point < groups.length; point++) order[next[groups[point]]++] = point
  let largest = 0
  for (let group = 1; group <= highest; group++) largest = Math.max(largest, starts[group + 1] - starts[group])
  const packed = new Float32Array(largest * 3)
  const result: GroupParts[] = []
  for (let group = 1; group <= highest; group++) {
    const from = starts[group]
    const count = starts[group + 1] - from
    if (count < 2) continue
    for (let index = 0; index < count; index++) {
      const point = order[from + index]
      packed[index * 3] = positions[point * 3]
      packed[index * 3 + 1] = positions[point * 3 + 1]
      packed[index * 3 + 2] = positions[point * 3 + 2]
    }
    const { sizes } = connectedParts(packed.subarray(0, count * 3), gap)
    if (sizes.length < 2) continue
    result.push({ group, parts: sizes.length, stray: count - Math.max(...sizes) })
  }
  return result
}
