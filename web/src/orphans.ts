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
