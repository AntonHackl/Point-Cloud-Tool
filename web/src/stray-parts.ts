import type { StrayInput, StrayParts } from './stray-parts.worker'
import { STRAY_GAP, type GroupParts } from './connected'
import type { PartsInput } from './instance-parts.worker'
import type { OrphanInput } from './orphans.worker'
import { ORPHAN_GAP, type GroupOrphans } from './orphans'
import type { InstanceOrphansInput } from './instance-orphans.worker'
import type { GroupStems } from './stems'
import type { StemsInput } from './stems.worker'
import type { GroupCrown } from './crowns'

export { STRAY_GAP }

/** Copies only this instance's selectable points and runs the flood fill off the UI thread. */
export async function findStrayParts(
  positions: Float32Array, groups: Uint32Array, group: number,
  allowed: (point: number) => boolean, signal: AbortSignal,
) {
  let indices = new Uint32Array(1024)
  let xyz = new Float32Array(indices.length * 3)
  let count = 0
  // Let the view paint before scanning, and yield between batches on large plots.
  const batch = 65_536
  let deadline = 0
  for (let from = 0; from < groups.length; from += batch) {
    if (performance.now() >= deadline) {
      await new Promise<void>(resolve => setTimeout(resolve, 0))
      signal.throwIfAborted()
      deadline = performance.now() + 4
    }
    const end = Math.min(from + batch, groups.length)
    for (let point = from; point < end; point++) {
      if (groups[point] !== group || !allowed(point)) continue
      if (count === indices.length) {
        const grownIndices = new Uint32Array(indices.length * 2)
        const grownXyz = new Float32Array(grownIndices.length * 3)
        grownIndices.set(indices)
        grownXyz.set(xyz)
        indices = grownIndices
        xyz = grownXyz
      }
      indices[count] = point
      xyz[count * 3] = positions[point * 3]
      xyz[count * 3 + 1] = positions[point * 3 + 1]
      xyz[count * 3 + 2] = positions[point * 3 + 2]
      count++
    }
  }
  if (count < 2) return { count: 0, points: new Uint32Array(0), parts: new Uint32Array(0), starts: new Uint32Array(1) } satisfies StrayParts

  const worker = new Worker(new URL('./stray-parts.worker.ts', import.meta.url), { type: 'module' })
  const input: StrayInput = { indices: indices.subarray(0, count), positions: xyz.subarray(0, count * 3), gap: STRAY_GAP }
  let cancel: () => void
  try {
    return await new Promise<StrayParts>((resolve, reject) => {
      cancel = () => reject(signal.reason)
      signal.addEventListener('abort', cancel, { once: true })
      worker.onmessage = ({ data }: MessageEvent<StrayParts>) => resolve(data)
      worker.onerror = event => reject(Error(event.message || 'Could not find stray parts.'))
      worker.postMessage(input, [indices.buffer, xyz.buffer])
    })
  } finally {
    signal.removeEventListener('abort', cancel!)
    worker.terminate()
  }
}

/** The instances of a field that fall apart into several parts, found off the UI thread for the review list. */
export async function findPartsPerInstance(positions: Float32Array, groups: Uint32Array, signal: AbortSignal) {
  const worker = new Worker(new URL('./instance-parts.worker.ts', import.meta.url), { type: 'module' })
  // Copies, so later edits of the labels don't race the search.
  const input: PartsInput = { positions: positions.slice(), groups: groups.slice(), gap: STRAY_GAP }
  let cancel: () => void
  try {
    return await new Promise<GroupParts[]>((resolve, reject) => {
      cancel = () => reject(signal.reason)
      signal.addEventListener('abort', cancel, { once: true })
      worker.onmessage = ({ data }: MessageEvent<GroupParts[]>) => resolve(data)
      worker.onerror = event => reject(Error(event.message || 'Could not find the parts of the instances.'))
      worker.postMessage(input, [input.positions.buffer, input.groups.buffer])
    })
  } finally {
    signal.removeEventListener('abort', cancel!)
    worker.terminate()
  }
}

/** Points with no instance that touch an instance, in plot order, and the class groups among them. */
export type OrphanResult = { points: Uint32Array; classes: number[] }

/**
 * The orphan points that touch instance `group` (see orphans.ts): points with no instance
 * (`unassigned` flags their groups) whose class group `classFlags` marks, connected to the
 * instance's points. Only orphans within a metre of the instance's box are looked at; the
 * flood fill runs off the UI thread.
 */
