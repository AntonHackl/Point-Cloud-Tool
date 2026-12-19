import { connectedParts } from './connected'

/**
 * Points of a tree's own classes that belong to no instance: a stem section the model left
 * unassigned, or a branch whose class was fixed in Semantic mode. In Instances mode they
 * look like any other unassigned point, so they are easy to miss. A class counts as one of
 * the instances' classes when most of its points (`INSTANCE_SHARE`) belong to an instance,
 * as stem and branches do in a forest plot, or cars and poles in a street scan; ground does
 * not, so its points never count.
 */
export const INSTANCE_SHARE = 0.5
/** Below this many points with an instance, a class is too rare to judge. */
export const INSTANCE_CLASS_MIN = 100
/** The gap orphan points may bridge to the instance, as for its stray parts. */
export const ORPHAN_GAP = 0.5

/**
 * Flags per class group: 1 for the classes of instance points. Class group 0 (no class) is
 * never one. `unassigned` flags the instance groups that hold no instance; groups past its
 * end hold none either.
 */
export function instanceClasses(classGroups: ArrayLike<number>, instanceGroups: ArrayLike<number>, unassigned: Uint8Array) {
  let highest = 0
  for (let point = 0; point < classGroups.length; point++) if (classGroups[point] > highest) highest = classGroups[point]
  const total = new Uint32Array(highest + 1)
  const assigned = new Uint32Array(highest + 1)
  for (let point = 0; point < classGroups.length; point++) {
    const group = classGroups[point]
    total[group]++
    if (!(unassigned[instanceGroups[point]] ?? 1)) assigned[group]++
  }
  const flags = new Uint8Array(highest + 1)
  for (let group = 1; group <= highest; group++) {
    if (assigned[group] >= INSTANCE_CLASS_MIN && assigned[group] >= INSTANCE_SHARE * total[group]) flags[group] = 1
  }
  return flags
}

/**
 * Given packed xyz of an instance's points first (`instanceCount` of them) and then of the
 * orphan points near it, the indices (into the orphans, from 0) of the orphans connected to
 * the instance across gaps of about `gap` metres, directly or through other orphans.
 */
export function touchingOrphans(positions: Float32Array, instanceCount: number, gap: number) {
  const count = positions.length / 3
  if (instanceCount === 0 || count === instanceCount) return new Uint32Array(0)
  const { labels, sizes } = connectedParts(positions, gap)
  const touching = new Uint8Array(sizes.length)
  for (let index = 0; index < instanceCount; index++) touching[labels[index]] = 1
  let taken = 0
  for (let index = instanceCount; index < count; index++) if (touching[labels[index]]) taken++
  const result = new Uint32Array(taken)
  taken = 0
  for (let index = instanceCount; index < count; index++) if (touching[labels[index]]) result[taken++] = index - instanceCount
  return result
}

/** The orphan points that touch an instance most: how many, in how many parts. */
export type GroupOrphans = { group: number; points: number; parts: number }

/**
 * For the review list: the orphan points (`orphan`, 1 per point) of the whole plot, cut into
 * connected parts across gaps of about `gap` metres, each part given to the instance whose
 * points touch it most (within a cube of `gap` around its points). Parts that touch no
 * instance are left out. `unassigned` flags the groups that hold no instance.
 */
export function orphansPerGroup(
  positions: ArrayLike<number>, groups: ArrayLike<number>, orphan: Uint8Array, unassigned: Uint8Array, gap: number,
): GroupOrphans[] {
  const indices: number[] = []
  for (let point = 0; point < orphan.length; point++) if (orphan[point]) indices.push(point)
  if (!indices.length || !(gap > 0)) return []
  const packed = new Float32Array(indices.length * 3)
  const min = [Infinity, Infinity, Infinity]
  const max = [-Infinity, -Infinity, -Infinity]
  indices.forEach((point, index) => {
    for (let axis = 0; axis < 3; axis++) {
      const value = positions[point * 3 + axis]
      packed[index * 3 + axis] = value
      if (value < min[axis]) min[axis] = value
      if (value > max[axis]) max[axis] = value
    }
  })
  const { labels, sizes } = connectedParts(packed, gap)
  // Cubes of `gap` from one cube below the orphans' box, so every neighbour cube has a key.
  const origin = min.map(value => value - gap)
  const size = max.map((value, axis) => Math.floor((value + gap - origin[axis]) / gap) + 2)
  const cube = (x: number, y: number, z: number) => {
    const ix = Math.floor((x - origin[0]) / gap)
    const iy = Math.floor((y - origin[1]) / gap)
    const iz = Math.floor((z - origin[2]) / gap)
    if (ix < 0 || iy < 0 || iz < 0 || ix >= size[0] || iy >= size[1] || iz >= size[2]) return -1
    return ix + size[0] * (iy + size[1] * iz)
  }
  // Each orphan's cube and its 26 neighbours lead to its part.
  const near = new Map<number, number>()
  indices.forEach((_, index) => {
    const ix = Math.floor((packed[index * 3] - origin[0]) / gap)
    const iy = Math.floor((packed[index * 3 + 1] - origin[1]) / gap)
    const iz = Math.floor((packed[index * 3 + 2] - origin[2]) / gap)
    for (let dz = -1; dz <= 1; dz++) for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      const key = (ix + dx) + size[0] * ((iy + dy) + size[1] * (iz + dz))
      if (!near.has(key)) near.set(key, labels[index])
    }
  })
  const contact = sizes.map(() => new Map<number, number>())
  for (let point = 0; point < groups.length; point++) {
    const group = groups[point]
    if (orphan[point] || (unassigned[group] ?? 1)) continue
    const key = cube(positions[point * 3], positions[point * 3 + 1], positions[point * 3 + 2])
    if (key < 0) continue
    const part = near.get(key)
    if (part === undefined) continue
    contact[part].set(group, (contact[part].get(group) ?? 0) + 1)
  }
  const result = new Map<number, GroupOrphans>()
  contact.forEach((counts, part) => {
    let best = -1
    let most = 0
    for (const [group, count] of counts) if (count > most || (count === most && group < best)) { best = group; most = count }
    if (best < 0) return
    const entry = result.get(best) ?? { group: best, points: 0, parts: 0 }
    entry.points += sizes[part]
    entry.parts++
    result.set(best, entry)
  })
  return [...result.values()]
}
