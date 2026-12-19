/**
 * Which instances the selection touches, to suggest where a stray piece belongs. An instance
 * touches a selected point when one of its points lies within `TOUCH_REACH` of it; the
 * instances are ranked by how many selected points they touch. Points never touch their own
 * instance, and instances that make up a fifth or more of the selection are not suggested,
 * nor unassigned points (group 0): a stray part of 22 should not suggest 22. Neither are
 * instances that touch it (nearly) only with their stray parts (see `suggestTouching`), nor
 * any when the selection is not mostly one label.
 *
 * Measured on two copies of a NIBIO plot with planted errors (about 3,700 points per m²): a
 * crown side given to a neighbour, a far chunk of a stem and an unassigned stem section go to
 * their tree first (8 of 8); the top of a split tree does not (0 of 2), as its lower part
 * barely touches it while the neighbouring crowns do.
 */
import { connectedParts, STRAY_GAP } from './connected'

/** Metres between a selected point and a point of another instance that count as touching. */
export const TOUCH_REACH = 0.25
/** Instances holding this share of the selection or more are what it is, so they are not suggested. */
export const OWN_SHARE = 0.2
/** Larger selections are sampled down to about this many points; the counts are scaled back up. */
export const MAX_TOUCH_POINTS = 60_000
/** Selections larger than this get no suggestions. */
export const MAX_SELECTED = 1_000_000
/** The grids stay below this many cubes; a wide selection gets larger cubes. */
const MAX_CUBES = 4_000_000

export type Touch = { group: number; touching: number }

/**
 * The selection's cubes and the points near it, packed for the worker. `selected` holds every
 * `stride`-th selected point; `candidates` the points of other instances in or next to a cube
 * that holds a selected point, and the sampled selected points themselves.
 */
export type TouchingSearch = {
  selected: Float32Array<ArrayBuffer>; own: Uint32Array<ArrayBuffer>; stride: number; total: number; reach: number
  cube: number; origin: number[]; size: number[]
  candidates: Float32Array<ArrayBuffer>; candidateGroups: Uint32Array<ArrayBuffer>
}

/** The instances that touch the selection, most first, and how many points it holds; `sampled` when the counts are scaled up. */
export type TouchingResult = { touches: Touch[]; total: number; sampled: boolean }

/**
 * Packs the search, yielding between batches of points so a large plot doesn't block the view.
 * Returns undefined when nothing can touch the selection.
 */
