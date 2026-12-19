/**
 * Crown pieces in another tree's space: a check for the error that stray parts and the stem
 * check don't show, part of a tree's crown given to the tree next to it. Such a piece stays
 * connected to the instance it was given to, and its stem is fine, so nothing else marks it.
 *
 * Each instance's stem stands where its points 1 to 2 m above the ground are (their median),
 * and the instance is as tall as its 99th percentile height. A crown point (3 m up or more)
 * lies in another tree's space when its distance across to that tree's stem, divided by that
 * tree's height, is less than half its distance to its own stem divided by its own height:
 * taller trees reach further. Such points are grouped into parts that touch (0.5 m cubes), and
 * an instance is marked when its largest part fills `CROWN_MIN_CUBES` cubes or more, so the few
 * branches that cross into a neighbour's space don't count.
 *
 * On the true instances of 11 FOR-instance plots (about 270 trees with a stem) this marked 9 trees, 6 of
 * them in TUWIEN's broadleaf plot; on a model's instances of the same plots, all 30 it marked
 * held a piece of another tree. On the two review copies of NIBIO plot 1 it marked only the
 * planted crown piece, 70 and 52 % of it.
 */

/** Crown points are this many metres above the ground or more. */
export const CROWN_FROM = 3
/** A point lies in another tree's space when its scaled distance to that tree is less than this share of its own. */
export const CROWN_RATIO = 0.5
/** Parts are measured in cubes of this size, in metres. */
export const CROWN_CUBE = 0.5
/** The cubes a part must fill to be marked. */
export const CROWN_MIN_CUBES = 300
/** Instances with fewer points, or fewer than `STEM_POINTS` points 1 to 2 m above the ground, have no stem here. */
const MIN_POINTS = 200
const STEM_POINTS = 20
/** Heights are counted in steps of this many metres, up to `HEIGHT_STEPS` of them, for the 99th percentile. */
const HEIGHT_STEP = 0.1
const HEIGHT_STEPS = 1200

/**
 * A crown piece of `group` that stands in the space of instance `to`: its points (indices into
 * the plot), the cubes it fills, and where the two stems stand across (x, y).
 */
export type GroupCrown = { group: number; to: number; points: number[]; cubes: number; stem: [number, number]; toStem: [number, number] }

type Stem = { group: number; x: number; y: number; height: number; reach: number; near: number[] }

/**
 * The instances with a crown piece in another tree's space (see the top of this file).
 * `heights` from `heightsAboveGround`; `unassigned` flags the groups that hold no instance,
 * and groups past its end hold none either.
 */
export function crownPieces(
  positions: ArrayLike<number>, heights: ArrayLike<number>, groups: ArrayLike<number>, unassigned: Uint8Array,
): GroupCrown[] {
  const stems = findStems(positions, heights, groups, unassigned)
  if (stems.size < 2) return []
  const all = [...stems.values()]
  // The stem of each group, by index into `all`, or -1.
  let highest = 0
  for (const group of stems.keys()) highest = Math.max(highest, group)
  const stemOf = new Int32Array(highest + 1).fill(-1)
  all.forEach((stem, index) => { stemOf[stem.group] = index })
  const crownCount = new Uint32Array(all.length)
  // How far across each instance's crown reaches from its stem, to know which stems can claim its points.
  for (let point = 0; point < groups.length; point++) {
    const index = heights[point] >= CROWN_FROM ? stemOf[groups[point]] ?? -1 : -1
    if (index < 0) continue
    const stem = all[index]
    crownCount[index]++
    stem.reach = Math.max(stem.reach, Math.hypot(positions[point * 3] - stem.x, positions[point * 3 + 1] - stem.y))
  }
  for (const [index, stem] of all.entries()) {
    all.forEach((other, near) => {
      if (near === index) return
      const reach = stem.reach + CROWN_RATIO * stem.reach / stem.height * other.height
      if (Math.hypot(other.x - stem.x, other.y - stem.y) <= reach) stem.near.push(near)
    })
  }
  const foreign = new Map<number, { points: number[]; to: number[] }>()
  for (let point = 0; point < groups.length; point++) {
    if (heights[point] < CROWN_FROM) continue
    const group = groups[point]
    const index = stemOf[group] ?? -1
    if (index < 0 || crownCount[index] < MIN_POINTS) continue
    const stem = all[index]
    if (!stem.near.length) continue
    const x = positions[point * 3], y = positions[point * 3 + 1]
    const own = Math.hypot(x - stem.x, y - stem.y) / stem.height
    let best = Infinity
    let nearest = -1
    for (const index of stem.near) {
      const other = all[index]
      const distance = Math.hypot(x - other.x, y - other.y) / other.height
      if (distance < best) {
        best = distance
        nearest = index
      }
    }
    if (best >= CROWN_RATIO * own) continue
    let entry = foreign.get(group)
    if (!entry) foreign.set(group, entry = { points: [], to: [] })
    entry.points.push(point)
    entry.to.push(nearest)
  }
  const found: GroupCrown[] = []
  for (const [group, entry] of foreign) {
    const part = largestPart(positions, entry.points)
    if (part.cubes < CROWN_MIN_CUBES) continue
    // The instance whose stem most of the part's points lie nearest.
    const votes = new Map<number, number>()
    const inPart = new Set(part.points)
    entry.points.forEach((point, index) => {
      if (inPart.has(point)) votes.set(entry.to[index], (votes.get(entry.to[index]) ?? 0) + 1)
    })
    let to = -1
    let most = 0
    for (const [index, count] of votes) if (count > most) [to, most] = [index, count]
    const own = all[stemOf[group]], other = all[to]
    found.push({ group, to: other.group, points: part.points, cubes: part.cubes, stem: [own.x, own.y], toStem: [other.x, other.y] })
  }
  return found
}

