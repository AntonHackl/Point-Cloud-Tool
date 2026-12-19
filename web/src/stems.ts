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
 * With no stem, `below` is the group (instance, or none) of most stem-band points under the
 * instance's lowest metre, as a stem the instance may be the top of; or `grounded` is set
 * when its points reach down to the ground (`GROUNDED`), and nothing is named.
 */
export type GroupStems = { group: number; stems: number; points: number[]; below?: number; grounded?: boolean }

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
  findBelow(positions, heights, groups, result.filter(entry => !entry.stems))
  return result
}

/** Sets `below` for instances with no stem: whose stem-band points stand under their lowest metre. */
function findBelow(positions: ArrayLike<number>, heights: Float32Array, groups: ArrayLike<number>, stemless: GroupStems[]) {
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
  // The middle of each instance's lowest metre, across.
  const sums = new Map<number, [number, number, number]>()
  for (let point = 0; point < groups.length; point++) {
    const group = groups[point]
    const floor = lowest.get(group)
    if (floor === undefined || heights[point] > floor + 1) continue
    const sum = sums.get(group) ?? [0, 0, 0]
    sum[0] += positions[point * 3]
    sum[1] += positions[point * 3 + 1]
    sum[2]++
    sums.set(group, sum)
  }
  const centres = [...sums].map(([group, [x, y, n]]) => ({ group, x: x / n, y: y / n, counts: new Map<number, number>() }))
  const bandTop = STEM_FROM + STEM_SLICE * STEM_SLICES
  for (let point = 0; point < groups.length; point++) {
    const height = heights[point]
    if (!(height >= STEM_FROM && height < bandTop)) continue
    const x = positions[point * 3], y = positions[point * 3 + 1]
    for (const centre of centres) {
      if (groups[point] === centre.group || Math.hypot(x - centre.x, y - centre.y) > BELOW_RADIUS) continue
      centre.counts.set(groups[point], (centre.counts.get(groups[point]) ?? 0) + 1)
    }
  }
  for (const centre of centres) {
    let best: number | undefined
    let most = BELOW_MIN_POINTS - 1
    for (const [group, count] of centre.counts) if (count > most) { best = group; most = count }
    if (best !== undefined) byGroup.get(centre.group)!.below = best
  }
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
