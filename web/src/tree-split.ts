/**
 * Splits one instance into trees from a clicked point per tree, usually on each stem, by
 * comparative shortest paths (Tao et al. 2015): every point goes to the seed it reaches by
 * the shortest path through the point cloud. The points are binned into cubes of `voxel`
 * metres; cubes that touch, even at a corner, are joined by an edge as long as the distance
 * between their centres. A Dijkstra search from all seeds at once gives each cube, and its
 * points, to the seed nearest along the graph. Crowns that interleave thus split where the
 * paths from the two stems meet, which follows the branches rather than a straight cut.
 *
 * Each path starts at its seed's height above the lowest point of the instance, as if it
 * came up the stem from the ground, so a click high on one stem and low on the other splits
 * as two clicks at the same height do. Without it, the higher seed is metres ahead and takes
 * the crown it reaches first: on two merged spruce pairs, clicks 2–4 m apart in height put
 * only 30–72 % of the points in the right tree; with it, 81–99 %, most of them above 93 %.
 *
 * Parts of the instance that no path reaches (loose branches, a crown cut off by a gap
 * wider than a cube's diagonal) go, each whole, to the seed whose reached points come
 * nearest to it in a straight line.
 */

/**
 * The cube size, in metres: fine enough to keep crowns that touch apart, coarse enough to
 * bridge the gaps in a thin stem's scan. On two merged pairs of a UAV-scanned spruce plot,
 * 0.15–0.25 m put 97–99 % of the points in the right tree; at 0.12 m and below, a stem
 * fell apart and its tree got almost nothing.
 */
export const SPLIT_VOXEL = 0.2
/** The most seeds a split takes. */
export const MAX_SEEDS = 32
/** The part of a point that no seed took; only when there are no seeds. */
export const NO_PART = 255

export type TreeSplit = {
  /** For each point, the index of the seed it goes to (`NO_PART` without seeds). */
  parts: Uint8Array
  /** How many points each seed takes. */
  counts: number[]
  /** Points in parts that no path from a seed reaches, given to the nearest tree. */
  unreached: number
}

/**
 * `positions` holds packed xyz of the instance's points, `seeds` indices into them (at most
 * `MAX_SEEDS`). When two seeds fall into the same cube, the first takes it.
 */
export function splitTrees(positions: ArrayLike<number>, seeds: readonly number[], voxel = SPLIT_VOXEL): TreeSplit {
  const count = Math.floor(positions.length / 3)
  const counts = seeds.map(() => 0)
  const parts = new Uint8Array(count)
  if (!count || !seeds.length || !(voxel > 0)) return { parts: parts.fill(NO_PART), counts, unreached: 0 }
  if (seeds.length > MAX_SEEDS) throw Error('A split takes at most ' + MAX_SEEDS + ' seeds.')
  for (const seed of seeds) if (!(seed >= 0 && seed < count)) throw Error('A seed is not a point of the instance.')

  const grid = voxelize(positions, count, voxel)
  const { cubes, cubeOf, cubeX, cubeY, cubeZ } = grid
  const cubeCount = cubeX.length
  const owner = new Int8Array(cubeCount).fill(-1)
  const distance = new Float64Array(cubeCount).fill(Infinity)
  const heap = new Heap()
  let lowest = Infinity
  for (let point = 0; point < count; point++) lowest = Math.min(lowest, positions[point * 3 + 2])
  seeds.forEach((seed, index) => {
    const cube = cubeOf[seed]
    if (owner[cube] !== -1) return
    const start = positions[seed * 3 + 2] - lowest
    owner[cube] = index
    distance[cube] = start
    heap.push(start, cube)
  })
  // The 26 neighbours of a cube and the length of the edge to each, in metres.
  const offsets: [number, number, number, number][] = []
  for (let dz = -1; dz <= 1; dz++) {
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        if (dx || dy || dz) offsets.push([dx, dy, dz, voxel * Math.hypot(dx, dy, dz)])
      }
    }
  }
  while (heap.size) {
    const cube = heap.top
    const reached = heap.topKey
    heap.pop()
    if (reached > distance[cube]) continue
    const x = cubeX[cube]
    const y = cubeY[cube]
    const z = cubeZ[cube]
    for (const [dx, dy, dz, length] of offsets) {
      const next = cubes.get(grid.key(x + dx, y + dy, z + dz))
      if (next === undefined) continue
      const through = reached + length
      if (through >= distance[next]) continue
      distance[next] = through
      owner[next] = owner[cube]
      heap.push(through, next)
    }
  }
  const unreached = assignUnreached(grid, owner)
  let loose = 0
  for (let point = 0; point < count; point++) {
    const cube = cubeOf[point]
    const part = owner[cube]
    parts[point] = part
    counts[part]++
    if (unreached[cube]) loose++
  }
  return { parts, counts, unreached: loose }
}

