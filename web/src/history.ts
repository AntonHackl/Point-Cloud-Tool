import type { Assignment } from './api-types/Assignment'
import type { CommitInfo } from './api-types/CommitInfo'
import type { HistoryInfo } from './api-types/HistoryInfo'
import type { EditRequest } from './edit-sync'
import type { InstanceEdits, LabelChange } from './instance-edits'
import { packPointChange } from './point-history'

/** What a commit did to one field. */
export type FieldChange = LabelChange & { field: number }

/** A commit, with its changes once the viewer has them. */
export type Commit = CommitInfo & { changes?: FieldChange[] }

/**
 * The plot's commits, across all fields, as on the server. The first `head` are
 * applied; the rest can be redone. Commits made in this viewer keep their changes;
 * older ones get them from the server when they are undone or redone.
 */
export class History {
  private commits: Commit[] = []
  private head = 0

  reset(info: HistoryInfo) {
    this.commits = info.commits.map(commit => ({ ...commit }))
    this.head = info.head
  }

  get undoTarget(): Commit | undefined { return this.commits[this.head - 1] }
  get redoTarget(): Commit | undefined { return this.commits[this.head] }

  /** Adds a commit after the applied ones. Commits that could be redone are dropped. */
  add(commit: Commit) {
    this.commits.length = this.head
    this.commits.push(commit)
    this.head = this.commits.length
  }

  /** Records that the undo or redo target was undone or redone. */
  step(direction: 'undo' | 'redo') {
    const target = direction === 'undo' ? this.undoTarget : this.redoTarget
    if (!target) throw Error('There is nothing to ' + direction + '.')
    this.head += direction === 'undo' ? -1 : 1
  }
}

/**
 * Changes made together, which become one commit. Tools change labels only through
 * a transaction, so they need no undo of their own: it records what each change
 * did, applies it right away, and builds the request for the server.
 */
export class Transaction {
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

  /** Keeps a change for the commit. The server leaves out points that already have the label, as the viewer did. */
  private record(field: number, to: Assignment['to'], points: Uint32Array, change: LabelChange | undefined) {
    if (!change) return 0
    this.changes.push({ ...change, field })
    this.assignments.push({ field, to, count: points.length })
    this.points.push(points)
    return change.count
  }

  get empty() { return this.changes.length === 0 }

  /** How many point labels the transaction changes. */
  get count() { return this.changes.reduce((sum, change) => sum + change.count, 0) }

  /** The fields it changes, in order of the first change. */
  get fields() { return [...new Set(this.changes.map(change => change.field))] }

  /** The commit request for the server. */
  request(message: string): EditRequest {
    const points = new Uint32Array(this.points.reduce((sum, part) => sum + part.length, 0))
    let offset = 0
    for (const part of this.points) {
      points.set(part, offset)
      offset += part.length
    }
    return { kind: 'commit', message, changes: this.assignments, points }
  }
}

/**
 * Reads the changes of a commit as `GET …/commits/{id}` sends them: a change count,
 * then per change its field, group after, point count, the points, and their groups before.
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
