/**
 * Stems near the ground, per instance: a check for two errors that stray parts don't show.
 * An instance that holds two trees has two stems; the top of a tree cut off from its stem,
 * or a tree whose stem section has no instance, has none. A stem is a column of points that
 * rises through the band from 0.5 to 3 m above the ground: cells of `STEM_CELL` metres that
 * hold points in every 0.5 m slice of the band (counting the slices of the cells around, as
 * a stem leans), in at least three slices of their own. Low branches reach into one or two
 * slices, so they don't make a second stem. An instance has no stem when not even a column
 * through three slices is left.
 *
 * On the true instances of 11 FOR-instance plots (303 trees, 5 regions), this flagged one
 * tree as two stems and none as having no stem. On a model's instances of the same plots,
 * 61 of 68 instances it gave two stems held the low points of two or more trees, and all
 * 219 it gave none had their tree's low points in another instance or in none.
 */

/** The ground: the lowest point of each cell of this size, in metres. */
export const GROUND_CELL = 1
/** Cells on each side of the window that lifts the ground over stems and shrubs. */
const GROUND_REACH = 2
/** Stems are columns of cells of this size, in metres. */
export const STEM_CELL = 0.3
/** The band where stems are looked for, in metres above the ground, in slices of `STEM_SLICE`. */
export const STEM_FROM = 0.5
export const STEM_SLICE = 0.5
export const STEM_SLICES = 5
/** Instances with fewer points, or lower than this above the ground, are not checked. */
export const STEM_MIN_POINTS = 200
export const STEM_MIN_HEIGHT = 5
/** The height of the point chosen on each stem, as a stem click would be. */
const STEM_POINT_HEIGHT = 1.3
/**
 * For an instance with no stem: the stem points (in the band) within this many metres, across,
 * of its lowest metre of points, and how many of them it takes to name their instance.
 */
export const BELOW_RADIUS = 1
const BELOW_MIN_POINTS = 20
/** A stem's place across: the middle of its points this high above the ground and 1 m up, if at least this many. */
const SPOT_FROM = 1
const SPOT_MIN_POINTS = 20
/** Points of another instance this close to a top's lowest metre touch it. */
const TOUCH_REACH = 0.5
/**
 * An instance with no stem whose points reach this close to the ground is not the top of a
 * tree: it stands on the ground, and a section of its stem is missing. The stems near its
 * lowest metre are its neighbours', so none is named. On a model's instances of 11 FOR-instance
 * plots, every stemless instance whose stem another instance held started 3 m up or higher.
 */
export const GROUNDED = 1

/**
 * The height of every point above the ground under it. The ground is the lowest point in
 * each `GROUND_CELL` column, cells without points taking the nearest cell's, then opened
 * (the lowest over 5 × 5 cells, then the highest of those) so that stems, shrubs and cars
 * don't raise it. Up is +z.
 */
export function heightsAboveGround(positions: ArrayLike<number>): Float32Array {
  const count = Math.floor(positions.length / 3)
  const heights = new Float32Array(count)
  if (!count) return heights
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
  for (let point = 0; point < count; point++) {
    const x = positions[point * 3], y = positions[point * 3 + 1]
    if (x < minX) minX = x
    if (x > maxX) maxX = x
    if (y < minY) minY = y
    if (y > maxY) maxY = y
  }
  // Coarser cells for very wide scans, so the grid stays small.
  let cell = GROUND_CELL
  while (((maxX - minX) / cell + 1) * ((maxY - minY) / cell + 1) > 1 << 24) cell *= 2
  const width = Math.floor((maxX - minX) / cell) + 1
  const depth = Math.floor((maxY - minY) / cell) + 1
  const cellOf = (point: number) => Math.floor((positions[point * 3] - minX) / cell)
    + width * Math.floor((positions[point * 3 + 1] - minY) / cell)
  let ground = new Float32Array(width * depth).fill(Infinity)
  for (let point = 0; point < count; point++) {
    const index = cellOf(point)
    const z = positions[point * 3 + 2]
    if (z < ground[index]) ground[index] = z
  }
  fillEmpty(ground, width, depth)
  ground = filter(filter(ground, width, depth, Math.min), width, depth, Math.max)
  for (let point = 0; point < count; point++) heights[point] = positions[point * 3 + 2] - ground[cellOf(point)]
  return heights
}