type Grid = ReturnType<typeof voxelize>

function voxelize(positions: ArrayLike<number>, count: number, voxel: number) {
  const low = [Infinity, Infinity, Infinity]
  const high = [-Infinity, -Infinity, -Infinity]
  for (let point = 0; point < count; point++) {
    for (let axis = 0; axis < 3; axis++) {
      const value = Math.floor(positions[point * 3 + axis] / voxel)
      if (value < low[axis]) low[axis] = value
      if (value > high[axis]) high[axis] = value
    }
  }
  // One empty cube of margin on each side, so neighbours never wrap around into another row.
  const sizeX = high[0] - low[0] + 3
  const sizeY = high[1] - low[1] + 3
  const key = (x: number, y: number, z: number) => x + sizeX * (y + sizeY * z)
  const cubes = new Map<number, number>()
  const cubeOf = new Int32Array(count)
  const cubeX: number[] = []
  const cubeY: number[] = []
  const cubeZ: number[] = []
  for (let point = 0; point < count; point++) {
    const x = Math.floor(positions[point * 3] / voxel) - low[0] + 1
    const y = Math.floor(positions[point * 3 + 1] / voxel) - low[1] + 1
    const z = Math.floor(positions[point * 3 + 2] / voxel) - low[2] + 1
    const id = key(x, y, z)
    let cube = cubes.get(id)
    if (cube === undefined) {
      cube = cubeX.length
      cubes.set(id, cube)
      cubeX.push(x)
      cubeY.push(y)
      cubeZ.push(z)
    }
    cubeOf[point] = cube
  }
  return { cubes, cubeOf, cubeX, cubeY, cubeZ, key }
}

/**
 * Gives each connected part of cubes that no seed reached, whole, to the owner of the
 * reached cube nearest to any of its cubes. Returns 1 for the cubes it gave.
 */
function assignUnreached(grid: Grid, owner: Int8Array) {
  const { cubes, cubeX, cubeY, cubeZ, key } = grid
  const cubeCount = cubeX.length
  const unreached = new Uint8Array(cubeCount)
  let reachedCount = 0
  for (let cube = 0; cube < cubeCount; cube++) {
    if (owner[cube] === -1) unreached[cube] = 1
    else reachedCount++
  }
  if (reachedCount === cubeCount) return unreached
  const tree = new NearestCube(cubeX, cubeY, cubeZ, owner, reachedCount)
  const stack: number[] = []
  const members: number[] = []
  for (let start = 0; start < cubeCount; start++) {
    if (owner[start] !== -1) continue
    // Collect the part, marking its cubes with a placeholder owner.
    members.length = 0
    stack.push(start)
    owner[start] = -2
    while (stack.length) {
      const cube = stack.pop()!
      members.push(cube)
      for (let dz = -1; dz <= 1; dz++) {
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            const next = cubes.get(key(cubeX[cube] + dx, cubeY[cube] + dy, cubeZ[cube] + dz))
            if (next === undefined || owner[next] !== -1) continue
            owner[next] = -2
            stack.push(next)
          }
        }
      }
    }
    tree.reset()
    for (const cube of members) tree.search(cubeX[cube], cubeY[cube], cubeZ[cube])
    for (const cube of members) owner[cube] = tree.owner
  }
  return unreached
}