/** Each instance's stem: the median across of its points 1 to 2 m above the ground, and its height. */
function findStems(positions: ArrayLike<number>, heights: ArrayLike<number>, groups: ArrayLike<number>, unassigned: Uint8Array) {
  const total = new Map<number, number>()
  const bandX = new Map<number, number[]>()
  const bandY = new Map<number, number[]>()
  const counts = new Map<number, Uint32Array>()
  for (let point = 0; point < groups.length; point++) {
    const group = groups[point]
    if (unassigned[group] ?? 1) continue
    total.set(group, (total.get(group) ?? 0) + 1)
    const height = heights[point]
    let histogram = counts.get(group)
    if (!histogram) counts.set(group, histogram = new Uint32Array(HEIGHT_STEPS))
    histogram[Math.max(0, Math.min(HEIGHT_STEPS - 1, Math.floor(height / HEIGHT_STEP)))]++
    if (height >= 1 && height < 2) {
      let xs = bandX.get(group)
      if (!xs) {
        bandX.set(group, xs = [])
        bandY.set(group, [])
      }
      xs.push(positions[point * 3])
      bandY.get(group)!.push(positions[point * 3 + 1])
    }
  }
  const stems = new Map<number, Stem>()
  for (const [group, xs] of bandX) {
    if (xs.length < STEM_POINTS || total.get(group)! < MIN_POINTS) continue
    const histogram = counts.get(group)!
    const wanted = Math.ceil(total.get(group)! * 0.99)
    let seen = 0
    let step = 0
    while (step < HEIGHT_STEPS - 1 && (seen += histogram[step]) < wanted) step++
    const height = Math.max(HEIGHT_STEP, (step + 0.5) * HEIGHT_STEP)
    stems.set(group, { group, x: median(xs), y: median(bandY.get(group)!), height, reach: 0, near: [] })
  }
  return stems
}

function median(values: number[]) {
  const sorted = Float64Array.from(values).sort()
  const middle = sorted.length >> 1
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2
}

/** The part of `points` with the most points, its cubes touching across faces, edges or corners. */
export function largestPart(positions: ArrayLike<number>, points: readonly number[]) {
  // Cubes by a number: 16 bits for each axis, so ±16 km around the plot's centre.
  const keyOf = (cx: number, cy: number, cz: number) => (cx + 32768) + (cy + 32768) * 65536 + (cz + 32768) * 4294967296
  const cubeOf = new Map<number, number>()
  const cubes: number[][] = []
  const keys: [number, number, number][] = []
  for (const point of points) {
    const cx = Math.floor(positions[point * 3] / CROWN_CUBE)
    const cy = Math.floor(positions[point * 3 + 1] / CROWN_CUBE)
    const cz = Math.floor(positions[point * 3 + 2] / CROWN_CUBE)
    const key = keyOf(cx, cy, cz)
    let cube = cubeOf.get(key)
    if (cube === undefined) {
      cubeOf.set(key, cube = cubes.length)
      cubes.push([])
      keys.push([cx, cy, cz])
    }
    cubes[cube].push(point)
  }
  const part = new Int32Array(cubes.length).fill(-1)
  let best = { points: [] as number[], cubes: 0 }
  for (let start = 0; start < cubes.length; start++) {
    if (part[start] >= 0) continue
    part[start] = start
    const queue = [start]
    const members: number[] = []
    let size = 0
    while (queue.length) {
      const cube = queue.pop()!
      for (const point of cubes[cube]) members.push(point)
      size++
      const [cx, cy, cz] = keys[cube]
      for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (let dz = -1; dz <= 1; dz++) {
        const next = cubeOf.get(keyOf(cx + dx, cy + dy, cz + dz))
        if (next === undefined || part[next] >= 0) continue
        part[next] = start
        queue.push(next)
      }
    }
    if (members.length > best.points.length) best = { points: members, cubes: size }
  }
  best.points.sort((a, b) => a - b)
  return best
}
