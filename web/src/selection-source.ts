/**
 * How the selection came about, for the source an edit records (`EditSource` in the
 * edit log). Each step keeps the points it added to and removed from the selection, so
 * every selected point traces back to the step that took it. Taking the steps in order
 * from nothing, as (selection − removed) ∪ added, always gives the selection: whatever
 * changed it without a tool becomes an `other` step.
 */
import type { EditSource } from './api-types/EditSource'
import type { EditTool } from './api-types/EditTool'
import type { SelectionContext } from './api-types/SelectionContext'
import type { SelectionMode } from './api-types/SelectionMode'
import type { SelectionStep } from './api-types/SelectionStep'

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never

/** A step as its tool describes it; the tracker counts its points and when it ended. */
export type StepDraft = DistributiveOmit<SelectionStep, 'added' | 'removed' | 'end'> & { end?: number }

/** A step with the points it added to and removed from the selection, sorted. */
export type TrackedStep = { readonly step: SelectionStep; readonly added: Uint32Array; readonly removed: Uint32Array }

/** The steps that built a selection, oldest first. Never changed in place, so views can keep them. */
export type SelectionSteps = readonly TrackedStep[]

/** What every operation's source carries. */
export type SourceBase = Pick<EditSource, 'v' | 'at' | 'session' | 'annotator'>

const NONE: Uint32Array = new Uint32Array(0)

export function sameSelection(a: Uint32Array, b: Uint32Array) {
  if (a.length !== b.length) return false
  for (let index = 0; index < a.length; index++) if (a[index] !== b[index]) return false
  return true
}

/** The points of sorted `a` that sorted `b` lacks. */
export function without(a: Uint32Array, b: Uint32Array) {
  if (!b.length) return a
  const out = new Uint32Array(a.length)
  let count = 0
  let j = 0
  for (const value of a) {
    while (j < b.length && b[j] < value) j++
    if (j >= b.length || b[j] !== value) out[count++] = value
  }
  return count === a.length ? a : out.slice(0, count)
}

/** The points of sorted `a` and `b`, sorted and without repeats. */
export function union(a: Uint32Array, b: Uint32Array) {
  if (!b.length) return a
  if (!a.length) return b
  const out = new Uint32Array(a.length + b.length)
  let count = 0
  let i = 0
  let j = 0
  while (i < a.length || j < b.length) {
    if (j >= b.length || (i < a.length && a[i] < b[j])) out[count++] = a[i++]
    else if (i >= a.length || b[j] < a[i]) out[count++] = b[j++]
    else {
      out[count++] = a[i++]
      j++
    }
  }
  return out.slice(0, count)
}

/** The selection the steps give, taken in order from nothing. */
export function replay(steps: SelectionSteps) {
  let selection: Uint32Array = NONE
  for (const { added, removed } of steps) selection = union(without(selection, removed), added)
  return selection
}

/** A step for a change of the selection from `before` to `after`. */
function tracked(draft: StepDraft, before: Uint32Array, after: Uint32Array, now: number): TrackedStep {
  const added = without(after, before)
  const removed = without(before, after)
  const step = { ...draft, end: draft.end ?? now, added: added.length, removed: removed.length } as SelectionStep
  return { step, added, removed }
}

/**
 * The steps, and an `other` step for what they don't explain, so that they give
 * `selection`. An empty selection needs no steps.
 */
export function completed(steps: SelectionSteps, selection: Uint32Array, now = Date.now(), reason?: string): SelectionSteps {
  if (!selection.length) return []
  const known = replay(steps)
  if (sameSelection(known, selection)) return steps
  const mode: SelectionMode = !known.length ? 'replace' : without(selection, known).length ? 'add' : 'subtract'
  const draft: StepDraft = { kind: 'other', mode, start: now, ...(reason ? { reason } : {}) }
  return [...steps, tracked(draft, known, selection, now)]
}

/** One step that selects `points` from nothing, such as the instance Merge takes. */
export function single(draft: StepDraft, points: Uint32Array, now = Date.now()): SelectionSteps {
  return points.length ? [tracked(draft, NONE, points, now)] : []
}

/** Follows the selection as tools change it. */
export class SelectionTracker {
  private list: SelectionSteps = []
  /** The selection the steps give. */
  private known: Uint32Array = NONE

  get steps() { return this.list }

  /**
   * Records a tool's change of the selection from `before` to `after`. A step that
   * replaces the selection, or starts from nothing, starts the steps over.
   */
  record(before: Uint32Array, after: Uint32Array, draft: StepDraft, now = Date.now()) {
    this.explain(before, now)
    const base = draft.mode === 'replace' || !before.length ? NONE : before
    if (base === NONE) this.list = []
    if (!after.length) {
      this.clear()
      return this.list
    }
    const step = tracked(draft, base, after, now)
    if (!step.added.length && !step.removed.length && this.list.length) return this.list
    this.list = [...this.list, step]
    this.known = after
    return this.list
  }

  /** The steps that give `selection`, after adding an `other` step for what they don't explain. */
  explain(selection: Uint32Array, now = Date.now(), reason?: string) {
    if (!selection.length) {
      this.clear()
      return this.list
    }
    if (sameSelection(selection, this.known)) return this.list
    this.list = completed(this.list, selection, now, reason)
    this.known = selection
    return this.list
  }

  /** Brings back the steps of a restored selection; `selection` is what the view selects now. */
  restore(steps: SelectionSteps, selection: Uint32Array, now = Date.now()) {
    this.list = steps
    this.known = replay(steps)
    return this.explain(selection, now, 'restored')
  }

  clear() {
    this.list = []
    this.known = NONE
  }
}

/** The points of the steps as the points part holds them: per step, the added, then the removed. */
export function stepPoints(steps: SelectionSteps) {
  const points = new Uint32Array(steps.reduce((sum, { added, removed }) => sum + added.length + removed.length, 0))
  let offset = 0
  for (const { added, removed } of steps) {
    points.set(added, offset)
    offset += added.length
    points.set(removed, offset)
    offset += removed.length
  }
  return points
}

/** The source of an edit made with `selected`, and the points that follow its assignments'. */
export function editSource(
  base: SourceBase, tool: EditTool, selected: Uint32Array, steps: SelectionSteps, context?: SelectionContext,
): { source: EditSource; points: Uint32Array } {
  const complete = completed(steps, selected, base.at)
  return {
    source: { ...base, tool, selected: selected.length, steps: complete.map(({ step }) => step), ...(context ? { context } : {}) },
    points: stepPoints(complete),
  }
}