/**
 * A k-d tree over the reached cubes, for the one nearest to a part. Searches for several
 * cubes share the best distance found, so after the first they end quickly.
 */
class NearestCube {
  private readonly order: Int32Array
  private readonly coordinates: number[][]
  private best = Infinity
  owner = 0

  constructor(x: number[], y: number[], z: number[], private readonly owners: Int8Array, count: number) {
    this.coordinates = [x, y, z]
    this.order = new Int32Array(count)
    let taken = 0
    for (let cube = 0; cube < owners.length; cube++) if (owners[cube] >= 0) this.order[taken++] = cube
    this.build(0, count, 0)
  }

  reset() {
    this.best = Infinity
    this.owner = 0
  }

  search(x: number, y: number, z: number) {
    this.visit(0, this.order.length, 0, [x, y, z])
  }

  private build(from: number, to: number, depth: number) {
    if (to - from < 2) return
    const middle = (from + to) >> 1
    select(this.order, from, to - 1, middle, this.coordinates[depth % 3])
    this.build(from, middle, depth + 1)
    this.build(middle + 1, to, depth + 1)
  }

  private visit(from: number, to: number, depth: number, query: number[]) {
    if (from >= to) return
    const middle = (from + to) >> 1
    const cube = this.order[middle]
    const [x, y, z] = this.coordinates
    const squared = (x[cube] - query[0]) ** 2 + (y[cube] - query[1]) ** 2 + (z[cube] - query[2]) ** 2
    if (squared < this.best) {
      this.best = squared
      this.owner = this.owners[cube]
    }
    const axis = depth % 3
    const difference = query[axis] - this.coordinates[axis][cube]
    const [near, far] = difference < 0 ? [[from, middle], [middle + 1, to]] : [[middle + 1, to], [from, middle]]
    this.visit(near[0], near[1], depth + 1, query)
    if (difference * difference < this.best) this.visit(far[0], far[1], depth + 1, query)
  }
}

/** Reorders `order[from..to]` so that position `nth` holds the entry it would hold if sorted by `values`. */
function select(order: Int32Array, from: number, to: number, nth: number, values: number[]) {
  while (to > from) {
    const pivot = values[order[(from + to) >> 1]]
    let i = from
    let j = to
    while (i <= j) {
      while (values[order[i]] < pivot) i++
      while (values[order[j]] > pivot) j--
      if (i <= j) {
        const swap = order[i]
        order[i] = order[j]
        order[j] = swap
        i++
        j--
      }
    }
    if (nth <= j) to = j
    else if (nth >= i) from = i
    else return
  }
}

/** A binary min-heap of cubes by distance. Entries are not updated: a cube is pushed again when its distance drops. */
class Heap {
  private keys = new Float64Array(1024)
  private values = new Int32Array(1024)
  size = 0

  get top() { return this.values[0] }
  get topKey() { return this.keys[0] }

  push(key: number, value: number) {
    if (this.size === this.keys.length) {
      const keys = new Float64Array(this.size * 2)
      const values = new Int32Array(this.size * 2)
      keys.set(this.keys)
      values.set(this.values)
      this.keys = keys
      this.values = values
    }
    let index = this.size++
    while (index > 0) {
      const parent = (index - 1) >> 1
      if (this.keys[parent] <= key) break
      this.keys[index] = this.keys[parent]
      this.values[index] = this.values[parent]
      index = parent
    }
    this.keys[index] = key
    this.values[index] = value
  }

  pop() {
    const last = --this.size
    if (last <= 0) return
    const key = this.keys[last]
    const value = this.values[last]
    let index = 0
    for (;;) {
      let child = index * 2 + 1
      if (child >= last) break
      if (child + 1 < last && this.keys[child + 1] < this.keys[child]) child++
      if (this.keys[child] >= key) break
      this.keys[index] = this.keys[child]
      this.values[index] = this.values[child]
      index = child
    }
    this.keys[index] = key
    this.values[index] = value
  }
}