export function* touchingSearch(
  positions: ArrayLike<number>, groups: ArrayLike<number>, selected: Uint32Array,
  reach = TOUCH_REACH, maxPoints = MAX_TOUCH_POINTS,
): Generator<void, TouchingSearch | undefined> {
  const total = selected.length
  if (!total || !(reach > 0)) return undefined
  // What the selection is: these instances, and unassigned points, are not suggested.
  const held = new Map<number, number>()
  for (const point of selected) held.set(groups[point], (held.get(groups[point]) ?? 0) + 1)
  const excluded = new Set([0])
  let largest = 0
  for (const [group, count] of held) {
    if (count >= OWN_SHARE * total) excluded.add(group)
    largest = Math.max(largest, count)
  }
  // A selection that is not mostly one piece, such as everything, has no single owner.
  if (largest < total / 2 || total > MAX_SELECTED) return undefined

  const stride = Math.max(1, Math.ceil(total / maxPoints))
  const count = Math.ceil(total / stride)
  const low = [Infinity, Infinity, Infinity]
  const high = [-Infinity, -Infinity, -Infinity]
  const xyz = new Float32Array(count * 3)
  const own = new Uint32Array(count)
  for (let index = 0; index < count; index++) {
    const point = selected[index * stride]
    own[index] = groups[point]
    for (let axis = 0; axis < 3; axis++) {
      const value = positions[point * 3 + axis]
      xyz[index * 3 + axis] = value
      if (value < low[axis]) low[axis] = value
      if (value > high[axis]) high[axis] = value
    }
  }
  // Cubes of at least `reach`, so the 27 around a point hold everything within reach of it.
  let cube = reach
  let size: number[]
  for (;;) {
    size = [0, 1, 2].map(axis => Math.floor((high[axis] - low[axis]) / cube) + 3)
    if (size[0] * size[1] * size[2] <= MAX_CUBES) break
    cube *= 2
  }
  const origin = low.map(value => value - cube)
  const cubeOf = (x: number, y: number, z: number) =>
    (Math.floor((x - origin[0]) / cube) * size[1] + Math.floor((y - origin[1]) / cube)) * size[2] + Math.floor((z - origin[2]) / cube)
  // The cubes next to a selected point, where a point of another instance may touch it.
  const near = new Uint8Array(size[0] * size[1] * size[2])
  for (let index = 0; index < count; index++) {
    const centre = cubeOf(xyz[index * 3], xyz[index * 3 + 1], xyz[index * 3 + 2])
    for (let a = -1; a <= 1; a++) {
      for (let b = -1; b <= 1; b++) {
        for (let c = -1; c <= 1; c++) near[centre + (a * size[1] + b) * size[2] + c] = 1
      }
    }
  }
  const top = high.map(value => value + reach)
  const bottom = low.map(value => value - reach)
  let candidateXyz = new Float32Array(Math.max(1024, count * 3))
  let candidateGroups = new Uint32Array(candidateXyz.length / 3)
  let candidates = 0
  const add = (x: number, y: number, z: number, group: number) => {
    if (candidates === candidateGroups.length) {
      const grownGroups = new Uint32Array(candidateGroups.length * 2)
      const grownXyz = new Float32Array(grownGroups.length * 3)
      grownGroups.set(candidateGroups)
      grownXyz.set(candidateXyz)
      candidateGroups = grownGroups
      candidateXyz = grownXyz
    }
    candidateXyz[candidates * 3] = x
    candidateXyz[candidates * 3 + 1] = y
    candidateXyz[candidates * 3 + 2] = z
    candidateGroups[candidates++] = group
  }
  // Selected points of instances that hold little of the selection touch the rest of it too.
  for (let index = 0; index < count; index++) {
    if (!excluded.has(own[index])) add(xyz[index * 3], xyz[index * 3 + 1], xyz[index * 3 + 2], own[index])
  }
  // The other points, in batches; `next` walks the sorted selection alongside.
  const batch = 262_144
  let next = 0
  for (let from = 0; from < groups.length; from += batch) {
    yield
    const end = Math.min(from + batch, groups.length)
    for (let point = from; point < end; point++) {
      while (next < total && selected[next] < point) next++
      if (next < total && selected[next] === point) continue
      const x = positions[point * 3], y = positions[point * 3 + 1], z = positions[point * 3 + 2]
      if (x < bottom[0] || x > top[0] || y < bottom[1] || y > top[1] || z < bottom[2] || z > top[2]) continue
      const group = groups[point]
      if (excluded.has(group) || !near[cubeOf(x, y, z)]) continue
      add(x, y, z, group)
    }
  }
  if (!candidates) return undefined
  return {
    selected: xyz, own, stride, total, reach, cube, origin, size,
    candidates: candidateXyz.slice(0, candidates * 3), candidateGroups: candidateGroups.slice(0, candidates),
  }
}


/** The sampled selected points sorted by cube, to find those near a point. */
function indexSelection(search: TouchingSearch) {
  const { selected, own, cube, origin, size } = search
  const count = own.length
  const cubeOf = (x: number, y: number, z: number) =>
    (Math.floor((x - origin[0]) / cube) * size[1] + Math.floor((y - origin[1]) / cube)) * size[2] + Math.floor((z - origin[2]) / cube)
  const cubes = new Int32Array(count)
  const used = new Map<number, number>()
  for (let index = 0; index < count; index++) {
    cubes[index] = cubeOf(selected[index * 3], selected[index * 3 + 1], selected[index * 3 + 2])
    used.set(cubes[index], (used.get(cubes[index]) ?? 0) + 1)
  }
  // Cube c holds members[starts.get(c)] to members[ends.get(c) - 1].
  const starts = new Map<number, number>()
  let offset = 0
  for (const [key, members] of used) {
    starts.set(key, offset)
    offset += members
  }
  const ends = new Map(starts)
  const members = new Uint32Array(count)
  for (let index = 0; index < count; index++) {
    const end = ends.get(cubes[index])!
    members[end] = index
    ends.set(cubes[index], end + 1)
  }
  return { cubeOf, starts, ends, members }
}

/**
 * Counts, for each group, the sampled selected points that one of its points touches. A
 * selected point counts once per group, and never for its own. Points outside the grid
 * around the selection are skipped.
 */