/** Gives each empty (infinite) cell the value of a nearest cell with points. */
function fillEmpty(grid: Float32Array, width: number, depth: number) {
  const queue = new Int32Array(grid.length)
  let head = 0, tail = 0
  for (let index = 0; index < grid.length; index++) if (grid[index] !== Infinity) queue[tail++] = index
  while (head < tail) {
    const index = queue[head++]
    const x = index % width, y = (index - x) / width
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      const nx = x + dx, ny = y + dy
      if (nx < 0 || ny < 0 || nx >= width || ny >= depth) continue
      const next = nx + ny * width
      if (grid[next] !== Infinity) continue
      grid[next] = grid[index]
      queue[tail++] = next
    }
  }
}

/** The lowest (or highest) value over the square of `GROUND_REACH` cells around each cell. */
function filter(grid: Float32Array, width: number, depth: number, pick: (a: number, b: number) => number) {
  const rows = new Float32Array(grid.length)
  for (let y = 0; y < depth; y++) for (let x = 0; x < width; x++) {
    let value = grid[x + y * width]
    for (let dx = -GROUND_REACH; dx <= GROUND_REACH; dx++) {
      const nx = x + dx
      if (nx >= 0 && nx < width) value = pick(value, grid[nx + y * width])
    }
    rows[x + y * width] = value
  }
  const result = new Float32Array(grid.length)
  for (let y = 0; y < depth; y++) for (let x = 0; x < width; x++) {
    let value = rows[x + y * width]
    for (let dy = -GROUND_REACH; dy <= GROUND_REACH; dy++) {
      const ny = y + dy
      if (ny >= 0 && ny < depth) value = pick(value, rows[x + ny * width])
    }
    result[x + y * width] = value
  }
  return result
}

/**
 * An instance whose stems look wrong: `stems` is 0 or 2 and more. `points` holds one point
 * per stem (indices into the plot), about 1.3 m above the ground, as a click on each stem.
 * With no stem, `below` is the instance whose tree it likely tops, or the group of a stem with no
 * instance under it, and `maybe` the instances it may top when the signs differ (`findBelow`);
 * or `grounded` is set when its points reach down to the ground (`GROUNDED`), and nothing is named.
 */
export type GroupStems = { group: number; stems: number; points: number[]; below?: number; maybe?: number[]; grounded?: boolean }

/**
 * The instances with no stem or more than one (see the top of this file). `heights` from
 * `heightsAboveGround`; `unassigned` flags the groups that hold no instance, and groups past
 * its end hold none either.
 */
export function stemsPerGroup(
  positions: ArrayLike<number>, heights: Float32Array, groups: ArrayLike<number>, unassigned: Uint8Array,
): GroupStems[] {
  const total = new Map<number, number>()
  const top = new Map<number, number>()
  const band = new Map<number, number[]>()
  const bandTop = STEM_FROM + STEM_SLICE * STEM_SLICES
  for (let point = 0; point < groups.length; point++) {
    const group = groups[point]
    if (unassigned[group] ?? 1) continue
    const height = heights[point]
    total.set(group, (total.get(group) ?? 0) + 1)
    if (!(height <= (top.get(group) ?? -Infinity))) top.set(group, height)
    if (height >= STEM_FROM && height < bandTop) {
      let list = band.get(group)
      if (!list) band.set(group, list = [])
      list.push(point)
    }
  }
  const result: GroupStems[] = []
  for (const [group, count] of total) {
    if (count < STEM_MIN_POINTS || (top.get(group) ?? 0) < STEM_MIN_HEIGHT) continue
    const found = stemsOf(positions, heights, band.get(group) ?? [])
    if (found.stems !== 1) result.push({ group, ...found })
  }
  findBelow(positions, heights, groups, unassigned, result.filter(entry => !entry.stems), top, total)
  return result
}

