import { applyPointChange, packPointChange, type PointChange } from './point-history'

type Instance = { label: string; color?: number[] }

/** What one edit did to one field's groups, and which groups it touched. */
export type LabelChange = PointChange & { affected: ReadonlySet<number> }

/** Colors of the labels 0 to 19, as the server gives them (`LABEL_PALETTE` in `src/cloud.rs`). */
const LABEL_PALETTE = [
  [78, 121, 167],
  [242, 142, 43],
  [89, 161, 79],
  [225, 87, 89],
  [237, 201, 72],
  [176, 122, 161],
  [118, 183, 178],
  [156, 117, 95],
  [160, 203, 232],
  [140, 209, 125],
  [255, 190, 125],
  [182, 153, 45],
  [73, 152, 148],
  [212, 166, 200],
  [120, 110, 230],
  [190, 80, 40],
  [40, 190, 120],
  [210, 180, 140],
  [0, 150, 200],
  [160, 60, 160],
]

/** The color the server uses for a label with this integer value. */
export function instanceColor(label: string) {
  const small = /^\d+$/.test(label) ? LABEL_PALETTE[Number(label)] : undefined
  if (small) return [...small]
  let hash = BigInt.asUintN(64, BigInt(label) + 0x9e3779b97f4a7c15n)
  hash = BigInt.asUintN(64, (hash ^ hash >> 30n) * 0xbf58476d1ce4e5b9n)
  hash = BigInt.asUintN(64, (hash ^ hash >> 27n) * 0x94d049bb133111ebn)
  hash ^= hash >> 31n
  return [0n, 8n, 16n].map(shift => 70 + Number(hash >> shift & 255n) % 171)
}

/**
 * The current labels of one field in the viewer: a group per point and the label
 * of each group. Group numbers match the server's. Edits go through an
 * `Edit`, and moves through the history through `Editing`.
 */
export class InstanceEdits {
  readonly instances = new Map<number, Instance>()
  private highestGroup?: number

  constructor(readonly groups: Uint32Array) {}

  count(group: number) {
    let count = 0
    for (const value of this.groups) if (value === group) count++
    return count
  }

  private nextGroup() {
    if (this.highestGroup === undefined) {
      this.highestGroup = 0
      for (const group of this.instances.keys()) this.highestGroup = Math.max(this.highestGroup, group)
      for (const group of this.groups) {
        if (group > this.highestGroup) this.highestGroup = group
      }
    }
    if (this.highestGroup === 0xffff_ffff) throw Error('This plot has no free instance groups.')
    return this.highestGroup + 1
  }

  /** Moves the points to a new group with this label, as the server does for a label it doesn't have yet. */
  split(selection: Uint32Array, label: string) {
    const group = this.nextGroup()
    const change = this.move(selection, group)
    if (change) {
      this.highestGroup = group
      this.instances.set(group, { label, color: instanceColor(label) })
    }
    return { group, change }
  }

  /**
   * Moves the points to a group. `selection` must be sorted and unique, as the server
   * requires. Points already in the group are left out; returns undefined when none move.
   */
  move(selection: Uint32Array, destination: number): LabelChange | undefined {
    const points = selection.filter(point => this.groups[point] !== destination)
    if (!points.length) return undefined
    const previous = points.map(point => this.groups[point])
    const affected = new Set(previous)
    affected.add(destination)
    for (const point of points) this.groups[point] = destination
    return { ...packPointChange(points, previous, destination), affected }
  }

  /** Puts the points of a change back to their groups before it, or again after it. */
  apply(change: PointChange, direction: 'before' | 'after') {
    applyPointChange(this.groups, change, direction)
  }
}
