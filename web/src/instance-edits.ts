import { applyPointChange, packPointChange, type PointChange } from './point-history'

type Instance = { label: string; representative?: number; color?: number[] }
type TreeChange = PointChange & { affected: Set<number> }

function instanceColor(label: string) {
  let hash = BigInt.asUintN(64, BigInt(label) + 0x9e3779b97f4a7c15n)
  hash = BigInt.asUintN(64, (hash ^ hash >> 30n) * 0xbf58476d1ce4e5b9n)
  hash = BigInt.asUintN(64, (hash ^ hash >> 27n) * 0x94d049bb133111ebn)
  hash ^= hash >> 31n
  return [0n, 8n, 16n].map(shift => 70 + Number(hash >> shift & 255n) % 171)
}

export class InstanceEdits {
  readonly instances = new Map<number, Instance>()
  private original?: Uint32Array
  private readonly undoStack: TreeChange[] = []
  private readonly redoStack: TreeChange[] = []
  affectedGroups: ReadonlySet<number> = new Set()
  private highestGroup?: number
  private unassignedLabel?: string
  lastSplitLabel?: string

  constructor(readonly groups: Uint32Array) {}

  get canUndo() { return this.undoStack.length > 0 }
  get canRedo() { return this.redoStack.length > 0 }
  get hasChanges() {
    const original = this.original
    return !!original && this.canUndo && this.groups.some((group, index) => group !== original[index])
  }

  count(group: number) {
    let count = 0
    for (const value of this.groups) if (value === group) count++
    return count
  }

  split(selection: Uint32Array, label: string) {
    if (this.highestGroup === undefined) {
      this.highestGroup = 0
      for (const group of this.original ?? this.groups) {
        if (group > this.highestGroup) this.highestGroup = group
      }
    }
    if (this.highestGroup === 0xffff_ffff) throw Error('This plot has no free tree groups.')
    const group = this.highestGroup + 1
    const count = this.move(selection, group)
    if (count) {
      this.highestGroup = group
      this.lastSplitLabel = label
      this.instances.set(group, { label, color: instanceColor(label) })
    }
    return { group, count }
  }

  unassign(selection: Uint32Array, label: string) {
    const count = this.move(selection, 0)
    if (count) this.unassignedLabel = label
    return count
  }

  move(selection: Uint32Array, destination: number) {
    let points = selection.filter(point => this.groups[point] !== destination)
    if (!points.length) return 0
    if (points.some((point, index) => index > 0 && point <= points[index - 1])) {
      points.sort()
      points = points.filter((point, index) => index === 0 || point !== points[index - 1])
    }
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

  exportAssignments() {
    if (!this.original || !this.canUndo) return
    let count = 0
    let literal = false
    for (let point = 0; point < this.groups.length; point++) {
      const group = this.groups[point]
      if (group === this.original[point]) continue
      count++
      if (this.instances.get(group)?.representative === undefined) literal = true
    }
    if (!count) return
    const width = literal ? 12 : 8
    const buffer = new ArrayBuffer(width * count)
    const bytes = new DataView(buffer)
    let offset = 0
    for (let point = 0; point < this.groups.length; point++) {
      const group = this.groups[point]
      if (group === this.original[point]) continue
      bytes.setUint32(offset, point, true)
      const instance = this.instances.get(group)
      if (literal) {
        const label = group === 0 ? this.unassignedLabel! : instance!.label
        bytes.setBigUint64(offset + 4, BigInt.asUintN(64, BigInt(label)), true)
      } else {
        bytes.setUint32(offset + 4, instance!.representative!, true)
      }
      offset += width
    }
    return { buffer, literal }
  }

  colors(source: Uint8Array) {
    if (!this.original || !this.canUndo) return source
    const colors = source.slice()
    for (let point = 0; point < this.groups.length; point++) {
      const group = this.groups[point]
      if (group === this.original[point]) continue
      const instance = this.instances.get(group)
      const to = 3 * point
      if (group === 0) {
        colors[to] = 133
        colors[to + 1] = 144
        colors[to + 2] = 153
        continue
      }
      if (instance?.color) {
        colors.set(instance.color, to)
        continue
      }
      if (instance?.representative === undefined) continue
      const from = 3 * instance.representative
      colors[to] = source[from]
      colors[to + 1] = source[from + 1]
      colors[to + 2] = source[from + 2]
    }
    return colors
  }
}