function countTouching(search: TouchingSearch, points: ArrayLike<number>, groupOf: (index: number) => number) {
  const { selected, own, reach, cube, origin, size } = search
  const { cubeOf, starts, ends, members } = indexSelection(search)
  const limit = size.map((cubes, axis) => origin[axis] + cubes * cube)
  const stamp = new Float64Array(own.length).fill(-1)
  const reachSquared = reach * reach
  const counts = new Map<number, number>()
  const total = points.length / 3
  for (let candidate = 0; candidate < total; candidate++) {
    const x = points[candidate * 3], y = points[candidate * 3 + 1], z = points[candidate * 3 + 2]
    if (x < origin[0] || y < origin[1] || z < origin[2] || x >= limit[0] || y >= limit[1] || z >= limit[2]) continue
    const group = groupOf(candidate)
    const centre = cubeOf(x, y, z)
    let touched = 0
    for (let a = -1; a <= 1; a++) {
      for (let b = -1; b <= 1; b++) {
        for (let c = -1; c <= 1; c++) {
          const key = centre + (a * size[1] + b) * size[2] + c
          const start = starts.get(key)
          if (start === undefined) continue
          const end = ends.get(key)!
          for (let m = start; m < end; m++) {
            const index = members[m]
            if (stamp[index] === group || own[index] === group) continue
            const dx = selected[index * 3] - x, dy = selected[index * 3 + 1] - y, dz = selected[index * 3 + 2] - z
            if (dx * dx + dy * dy + dz * dz > reachSquared) continue
            stamp[index] = group
            touched++
          }
        }
      }
    }
    if (touched) counts.set(group, (counts.get(group) ?? 0) + touched)
  }
  return counts
}

/** The instances touching the sampled selection, most first, with unscaled counts. Runs in the worker. */
export function rankTouching(search: TouchingSearch): Touch[] {
  const touches = [...countTouching(search, search.candidates, index => search.candidateGroups[index])]
    .map(([group, touching]) => ({ group, touching }))
  return touches.sort((a, b) => b.touching - a.touching || a.group - b.group)
}

/** How many of the best instances are checked for their main part. */
export const CHECKED = 4
/** How many suggestions the bar shows. */
export const SHOWN = 2
/** The share of an instance's contact that its main part must make, for it to be suggested. */
export const MAIN_SHARE = 0.2
/** The share of the selection an instance must touch to be suggested: a few points of contact say little. */
export const MIN_SHARE = 0.01

/**
 * How many sampled selected points the main part of a group touches: its largest connected
 * part, as the review list counts them (`STRAY_GAP`). `xyz` holds all points of the group.
 * Returns undefined when the group is in one piece. Runs in the worker.
 */
export function mainContact(search: TouchingSearch, xyz: Float32Array, group: number, gap = STRAY_GAP) {
  const { labels, sizes } = connectedParts(xyz, gap)
  if (sizes.length < 2) return undefined
  let largest = 0
  for (let part = 1; part < sizes.length; part++) if (sizes[part] > sizes[largest]) largest = part
  const main = new Float32Array(sizes[largest] * 3)
  for (let index = 0, taken = 0; index < labels.length; index++) {
    if (labels[index] !== largest) continue
    main.set(xyz.subarray(index * 3, index * 3 + 3), taken * 3)
    taken++
  }
  return countTouching(search, main, () => group).get(group) ?? 0
}

/**
 * The suggestions: the instances that touch the most selected points, unless they touch it
 * (nearly) only with stray parts. Such a part is more likely the misplaced piece: the base of
 * a tree whose middle went to another instance touches that middle, which is a stray part
 * of the other instance, and should not go there. Nor are instances that touch less than
 * `MIN_SHARE` of the selection. Counts are scaled back up when sampled.
 */
export function suggestTouching(
  touches: Touch[], main: ReadonlyMap<number, number | undefined>, stride: number, total: number,
): TouchingResult {
  const kept = touches.slice(0, CHECKED).filter(({ group, touching }) => {
    if (!main.has(group) || touching * stride < MIN_SHARE * total) return false
    const contact = main.get(group)
    return contact === undefined || (contact > 0 && contact >= MAIN_SHARE * touching)
  })
  return {
    touches: kept.slice(0, SHOWN).map(({ group, touching }) => ({ group, touching: Math.min(total, touching * stride) })),
    total, sampled: stride > 1,
  }
}