export async function findOrphans(
  positions: Float32Array, instanceGroups: Uint32Array, group: number, unassigned: Uint8Array,
  classGroups: Uint32Array, classFlags: Uint8Array, signal: AbortSignal,
): Promise<OrphanResult> {
  const empty: OrphanResult = { points: new Uint32Array(0), classes: [] }
  const orphan = (point: number) => !!classFlags[classGroups[point]] && !!(unassigned[instanceGroups[point]] ?? 1)
  // The instance's box, and whether there is any orphan at all.
  const min = [Infinity, Infinity, Infinity]
  const max = [-Infinity, -Infinity, -Infinity]
  let instanceCount = 0
  let orphans = 0
  for (let point = 0; point < instanceGroups.length; point++) {
    if (instanceGroups[point] === group) {
      instanceCount++
      for (let axis = 0; axis < 3; axis++) {
        const value = positions[point * 3 + axis]
        if (value < min[axis]) min[axis] = value
        if (value > max[axis]) max[axis] = value
      }
    } else if (orphan(point)) orphans++
  }
  if (!instanceCount || !orphans) return empty
  await new Promise<void>(resolve => setTimeout(resolve, 0))
  signal.throwIfAborted()
  const near: number[] = []
  for (let point = 0; point < instanceGroups.length; point++) {
    if (!orphan(point)) continue
    const x = positions[point * 3]
    const y = positions[point * 3 + 1]
    const z = positions[point * 3 + 2]
    if (x >= min[0] - 1 && x <= max[0] + 1 && y >= min[1] - 1 && y <= max[1] + 1 && z >= min[2] - 1 && z <= max[2] + 1) near.push(point)
  }
  if (!near.length) return empty
  const packed = new Float32Array((instanceCount + near.length) * 3)
  let index = 0
  for (let point = 0; point < instanceGroups.length; point++) {
    if (instanceGroups[point] !== group) continue
    packed.set(positions.subarray(point * 3, point * 3 + 3), index++ * 3)
  }
  for (const point of near) packed.set(positions.subarray(point * 3, point * 3 + 3), index++ * 3)

  const worker = new Worker(new URL('./orphans.worker.ts', import.meta.url), { type: 'module' })
  const input: OrphanInput = { positions: packed, instanceCount, gap: ORPHAN_GAP }
  let cancel: () => void
  let touching: Uint32Array
  try {
    touching = await new Promise<Uint32Array>((resolve, reject) => {
      cancel = () => reject(signal.reason)
      signal.addEventListener('abort', cancel, { once: true })
      worker.onmessage = ({ data }: MessageEvent<Uint32Array>) => resolve(data)
      worker.onerror = event => reject(Error(event.message || 'Could not find the points with no instance.'))
      worker.postMessage(input, [packed.buffer])
    })
  } finally {
    signal.removeEventListener('abort', cancel!)
    worker.terminate()
  }
  const points = new Uint32Array(touching.length)
  const classes = new Set<number>()
  touching.forEach((at, index) => {
    points[index] = near[at]
    classes.add(classGroups[near[at]])
  })
  return { points, classes: [...classes] }
}

/**
 * For the review list: the orphan points of the whole plot, each connected part given to the
 * instance that touches it most (orphans.ts), found off the UI thread. `orphan` flags the
 * orphan points, `unassigned` the groups that hold no instance.
 */
export async function findOrphansPerInstance(
  positions: Float32Array, groups: Uint32Array, orphan: Uint8Array, unassigned: Uint8Array, signal: AbortSignal,
) {
  const worker = new Worker(new URL('./instance-orphans.worker.ts', import.meta.url), { type: 'module' })
  // Copies, so later edits of the labels don't race the search.
  const input: InstanceOrphansInput = { positions: positions.slice(), groups: groups.slice(), orphan, unassigned, gap: ORPHAN_GAP }
  let cancel: () => void
  try {
    return await new Promise<GroupOrphans[]>((resolve, reject) => {
      cancel = () => reject(signal.reason)
      signal.addEventListener('abort', cancel, { once: true })
      worker.onmessage = ({ data }: MessageEvent<GroupOrphans[]>) => resolve(data)
      worker.onerror = event => reject(Error(event.message || 'Could not find the points with no instance.'))
      worker.postMessage(input, [input.positions.buffer, input.groups.buffer, orphan.buffer])
    })
  } finally {
    signal.removeEventListener('abort', cancel!)
    worker.terminate()
  }
}

/**
 * For the review list: the instances with no stem or more than one (stems.ts), found off the
 * UI thread. `heights` (above the ground) come back with the result, to pass to the next
 * search of the same plot.
 */
/** Each point's height above the ground, found off the UI thread. */
export async function findGround(positions: Float32Array, signal: AbortSignal) {
  const worker = new Worker(new URL('./ground.worker.ts', import.meta.url), { type: 'module' })
  let cancel: () => void
  try {
    return await new Promise<Float32Array>((resolve, reject) => {
      cancel = () => reject(signal.reason)
      signal.addEventListener('abort', cancel, { once: true })
      worker.onmessage = ({ data }: MessageEvent<Float32Array>) => resolve(data)
      worker.onerror = event => reject(Error(event.message || 'Could not find the ground.'))
      worker.postMessage(positions)
    })
  } finally {
    signal.removeEventListener('abort', cancel!)
    worker.terminate()
  }
}

type StemsResult = { stems: GroupStems[]; crowns: GroupCrown[]; touching: Uint32Array; heights: Float32Array }

export async function findStems(
  positions: Float32Array, heights: Float32Array | undefined, groups: Uint32Array, unassigned: Uint8Array, signal: AbortSignal,
) {
  const worker = new Worker(new URL('./stems.worker.ts', import.meta.url), { type: 'module' })
  // Copies, so later edits of the labels don't race the search.
  const input: StemsInput = { positions, heights, groups: groups.slice(), unassigned }
  let cancel: () => void
  try {
    return await new Promise<StemsResult>((resolve, reject) => {
      cancel = () => reject(signal.reason)
      signal.addEventListener('abort', cancel, { once: true })
      worker.onmessage = ({ data }: MessageEvent<StemsResult>) => resolve(data)
      worker.onerror = event => reject(Error(event.message || 'Could not check the stems.'))
      worker.postMessage(input, [input.groups.buffer])
    })
  } finally {
    signal.removeEventListener('abort', cancel!)
    worker.terminate()
  }
}
