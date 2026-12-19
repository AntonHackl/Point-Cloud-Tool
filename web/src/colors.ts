import { instanceColor } from './instance-edits'

/**
 * Instances whose points come this close (cubes of this size that touch, corners included)
 * share a border that should be visible.
 */
export const TOUCH_CUBE = 0.5
/** Below this distance in OKLab, two colors are hard to tell apart, more so on dark points. */
export const CLASH = 0.1

/**
 * The pairs of groups whose points lie in the same or touching cubes, as [a, b, a, b, …] with
 * a < b. Group 0 and the groups flagged in `unassigned` don't count.
 */
export function touchingPairs(positions: ArrayLike<number>, groups: ArrayLike<number>, unassigned: ArrayLike<number>, cube = TOUCH_CUBE) {
  const count = groups.length
  let highest = 0
  const low = [Infinity, Infinity, Infinity]
  const high = [-Infinity, -Infinity, -Infinity]
  for (let point = 0; point < count; point++) {
    const group = groups[point]
    if (!group || unassigned[group]) continue
    if (group > highest) highest = group
    for (let axis = 0; axis < 3; axis++) {
      const value = positions[point * 3 + axis]
      if (value < low[axis]) low[axis] = value
      if (value > high[axis]) high[axis] = value
    }
  }
  // One number per (cube, group): the cube in the high bits, the group below. Cubes are padded by
  // one on each side, so the neighbours of a cube never wrap around to another row.
  const span = Math.pow(2, Math.ceil(Math.log2(highest + 1)))
  const size = high.map((value, axis) => Math.floor((value - low[axis]) / cube) + 3)
  if (!highest || !(size[0] * size[1] * size[2] * span < Number.MAX_SAFE_INTEGER)) return new Uint32Array(0)
  let keys = new Float64Array(count)
  let taken = 0
  for (let point = 0; point < count; point++) {
    const group = groups[point]
    if (!group || unassigned[group]) continue
    const x = Math.floor((positions[point * 3] - low[0]) / cube) + 1
    const y = Math.floor((positions[point * 3 + 1] - low[1]) / cube) + 1
    const z = Math.floor((positions[point * 3 + 2] - low[2]) / cube) + 1
    keys[taken++] = ((z * size[1] + y) * size[0] + x) * span + group
  }
  keys = keys.subarray(0, taken).sort()
  // The distinct (cube, group) entries, and where each cube's run of them starts.
  const cubes = new Map<number, number>()
  const entries: number[] = []
  for (let index = 0; index < keys.length; index++) {
    if (index && keys[index] === keys[index - 1]) continue
    const cell = Math.floor(keys[index] / span)
    if (!cubes.has(cell)) cubes.set(cell, entries.length)
    entries.push(keys[index])
  }
  const pairs = new Set<number>()
  const add = (a: number, b: number) => {
    if (a !== b) pairs.add(a < b ? a * span + b : b * span + a)
  }
  const runOf = (cell: number) => {
    const start = cubes.get(cell)
    if (start === undefined) return []
    const run: number[] = []
    for (let index = start; index < entries.length && Math.floor(entries[index] / span) === cell; index++) run.push(entries[index] % span)
    return run
  }
  // Each cube against itself and the 13 neighbours after it, so each touching pair of cubes is seen once.
  const offsets: number[] = []
  for (let dz = -1; dz <= 1; dz++) {
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        const offset = (dz * size[1] + dy) * size[0] + dx
        if (offset > 0) offsets.push(offset)
      }
    }
  }
  for (const cell of cubes.keys()) {
    const here = runOf(cell)
    for (let i = 0; i < here.length; i++) for (let j = i + 1; j < here.length; j++) add(here[i], here[j])
    for (const offset of offsets) {
      const there = cubes.has(cell + offset) ? runOf(cell + offset) : undefined
      if (there) for (const a of here) for (const b of there) add(a, b)
    }
  }
  const result = new Uint32Array(pairs.size * 2)
  let index = 0
  for (const pair of pairs) {
    result[index++] = Math.floor(pair / span)
    result[index++] = pair % span
  }
  return result
}

