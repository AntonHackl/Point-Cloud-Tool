import type { Assignment } from './api-types/Assignment'
import type { CommitInfo } from './api-types/CommitInfo'
import type { HistoryInfo } from './api-types/HistoryInfo'
import type { EditRequest } from './edit-sync'
import type { InstanceEdits, LabelChange } from './instance-edits'
import { forEachPoint, packPointChange } from './point-history'

/** What a commit or a step did to one field. */
export type FieldChange = LabelChange & { field: number }

/** A commit, with its changes once the viewer has them. */
/** A commit; `at` is when this viewer made it (see `tick`), for commits made since the plot opened. */
export type Commit = CommitInfo & { changes?: FieldChange[]; at?: number }

/**
 * The plot's commits, across all fields, as on the server. The first `head` are
 * applied; the rest can be redone. Commits made in this viewer keep their changes;
 * older ones get them from the server when they are undone or redone.
 */
export class History {
  private list: Commit[] = []
  private applied = 0

  reset(info: HistoryInfo) {
    this.list = info.commits.map(commit => ({ ...commit }))
    this.applied = info.head
  }

  /** The commits, oldest first. */
  get commits(): readonly Commit[] { return this.list }
  /** How many commits are applied. */
  get head() { return this.applied }
  get undoTarget(): Commit | undefined { return this.list[this.applied - 1] }
  get redoTarget(): Commit | undefined { return this.list[this.applied] }

  /** Adds a commit after the applied ones. Commits that could be redone are dropped. */
  add(commit: Commit) {
    this.list.length = this.applied
    this.list.push(commit)
    this.applied = this.list.length
  }

  /** Records that the undo or redo target was undone or redone. */
  step(direction: 'undo' | 'redo') {
    const target = direction === 'undo' ? this.undoTarget : this.redoTarget
    if (!target) throw Error('There is nothing to ' + direction + '.')
    this.applied += direction === 'undo' ? -1 : 1
  }
}

/**
 * The changes of one edit, such as a move or a split. Tools change labels only
 * through an edit, so they need no undo of their own: it applies each change right
 * away, records what it did, and builds the request for the server.
 */
export class Edit {
  readonly changes: FieldChange[] = []
  private readonly assignments: Assignment[] = []
  private readonly points: Uint32Array[] = []

  /** Moves points of a field to a group it has. Returns how many points changed. */
  assign(field: number, labels: InstanceEdits, points: Uint32Array, group: number) {
    const label = labels.instances.get(group)?.label
    if (group !== 0 && label === undefined) throw Error('The field has no group ' + group + '.')
    const to = label === undefined ? 'unassigned' : { label }
    return this.record(field, to, points, labels.move(points, group))
  }

  /** Moves points of a field to a new group with this label. Returns the group and how many points changed. */
  split(field: number, labels: InstanceEdits, points: Uint32Array, label: string) {
    const { group, change } = labels.split(points, label)
    return { group, count: this.record(field, { label }, points, change) }
  }

  /** Keeps a change. The server leaves out points that already have the label, as the viewer did. */
  private record(field: number, to: Assignment['to'], points: Uint32Array, change: LabelChange | undefined) {
    if (!change) return 0
    this.changes.push({ ...change, field })
    this.assignments.push({ field, to, count: points.length })
    this.points.push(points)
    return change.count
  }

  get empty() { return this.changes.length === 0 }

  /** How many point labels the edit changes. */
  get count() { return this.changes.reduce((sum, change) => sum + change.count, 0) }

  /** The request that adds the edit to the open transaction on the server. */
  request(message: string): EditRequest {
    const points = new Uint32Array(this.points.reduce((sum, part) => sum + part.length, 0))
    let offset = 0
    for (const part of this.points) {
      points.set(part, offset)
      offset += part.length
    }
    return { kind: 'step', message, changes: this.assignments, points }
  }
}

/**
 * What reverting a commit does to the labels as they are now: each point it changed
 * goes back to its group before it, unless a later edit changed the point again; such
 * points keep their newer labels, even when a later commit gave them the label of the
 * reverted commit again. `groups` are the field's current groups, `later` the changes
 * of the applied commits after it. Returns the points per group they go back to,
 * sorted, and how many points go back and are kept.
 */