/** The points of each group, packed, yielding between batches. */
export function* groupPoints(positions: ArrayLike<number>, groups: ArrayLike<number>, wanted: number[]): Generator<void, Map<number, Float32Array<ArrayBuffer>>> {
  const counts = new Map(wanted.map(group => [group, 0]))
  const batch = 262_144
  for (let from = 0; from < groups.length; from += batch) {
    yield
    const end = Math.min(from + batch, groups.length)
    for (let point = from; point < end; point++) {
      const count = counts.get(groups[point])
      if (count !== undefined) counts.set(groups[point], count + 1)
    }
  }
  const packed = new Map([...counts].map(([group, count]) => [group, { xyz: new Float32Array(count * 3), taken: 0 }]))
  for (let from = 0; from < groups.length; from += batch) {
    yield
    const end = Math.min(from + batch, groups.length)
    for (let point = from; point < end; point++) {
      const entry = packed.get(groups[point])
      if (!entry) continue
      entry.xyz[entry.taken * 3] = positions[point * 3]
      entry.xyz[entry.taken * 3 + 1] = positions[point * 3 + 1]
      entry.xyz[entry.taken * 3 + 2] = positions[point * 3 + 2]
      entry.taken++
    }
  }
  return new Map([...packed].map(([group, { xyz }]) => [group, xyz]))
}

function finish<T>(steps: Generator<void, T>) {
  for (;;) {
    const step = steps.next()
    if (step.done) return step.value
  }
}

/** The whole search on this thread, for tests and offline evaluation. */
export function touchingInstances(
  positions: ArrayLike<number>, groups: ArrayLike<number>, selected: Uint32Array,
  reach = TOUCH_REACH, maxPoints = MAX_TOUCH_POINTS,
): TouchingResult {
  const search = finish(touchingSearch(positions, groups, selected, reach, maxPoints))
  if (!search) return { touches: [], total: selected.length, sampled: false }
  const touches = rankTouching(search)
  const checked = touches.slice(0, CHECKED).map(touch => touch.group)
  const points = finish(groupPoints(positions, groups, checked))
  const main = new Map(checked.map(group => [group, mainContact(search, points.get(group)!, group)]))
  return suggestTouching(touches, main, search.stride, search.total)
}

/** What the page asks the worker: rank a search, then the main contact of the best groups. */
export type TouchingRequest =
  | { kind: 'rank'; search: TouchingSearch }
  | { kind: 'main'; groups: { group: number; xyz: Float32Array<ArrayBuffer> }[] }
export type TouchingReply = { kind: 'rank'; touches: Touch[] } | { kind: 'main'; main: [number, number | undefined][] }

/**
 * Ranks the instances that touch the selection: packs on this thread in slices of a few
 * milliseconds, and counts in a worker.
 */
export async function findTouching(
  positions: Float32Array, groups: Uint32Array, selected: Uint32Array, signal: AbortSignal,
): Promise<TouchingResult> {
  const run = async <T>(steps: Generator<void, T>) => {
    let deadline = 0
    for (;;) {
      if (performance.now() >= deadline) {
        await new Promise<void>(resolve => setTimeout(resolve, 0))
        signal.throwIfAborted()
        deadline = performance.now() + 4
      }
      const step = steps.next()
      if (step.done) return step.value
    }
  }
  const search = await run(touchingSearch(positions, groups, selected))
  if (!search) return { touches: [], total: selected.length, sampled: false }
  const { stride, total } = search
  const worker = new Worker(new URL('./touching.worker.ts', import.meta.url), { type: 'module' })
  let cancel: () => void
  let reply: (data: TouchingReply) => void
  const failed = new Promise<never>((_, reject) => {
    cancel = () => reject(signal.reason)
    signal.addEventListener('abort', cancel, { once: true })
    worker.onerror = event => reject(Error(event.message || 'Could not find the instances the selection touches.'))
  })
  worker.onmessage = ({ data }: MessageEvent<TouchingReply>) => reply(data)
  const ask = (request: TouchingRequest, transfer: Transferable[]) => Promise.race([
    new Promise<TouchingReply>(resolve => {
      reply = resolve
      worker.postMessage(request, transfer)
    }),
    failed,
  ])
  try {
    const ranked = await ask({ kind: 'rank', search }, [search.selected.buffer, search.own.buffer, search.candidates.buffer, search.candidateGroups.buffer])
    if (ranked.kind !== 'rank' || !ranked.touches.length) return { touches: [], total, sampled: stride > 1 }
    const checked = ranked.touches.slice(0, CHECKED).map(touch => touch.group)
    const points = await run(groupPoints(positions, groups, checked))
    const request = { kind: 'main' as const, groups: [...points].map(([group, xyz]) => ({ group, xyz })) }
    const answer = await ask(request, request.groups.map(({ xyz }) => xyz.buffer))
    if (answer.kind !== 'main') throw Error('The touching search got an unexpected answer.')
    return suggestTouching(ranked.touches, new Map(answer.main), stride, total)
  } finally {
    signal.removeEventListener('abort', cancel!)
    worker.terminate()
  }
}
