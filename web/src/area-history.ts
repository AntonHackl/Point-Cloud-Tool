let clock = 0

/**
 * Counts up with every change the viewer records, in the area history and in
 * every field's edits, so Ctrl+Z can take back whichever came last.
 */
export function tick() {
  return ++clock
}

/**
 * A change of the area, the points being worked on while the rest of the plot is
 * context: sorted points, or undefined for the whole plot. The selection before
 * and after comes back with it, such as the points a cut took out.
 */
export type AreaChange = {
  message: string
  before?: Uint32Array
  after?: Uint32Array
  selection: { before: Uint32Array; after: Uint32Array }
  /** When it was made (see `tick`). */
  at: number
}

/** The most changes kept. */
const LIMIT = 100
/** The most point indices the kept changes hold together, 4 bytes each (256 MB). */
const POINT_BUDGET = 64_000_000

/** Point indices a change holds beyond the area before it, which the change before holds. */
function size(change: AreaChange) {
  return (change.after?.length ?? 0) + change.selection.before.length + change.selection.after.length
}

/**
 * Back and forward over changes of the area. The area belongs to the plot, not to
 * a field's edit, so this history is apart from the edits: commits leave it be, and
 * it starts empty when a plot opens.
 */
export class AreaHistory {
  private changes: AreaChange[] = []
  private cursor = 0

  reset() {
    this.changes = []
    this.cursor = 0
  }

  /** Records a change; the changes that could have been redone are dropped. */
  record(change: Omit<AreaChange, 'at'>) {
    this.changes.length = this.cursor
    this.changes.push({ ...change, at: tick() })
    let total = this.changes.reduce((sum, kept) => sum + size(kept), 0)
    // Drops the oldest changes, keeping at least the newest so Ctrl+Z can take it back.
    while (this.changes.length > 1 && (this.changes.length > LIMIT || total > POINT_BUDGET)) total -= size(this.changes.shift()!)
    this.cursor = this.changes.length
  }

  get backTarget(): AreaChange | undefined { return this.changes[this.cursor - 1] }
  get forwardTarget(): AreaChange | undefined { return this.changes[this.cursor] }

  /** Takes back the latest change and returns it. */
  back() {
    const change = this.backTarget
    if (change) this.cursor--
    return change
  }

  /** Makes the next change again and returns it. */
  forward() {
    const change = this.forwardTarget
    if (change) this.cursor++
    return change
  }
}

/**
 * Whether Ctrl+Z (`undo`) or Ctrl+Y (`redo`) moves over change `a` rather than `b`
 * of another history: undo takes back the change made last, redo makes again the one
 * made first, so they mirror each other. Changes without a time were made before the
 * plot opened, earlier than any other.
 */
export function movesFirst(direction: 'undo' | 'redo', a: { at?: number } | undefined, b: { at?: number } | undefined) {
  if (!a || !b) return !!a
  return direction === 'undo' ? (a.at ?? 0) > (b.at ?? 0) : (a.at ?? 0) < (b.at ?? 0)
}