/**
 * Names, for each instance with no stem that doesn't reach the ground, the instance whose tree it
 * likely tops (`below`), when two signs agree: the stem nearest its middle across, the distance
 * divided by that stem's tree height (a tall tree's crown reaches farther), and the instance that
 * touches its lowest metre most (points within `TOUCH_REACH`). When they differ, `maybe` names
 * both, nearest stem first. When there aren't two to compare and the points with no instance under
 * its lowest metre rise as a stem column, `below` is their group: the stem has no instance.
 *
 * On a model's instances of 11 FOR-instance plots, 195 stemless tops had their tree's stem in
 * another instance or in none. This named one for 116, right for 98 (84 %); for 67 more it named
 * two, the first right for 35 and the second for 18. The stem right under the lowest metre, named
 * before, was right for 70 of 142 (49 %): for 58 it said wrongly that the stem had no instance,
 * as low vegetation without one stood there.
 */
function findBelow(
  positions: ArrayLike<number>, heights: Float32Array, groups: ArrayLike<number>, unassigned: Uint8Array,
  stemless: GroupStems[], tops: ReadonlyMap<number, number>, totals: ReadonlyMap<number, number>,
) {
  if (!stemless.length) return
  const byGroup = new Map(stemless.map(entry => [entry.group, entry]))
  const lowest = new Map<number, number>()
  for (let point = 0; point < groups.length; point++) {
    const group = groups[point]
    if (byGroup.has(group) && !(heights[point] >= (lowest.get(group) ?? Infinity))) lowest.set(group, heights[point])
  }
  for (const [group, floor] of lowest) {
    if (floor >= GROUNDED) continue
    byGroup.get(group)!.grounded = true
    lowest.delete(group)
  }
  if (!lowest.size) return
  // Each top's middle across, its lowest metre of points binned into cubes, and every instance's
  // stem: the middle across of its points 1 to 2 m above the ground.
  const middles = new Map<number, [number, number, number]>()
  const low = new Map<number, number[]>()
  const spots = new Map<number, { xs: number[]; ys: number[] }>()
  for (let point = 0; point < groups.length; point++) {
    const group = groups[point]
    const height = heights[point]
    const floor = lowest.get(group)
    if (floor !== undefined) {
      const middle = middles.get(group) ?? [0, 0, 0]
      middle[0] += positions[point * 3]
      middle[1] += positions[point * 3 + 1]
      middle[2]++
      middles.set(group, middle)
      if (height <= floor + 1) {
        const key = cubeKey(positions, point, TOUCH_REACH)
        let list = low.get(key)
        if (!list) low.set(key, list = [])
        list.push(point)
      }
    }
    if (height >= SPOT_FROM && height < SPOT_FROM + 1 && !(unassigned[group] ?? 1)) {
      let spot = spots.get(group)
      if (!spot) spots.set(group, spot = { xs: [], ys: [] })
      spot.xs.push(positions[point * 3])
      spot.ys.push(positions[point * 3 + 1])
    }
  }
  const stems: { group: number; x: number; y: number; height: number }[] = []
  for (const [group, { xs, ys }] of spots) {
    if (xs.length < SPOT_MIN_POINTS || (totals.get(group) ?? 0) < STEM_MIN_POINTS || lowest.has(group)) continue
    stems.push({ group, x: median(xs), y: median(ys), height: Math.max(tops.get(group) ?? 0, 1) })
  }
  const nearest = new Map<number, number>()
  for (const [group, [x, y, count]] of middles) {
    let best: number | undefined
    let bestScore = Infinity
    for (const stem of stems) {
      const score = Math.hypot(stem.x - x / count, stem.y - y / count) / stem.height
      if (score < bestScore) { best = stem.group; bestScore = score }
    }
    if (best !== undefined) nearest.set(group, best)
  }
  // The points of other instances within reach of each top's lowest metre, each counted once per top.
  const near = new Set<number>()
  for (const key of low.keys()) for (const offset of CUBE_OFFSETS) near.add(key + offset)
  const touches = new Map<number, Map<number, number>>()
  const counted = new Set<number>()
  for (let point = 0; point < groups.length; point++) {
    const group = groups[point]
    if (unassigned[group] ?? 1) continue
    const key = cubeKey(positions, point, TOUCH_REACH)
    if (!near.has(key)) continue
    counted.clear()
    const x = positions[point * 3], y = positions[point * 3 + 1], z = positions[point * 3 + 2]
    for (const offset of CUBE_OFFSETS) {
      for (const other of low.get(key + offset) ?? []) {
        const top = groups[other]
        if (top === group || counted.has(top)) continue
        const dx = positions[other * 3] - x, dy = positions[other * 3 + 1] - y, dz = positions[other * 3 + 2] - z
        if (dx * dx + dy * dy + dz * dz > TOUCH_REACH * TOUCH_REACH) continue
        counted.add(top)
        let counts = touches.get(top)
        if (!counts) touches.set(top, counts = new Map())
        counts.set(group, (counts.get(group) ?? 0) + 1)
      }
    }
  }
  const undecided: number[] = []
  for (const group of lowest.keys()) {
    const entry = byGroup.get(group)!
    let touching: number | undefined
    let most = 0
    for (const [other, count] of touches.get(group) ?? []) if (count > most) { touching = other; most = count }
    const stem = nearest.get(group)
    if (stem !== undefined && stem === touching) entry.below = stem
    else {
      if (stem !== undefined && touching !== undefined) entry.maybe = [stem, touching]
      else undecided.push(group)
    }
  }
  findStemWithoutInstance(positions, heights, groups, unassigned, byGroup, lowest, undecided)
}