/** A color in OKLab, where distances follow how different colors look. */
export function oklab(rgb: readonly number[]) {
  const [r, g, b] = rgb.map(value => {
    const c = value / 255
    return c > 0.04045 ? Math.pow((c + 0.055) / 1.055, 2.4) : c / 12.92
  })
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b)
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b)
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b)
  return [
    0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717530 * m - 0.8086757660 * s,
  ]
}

function distance(a: readonly number[], b: readonly number[]) {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2])
}

/** An sRGB color from OKLCH, with the chroma lowered until it fits. */
function fromOklch(lightness: number, chroma: number, hue: number) {
  for (let c = chroma; ; c -= 0.005) {
    const a = c * Math.cos(hue)
    const b = c * Math.sin(hue)
    const l = Math.pow(lightness + 0.3963377774 * a + 0.2158037573 * b, 3)
    const m = Math.pow(lightness - 0.1055613458 * a - 0.0638541728 * b, 3)
    const s = Math.pow(lightness - 0.0894841775 * a - 1.2914855480 * b, 3)
    const linear = [
      4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
      -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
      -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s,
    ]
    if (linear.every(value => value >= -1e-9 && value <= 1 + 1e-9) || c < 0.01) {
      return linear.map(value => {
        const v = Math.min(Math.max(value, 0), 1)
        return Math.round(255 * (v <= 0.0031308 ? 12.92 * v : 1.055 * Math.pow(v, 1 / 2.4) - 0.055))
      })
    }
  }
}

/**
 * The colors an instance can take instead of its own: those of the labels 0 to 19, then 60 more
 * spread around the hue circle by the golden angle, in three lightnesses.
 */
export const CANDIDATES: number[][] = [
  ...Array.from({ length: 20 }, (_, label) => instanceColor(String(label))),
  ...Array.from({ length: 60 }, (_, index) => {
    const n = index + 20
    return fromOklch([0.74, 0.63, 0.84][n % 3], 0.15, 2 * Math.PI * ((n * 0.6180339887498949) % 1))
  }),
]
const CANDIDATE_LAB = CANDIDATES.map(oklab)

/**
 * New colors for the groups whose color is hard to tell from that of a group they touch: going
 * through the groups from the highest down, so that a group just made by a split changes rather
 * than the instance it came from, each one that clashes with a touching group takes the candidate
 * farthest from all the groups it touches. The others keep theirs, so colors only change where
 * two touching instances would look alike, and running it again changes nothing.
 */
export function distinctColors(colors: ReadonlyMap<number, readonly number[]>, pairs: ArrayLike<number>, clash = CLASH) {
  const touching = new Map<number, number[]>()
  for (let index = 0; index + 1 < pairs.length; index += 2) {
    const [a, b] = [pairs[index], pairs[index + 1]]
    if (!colors.has(a) || !colors.has(b)) continue
    touching.set(a, [...touching.get(a) ?? [], b])
    touching.set(b, [...touching.get(b) ?? [], a])
  }
  const lab = new Map<number, number[]>()
  for (const group of touching.keys()) lab.set(group, oklab(colors.get(group)!))
  const changed = new Map<number, number[]>()
  for (const group of [...touching.keys()].sort((a, b) => b - a)) {
    const others = touching.get(group)!.map(other => lab.get(other)!)
    const own = lab.get(group)!
    if (others.every(other => distance(own, other) >= clash)) continue
    let best = -1
    let bestDistance = -1
    CANDIDATE_LAB.forEach((candidate, index) => {
      const nearest = Math.min(...others.map(other => distance(candidate, other)))
      if (nearest > bestDistance) {
        best = index
        bestDistance = nearest
      }
    })
    if (bestDistance <= Math.min(...others.map(other => distance(own, other)))) continue
    lab.set(group, CANDIDATE_LAB[best])
    changed.set(group, [...CANDIDATES[best]])
  }
  return changed
}
