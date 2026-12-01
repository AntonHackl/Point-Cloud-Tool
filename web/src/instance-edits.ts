import { applyPointChange, packPointChange, type PointChange } from './point-history'

type Instance = { label: string; color?: number[] }
type TreeChange = PointChange & { affected: Set<number> }

/** The color the server uses for a label with this integer value. */
export function instanceColor(label: string) {
  let hash = BigInt.asUintN(64, BigInt(label) + 0x9e3779b97f4a7c15n)
  hash = BigInt.asUintN(64, (hash ^ hash >> 30n) * 0xbf58476d1ce4e5b9n)
  hash = BigInt.asUintN(64, (hash ^ hash >> 27n) * 0x94d049bb133111ebn)
  hash ^= hash >> 31n
  return [0n, 8n, 16n].map(shift => 70 + Number(hash >> shift & 255n) % 171)
}

/**
 * The labels of one field in the viewer, with undo and redo for this session.
 * The server keeps its own copy and history; the viewer sends it every change.
 */
export class InstanceEdits {
  readonly instances = new Map<number, Instance>()
  private original?: Uint32Array
  private readonly undoStack: TreeChange[] = []
  private readonly redoStack: TreeChange[] = []
  affectedGroups: ReadonlySet<number> = new Set()
  private highestGroup?: number

  constructor(readonly groups: Uint32Array) {}

  get canUndo() { return this.undoStack.length > 0 }
  get canRedo() { return this.redoStack.length > 0 }

  count(group: number) {
    let count = 0
    for (const value of this.groups) if (value === group) count++
    return count
  }

  private nextGroup() {
    if (this.highestGroup === undefined) {
      this.highestGroup = 0
      for (const group of this.instances.keys()) this.highestGroup = Math.max(this.highestGroup, group)
      for (const group of this.original ?? this.groups) {
        if (group > this.highestGroup) this.highestGroup = group
      }
    }
    if (this.highestGroup === 0xffff_ffff) throw Error('This plot has no free instance groups.')
    return this.highestGroup + 1
  }

  split(selection: Uint32Array, label: string) {
    const group = this.nextGroup()
    const count = this.move(selection, group)
    if (count) {
      this.highestGroup = group
      this.instances.set(group, { label, color: instanceColor(label) })
    }
    return { group, count }
  }

  unassign(selection: Uint32Array) {
    return this.move(selection, 0)
  }

  /** Moves the points to a group. `selection` must be sorted and unique, as the server requires. */
  move(selection: Uint32Array, destination: number) {
    const points = selection.filter(point => this.groups[point] !== destination)
    if (!points.length) return 0
    this.original ??= this.groups.slice()
    const previous = points.map(point => this.groups[point])
    const affected = new Set(previous)
    affected.add(destination)
    const move = { ...packPointChange(points, previous, destination), affected }
    for (const point of points) this.groups[point] = destination
    this.undoStack.push(move)
    this.redoStack.length = 0
    this.affectedGroups = affected
    return points.length
  }

  undo() {
    const move = this.undoStack.pop()
    if (!move) return 0
    applyPointChange(this.groups, move, 'before')
    this.affectedGroups = move.affected
    this.redoStack.push(move)
    return move.count
  }

  redo() {
    const move = this.redoStack.pop()
    if (!move) return 0
    applyPointChange(this.groups, move, 'after')
    this.affectedGroups = move.affected
    this.undoStack.push(move)
    return move.count
  }

  /** Updates per-point colors loaded at the start of the session for the points changed since. */
  colors(source: Uint8Array) {
    if (!this.original || !this.canUndo) return source
    const colors = source.slice()
    for (let point = 0; point < this.groups.length; point++) {
      const group = this.groups[point]
      if (group === this.original[point]) continue
      const color = group === 0 ? [133, 144, 153] : this.instances.get(group)?.color
      if (color) colors.set(color, 3 * point)
    }
    return colors
  }
}