export function revertPlan(changes: readonly FieldChange[], groups: ArrayLike<number>, later: readonly (readonly FieldChange[])[] = []) {
  // One bit per point and field of the commit: whether a later commit changed it.
  const touched = new Map<number, Uint8Array>()
  for (const change of changes) {
    if (!touched.has(change.field)) touched.set(change.field, new Uint8Array((groups.length + 7) >>> 3))
  }
  for (const change of later.flat()) {
    const bits = touched.get(change.field)
    if (bits) forEachPoint(change, 'after', point => { bits[point >>> 3] |= 1 << (point & 7) })
  }
  const planned = new Map<number, number>()
  const kept = new Set<number>()
  // Changes later in the commit came after earlier ones, so they are taken back first.
  for (const change of [...changes].reverse()) {
    const bits = touched.get(change.field)!
    forEachPoint(change, 'before', (point, before) => {
      if (kept.has(point)) return
      const changedLater = (bits[point >>> 3] & (1 << (point & 7))) !== 0
      if (!changedLater && (planned.get(point) ?? groups[point]) === change.after) planned.set(point, before)
      else kept.add(point)
    })
  }
  const byGroup = new Map<number, number[]>()
  let reverted = 0
  for (const [point, group] of planned) {
    if (kept.has(point) || group === groups[point]) continue
    let points = byGroup.get(group)
    if (!points) byGroup.set(group, points = [])
    points.push(point)
    reverted++
  }
  const sorted = new Map([...byGroup].map(([group, points]) => [group, Uint32Array.from(points).sort()]))
  return { byGroup: sorted, reverted, kept: kept.size }
}

/** The fields of some changes, in order of their first change. */
export function fieldsOf(changes: readonly FieldChange[]) {
  return [...new Set(changes.map(change => change.field))]
}

/**
 * The net change of edits applied in order, as the server computes it on commit:
 * the points whose groups now differ from before the first edit, one change per
 * field and group after. A point changed and then changed back drops out.
 */
export function squash(edits: readonly (readonly FieldChange[])[], labels: (field: number) => InstanceEdits | undefined) {
  const first = new Map<number, Map<number, number>>()
  for (const changes of edits) {
    for (const change of changes) {
      let before = first.get(change.field)
      if (!before) first.set(change.field, before = new Map())
      const points = before
      forEachPoint(change, 'before', (point, group) => {
        if (!points.has(point)) points.set(point, group)
      })
    }
  }
  const result: FieldChange[] = []
  for (const [field, before] of first) {
    const groups = labels(field)?.groups
    if (!groups) throw Error('The labels of field ' + field + ' are not loaded.')
    const byGroup = new Map<number, { points: number[]; before: number[] }>()
    for (const point of [...before.keys()].sort((a, b) => a - b)) {
      const after = groups[point]
      const previous = before.get(point)!
      if (after === previous) continue
      let entry = byGroup.get(after)
      if (!entry) byGroup.set(after, entry = { points: [], before: [] })
      entry.points.push(point)
      entry.before.push(previous)
    }
    for (const after of [...byGroup.keys()].sort((a, b) => a - b)) {
      const entry = byGroup.get(after)!
      const affected = new Set(entry.before)
      affected.add(after)
      const change = packPointChange(Uint32Array.from(entry.points), Uint32Array.from(entry.before), after)
      result.push({ ...change, affected, field })
    }
  }
  return result
}

/**
 * Reads the changes of a commit or step as `GET …/commits/{id}` sends them: a change
 * count, then per change its field, group after, point count, the points, and their
 * groups before.
 */
export function decodeCommit(bytes: ArrayBuffer): FieldChange[] {
  const words = new Uint32Array(bytes)
  const changes: FieldChange[] = []
  let offset = 1
  for (let index = 0; index < words[0]; index++) {
    const [field, after, count] = words.subarray(offset, offset + 3)
    offset += 3
    const points = words.slice(offset, offset + count)
    const before = words.slice(offset + count, offset + 2 * count)
    offset += 2 * count
    if (before.length !== count) throw Error('The server sent an incomplete commit.')
    const affected = new Set(before)
    affected.add(after)
    changes.push({ ...packPointChange(points, before, after), affected, field })
  }
  if (offset !== words.length) throw Error('The server sent a commit the viewer cannot read.')
  return changes
}