/**
 * For tops with no instance to name: when the points with no instance in the stem band under the
 * middle of their lowest metre rise as a stem column, `below` is the group of those points.
 */
function findStemWithoutInstance(
  positions: ArrayLike<number>, heights: Float32Array, groups: ArrayLike<number>, unassigned: Uint8Array,
  byGroup: Map<number, GroupStems>, lowest: Map<number, number>, tops: number[],
) {
  if (!tops.length) return
  const sums = new Map<number, [number, number, number]>()
  const wanted = new Set(tops)
  for (let point = 0; point < groups.length; point++) {
    const group = groups[point]
    const floor = lowest.get(group)
    if (floor === undefined || !wanted.has(group) || heights[point] > floor + 1) continue
    const sum = sums.get(group) ?? [0, 0, 0]
    sum[0] += positions[point * 3]
    sum[1] += positions[point * 3 + 1]
    sum[2]++
    sums.set(group, sum)
  }
  const centres = [...sums].map(([group, [x, y, n]]) => ({ group, x: x / n, y: y / n, points: [] as number[], owner: new Map<number, number>() }))
  const bandTop = STEM_FROM + STEM_SLICE * STEM_SLICES
  for (let point = 0; point < groups.length; point++) {
    const height = heights[point]
    const group = groups[point]
    if (!(height >= STEM_FROM && height < bandTop) || !(unassigned[group] ?? 1)) continue
    const x = positions[point * 3], y = positions[point * 3 + 1]
    for (const centre of centres) {
      if (Math.hypot(x - centre.x, y - centre.y) > BELOW_RADIUS) continue
      centre.points.push(point)
      centre.owner.set(group, (centre.owner.get(group) ?? 0) + 1)
    }
  }
  for (const centre of centres) {
    if (centre.points.length < BELOW_MIN_POINTS || !stemsOf(positions, heights, centre.points).stems) continue
    let owner = 0
    let most = 0
    for (const [group, count] of centre.owner) if (count > most) { owner = group; most = count }
    const entry = byGroup.get(centre.group)!
    entry.below = owner
    delete entry.maybe
  }
}

/** A key for the cube of a point, numeric and with room for the cubes around it (`CUBE_OFFSETS`). */
function cubeKey(positions: ArrayLike<number>, point: number, size: number) {
  const x = Math.floor(positions[point * 3] / size) + 32768
  const y = Math.floor(positions[point * 3 + 1] / size) + 32768
  const z = Math.floor(positions[point * 3 + 2] / size) + 32768
  return x + y * 65536 + z * 4294967296
}
const CUBE_OFFSETS = [-1, 0, 1].flatMap(dz => [-1, 0, 1].flatMap(dy => [-1, 0, 1].map(dx => dx + dy * 65536 + dz * 4294967296)))

function median(values: number[]) {
  const sorted = values.slice().sort((a, b) => a - b)
  return sorted[sorted.length >> 1]
}

/** The stems among an instance's points in the band, by their indices into the plot. */
export function stemsOf(positions: ArrayLike<number>, heights: Float32Array, points: readonly number[]) {
  if (!points.length) return { stems: 0, points: [] }
  let minX = Infinity, minY = Infinity, maxX = -Infinity
  for (const point of points) {
    minX = Math.min(minX, positions[point * 3])
    maxX = Math.max(maxX, positions[point * 3])
    minY = Math.min(minY, positions[point * 3 + 1])
  }
  // One empty cell of margin on each side, so neighbours never wrap into another row.
  const width = Math.floor((maxX - minX) / STEM_CELL) + 3
  const keyOf = (point: number) => Math.floor((positions[point * 3] - minX) / STEM_CELL) + 1
    + width * (Math.floor((positions[point * 3 + 1] - minY) / STEM_CELL) + 1)
  // The slices (bits) each cell holds points in.
  const own = new Map<number, number>()
  for (const point of points) {
    const slice = Math.min(STEM_SLICES - 1, Math.floor((heights[point] - STEM_FROM) / STEM_SLICE))
    const key = keyOf(point)
    own.set(key, (own.get(key) ?? 0) | (1 << slice))
  }
  const all = (1 << STEM_SLICES) - 1
  const strict = new Set<number>()
  let loose = false
  for (const [key, slices] of own) {
    let around = 0
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) around |= own.get(key + dx + dy * width) ?? 0
    const held = bits(slices)
    if (around === all && held >= 3) strict.add(key)
    if (bits(around) >= 3 && held >= 2) loose = true
  }
  // Columns that touch, even at a corner, are one stem.
  const stemOf = new Map<number, number>()
  let stems = 0
  for (const start of strict) {
    if (stemOf.has(start)) continue
    const stack = [start]
    stemOf.set(start, stems)
    while (stack.length) {
      const key = stack.pop()!
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const next = key + dx + dy * width
        if (strict.has(next) && !stemOf.has(next)) {
          stemOf.set(next, stems)
          stack.push(next)
        }
      }
    }
    stems++
  }
  if (!stems) return { stems: loose ? 1 : 0, points: [] }
  const chosen = new Array<number>(stems).fill(-1)
  const off = new Array<number>(stems).fill(Infinity)
  for (const point of points) {
    const stem = stemOf.get(keyOf(point))
    if (stem === undefined) continue
    const distance = Math.abs(heights[point] - STEM_POINT_HEIGHT)
    if (distance < off[stem]) {
      off[stem] = distance
      chosen[stem] = point
    }
  }
  return { stems, points: chosen }
}

function bits(value: number) {
  let count = 0
  for (; value; value &= value - 1) count++
  return count
}
