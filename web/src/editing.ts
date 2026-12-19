import type { EditSource } from './api-types/EditSource'
import type { EditTool } from './api-types/EditTool'
import type { HistoryInfo } from './api-types/HistoryInfo'
import type { EditRequest } from './edit-sync'
import { decodeCommit, fieldsOf, History, squash, type Commit, type Edit, type FieldChange } from './history'
import type { InstanceEdits } from './instance-edits'
import { forEachPoint } from './point-history'
import { tick } from './area-history'

/** The kind of edit a step made, for the transaction's summary and the edit's source. */
export type { EditTool }

/** The selected points, sorted. */
export type View = { selection: Uint32Array }

/** How an edit's selection came about, and the points of its steps (see `selection-source.ts`). */
export type EditOrigin = { source: EditSource; points: Uint32Array }

/**
 * One step of the open transaction. An edit step changed labels and is stored on the
 * server; a view step changed only the selection and lives in the viewer. `view` is
 * the view after the step, and `at` when it was taken (see `tick`); steps from before
 * the plot opened have none.
 */
export type Step =
  | { kind: 'edit'; id: number; message: string; tool?: EditTool; points: number; changes?: FieldChange[]; view: View; at?: number }
  | { kind: 'view'; message: string; view: View; at?: number }

/** What a move through the history changed, for the view to show. */
export type Moved = {
  changes: FieldChange[]
  /** The selection to restore, if the move restores it. */
  view?: View
  message: string
}

/** What `Editing` needs from the viewer. */
export type EditingHost = {
  /** Queues an edit for the server and returns its `seq`. */
  push(edit: EditRequest): number
  /** Resolves true once every queued edit is stored. */
  flush(): Promise<boolean>
  /** The changes of a commit or step, as `GET …/commits/{id}` sends them. */
  fetchCommit(id: number): Promise<ArrayBuffer>
  /** The labels of a field, if loaded. */
  labels(field: number): InstanceEdits | undefined
  /** Loads the labels of a field from the server. */
  loadField(field: number): Promise<void>
  /** Called when `busy` changes. */
  changed(): void
}

/** The viewer's labels and the server's differ, so the plot must be reloaded. */
export class OutOfSync extends Error {}

type OpenTransaction = {
  steps: Step[]
  /** How many steps are applied. */
  cursor: number
  /** The view before the first step. */
  start: View
  /** Whether the server has the transaction: an edit step was sent. */
  server: boolean
}

const NONE = new Uint32Array(0)

/** The points that changes touch, sorted and without repeats. */
export function pointsOf(changes: readonly FieldChange[]) {
  const all = new Uint32Array(changes.reduce((sum, change) => sum + change.count, 0))
  let count = 0
  for (const change of changes) forEachPoint(change, 'after', point => { all[count++] = point })
  all.sort()
  let unique = 0
  for (let i = 0; i < all.length; i++) if (!i || all[i] !== all[i - 1]) all[unique++] = all[i]
  return all.slice(0, unique)
}
/** The whole cloud with nothing selected. */
export const PLAIN: View = { selection: NONE }
const counts = new Intl.NumberFormat()
const TOOL_NAMES: Record<EditTool, [string, string]> = {
  class: ['class change', 'class changes'],
  move: ['move', 'moves'],
  split: ['new instance', 'new instances'],
  unassign: ['unassign', 'unassigns'],
  merge: ['merge', 'merges'],
  revert: ['revert', 'reverts'],
}

/**
 * The editing history of one field: commits, and the open transaction whose steps
 * become one commit. Each field has its own; switching fields leaves them be. Edits and selection changes open a transaction. Inside it,
 * back and forward move over steps and stop at its first step; undo and redo of
 * commits work only while no transaction is open.
 */
export class Editing {
  readonly history = new History()
  private open: OpenTransaction | undefined
  private working = false
  private summaryCache: { version: number; net?: number } | undefined
  private changedCache: { version: number; points: Uint32Array } | undefined
  /** The version whose missing step changes were fetched for the summary, so a failure isn't retried in a loop. */
  private summaryFetched = -1
  private version = 0

  constructor(private readonly host: EditingHost, readonly field: number) {}

  /** Starts over with the field's history from the server; none for a field without one. */
  reset(info?: HistoryInfo) {
    info ??= { field: this.field, head: 0, commits: [], transaction: null }
    this.history.reset(info)
    this.open = info.transaction ? {
      steps: info.transaction.steps.map(step => ({ kind: 'edit', id: step.id, message: step.message, points: step.points, view: PLAIN })),
      cursor: info.transaction.cursor,
      start: PLAIN,
      server: true,
    } : undefined
    this.working = false
    this.changedState()
  }

  /** True while a move waits for the server; no other edit may start then. */
  get busy() { return this.working }

  /** Changes whenever the commits or the open transaction change, for views to know when to redraw. */
  get revision() { return this.version }

  /** True when applied steps of the open transaction changed labels. */
  get changesLabels() { return this.appliedEdits().length > 0 }

  /** The checkpoints committing the open transaction would drop: named commits that could be redone. */
  get droppedCheckpoints(): Commit[] {
    if (!this.open || !this.changesLabels) return []
    return this.history.commits.slice(this.history.head).filter(commit => commit.name)
  }

  /** The selection at the open transaction's cursor; undefined without one. */
  get view(): View | undefined {
    return this.open ? this.viewAt(this.open, this.open.cursor) : undefined
  }

  /** The open transaction's steps, oldest first, and how many are applied. */
  get transaction(): { readonly steps: readonly Step[]; readonly cursor: number } | undefined { return this.open }

  get backTarget(): Step | undefined { return this.open?.steps[this.open.cursor - 1] }
  get forwardTarget(): Step | undefined { return this.open?.steps[this.open.cursor] }
  /** The commit undo would take back; none while a transaction is open. */
  get undoTarget() { return this.open ? undefined : this.history.undoTarget }
  get redoTarget() { return this.open ? undefined : this.history.redoTarget }

  /**
   * Adds an edit as a step of the open transaction, opening one if needed. The
   * edit has already changed the labels. `previous` is the view before it, `view`
   * the one after it. `origin` says how its selection came about; its points follow
   * the edit's own.
   */
  edit(edit: Edit, message: string, tool: EditTool, previous: View, view: View = PLAIN, origin?: EditOrigin) {
    const request = edit.request(message)
    if (origin) {
      const points = new Uint32Array(request.points!.length + origin.points.length)
      points.set(request.points!)
      points.set(origin.points, request.points!.length)
      request.points = points
      request.source = origin.source
    }
    const id = this.send(request)
    this.add({ kind: 'edit', id, message, tool, points: edit.count, changes: edit.changes, view }, previous)
    this.open!.server = true
  }

  /** Adds a change of the selection as a step of the open transaction, opening one if needed. */
  select(view: View, previous: View, message: string) {
    this.add({ kind: 'view', message, view }, previous)
  }

  private add(step: Step, previous: View) {
    const open = this.open ??= { steps: [], cursor: 0, start: previous, server: false }
    open.steps.length = open.cursor
    open.steps.push({ ...step, at: tick() })
    open.cursor++
    this.changedState()
  }

  /** The view after `position` applied steps. */
  private viewAt(open: OpenTransaction, position: number) {
    return position ? open.steps[position - 1].view : open.start
  }

  private appliedEdits(open = this.open) {
    return (open?.steps.slice(0, open.cursor) ?? []).filter(step => step.kind === 'edit')
  }

  /** How many point labels the open transaction changes in all, once its changes are known. */
  netPoints() {
    if (this.summaryCache?.version !== this.version) {
      const edits = this.appliedEdits()
      let net: number | undefined
      if (edits.every(step => step.changes)) {
        try {
          net = squash(edits.map(step => step.changes!), field => this.host.labels(field))
            .reduce((sum, change) => sum + change.count, 0)
        } catch {
          net = undefined
        }
      }
      this.summaryCache = { version: this.version, net }
    }
    return this.summaryCache.net
  }

  /**
   * Fetches the changes of applied steps made before the plot opened, so `netPoints`
   * can count them, and calls the host's `changed` when they are in. Does nothing when
   * every change is known, or after an earlier try for the same transaction state.
   */
  loadSummary() {
    const missing = this.appliedEdits().filter(step => !step.changes)
    if (!missing.length || this.summaryFetched === this.version) return
    const version = this.summaryFetched = this.version
    void (async () => {
      try {
        for (const step of missing) step.changes ??= decodeCommit(await this.host.fetchCommit(step.id))
      } catch {
        // The summary goes without a point count.
        return
      }
      if (this.summaryCache?.version === version) this.summaryCache = undefined
      this.host.changed()
    })()
  }

  /**
   * The points whose labels the open transaction changes in all, sorted. A point
   * changed and changed back is left out. Fetches the changes of steps made before
   * the plot opened; undefined without a transaction or if another move started.
   */
  async changedPoints(): Promise<Uint32Array | undefined> {
    const open = this.open
    if (!open) return undefined
    const version = this.version
    if (this.changedCache?.version === version) return this.changedCache.points
    const edits = this.appliedEdits(open)
    if (!await this.ensure(edits) || this.version !== version) return undefined
    return this.knownChangedPoints()
  }

  /** The net changes of the open edit, if its steps and fields are already loaded. */
  knownChangedPoints(): Uint32Array | undefined {
    if (this.changedCache?.version === this.version) return this.changedCache.points
    const edits = this.appliedEdits()
    if (edits.some(step => !step.changes || step.changes.some(change => !this.host.labels(change.field)))) return undefined
    const points = pointsOf(squash(edits.map(step => step.changes!), field => this.host.labels(field)))
    this.changedCache = { version: this.version, points }
    return points
  }

  /** The points a commit or an edit step changed, fetched from the server if needed. */
  async pointsChangedBy(item: { id: number; changes?: FieldChange[] }) {
    item.changes ??= decodeCommit(await this.host.fetchCommit(item.id))
    return pointsOf(item.changes)
  }

  /** A commit message from the applied steps, such as "2 moves, 1 new instance · 4,210 points". */
  autoMessage() {
    const edits = this.appliedEdits()
    if (edits.length === 1) return edits[0].message
    if (!edits.length) return 'No changes'
    const byTool = new Map<string, number>()
    for (const step of edits) byTool.set(step.tool ?? '', (byTool.get(step.tool ?? '') ?? 0) + 1)
    const parts = [...byTool].map(([tool, count]) => {
      const [one, many] = tool ? TOOL_NAMES[tool as EditTool] : ['edit', 'edits']
      return count + ' ' + (count === 1 ? one : many)
    })
    const net = this.netPoints()
    return parts.join(', ') + (net === undefined ? '' : ' · ' + counts.format(net) + (net === 1 ? ' point' : ' points'))
  }

  /** Takes back the latest step of the open transaction. */
  back() { return this.move('back') }

  /** Applies the next step of the open transaction again. */
  forward() { return this.move('forward') }

  private async move(direction: 'back' | 'forward'): Promise<Moved | undefined> {
    const open = this.open
    const step = direction === 'back' ? this.backTarget : this.forwardTarget
    if (!open || !step || this.working) return undefined
    let changes: FieldChange[] = []
    if (step.kind === 'edit') {
      if (!await this.ensure([step]) || this.open !== open || step !== (direction === 'back' ? this.backTarget : this.forwardTarget)) {
        return undefined
      }
      changes = step.changes!
      this.apply(changes, direction === 'back' ? 'before' : 'after')
      this.send({ kind: direction, step: step.id })
    }
    open.cursor += direction === 'back' ? -1 : 1
    this.changedState()
    return { changes, view: this.viewAt(open, open.cursor), message: step.message }
  }

  /**
   * Commits the open transaction: its applied steps become one commit with their net
   * change. Returns the commit, or undefined when the transaction changed no labels.
   */
  async commit(message?: string): Promise<{ commit?: Commit } | undefined> {
    const open = this.open
    if (!open || this.working) return undefined
    const edits = this.appliedEdits(open)
    const text = message?.trim() || this.autoMessage()
    if (!open.server) {
      this.close()
      return {}
    }
    if (!await this.ensure(edits) || this.open !== open) return undefined
    const changes = squash(edits.map(step => step.changes!), field => this.host.labels(field))
    const id = this.send({ kind: 'commit', message: text })
    this.close()
    if (!changes.length) return {}
    const commit: Commit = {
      id, message: text, time: Date.now(), at: tick(), fields: fieldsOf(changes),
      points: changes.reduce((sum, change) => sum + change.count, 0), changes,
    }
    this.history.add(commit)
    this.changedState()
    return { commit }
  }

  /** Takes back every applied step of the open transaction and closes it. */
  async discard(): Promise<Moved | undefined> {
    const open = this.open
    if (!open || this.working) return undefined
    const edits = this.appliedEdits(open)
    if (!await this.ensure(edits) || this.open !== open) return undefined
    const changes = edits.flatMap(step => step.changes!)
    this.apply(changes, 'before')
    if (open.server) this.send({ kind: 'discard' })
    this.close()
    return { changes, view: PLAIN, message: 'Discarded the edit' }
  }

  private close() {
    this.open = undefined
    this.changedState()
  }

  /** Undoes or redoes a whole commit. Only while no transaction is open. */
  async undo(direction: 'undo' | 'redo'): Promise<Moved | undefined> {
    const target = direction === 'undo' ? this.undoTarget : this.redoTarget
    if (!target || this.working) return undefined
    if (!await this.ensure([target]) || target !== (direction === 'undo' ? this.undoTarget : this.redoTarget)) return undefined
    this.apply(target.changes!, direction === 'undo' ? 'before' : 'after')
    this.history.step(direction)
    this.send({ kind: direction, commit: target.id })
    this.changedState()
    return { changes: target.changes!, message: target.message }
  }

  /**
   * The changes of an applied commit and of the applied commits after it, oldest first,
   * fetched from the server if needed. Undefined if another move started meanwhile or
   * the commit isn't applied; throws `OutOfSync` if the viewer doesn't know their labels.
   */
  async changesSince(commit: Commit) {
    const index = this.history.commits.indexOf(commit)
    if (index < 0 || index >= this.history.head) return undefined
    const commits = this.history.commits.slice(index, this.history.head)
    if (!await this.ensure(commits)) return undefined
    return commits.map(item => item.changes!)
  }

  /** Names a commit as a checkpoint; an empty name removes the name. */
  name(commit: Commit, name: string) {
    const trimmed = name.trim()
    this.send({ kind: 'name', commit: commit.id, message: trimmed })
    commit.name = trimmed || undefined
    this.changedState()
  }

  /** Sends an edit for this field's history. */
  private send(edit: EditRequest) {
    return this.host.push({ ...edit, field: this.field })
  }

  /** Applies changes to the labels: in reverse order to put them back, in order to apply them again. */
  private apply(changes: readonly FieldChange[], direction: 'before' | 'after') {
    const ordered = direction === 'before' ? [...changes].reverse() : changes
    for (const change of ordered) this.host.labels(change.field)!.apply(change, direction)
  }

  /**
   * Makes sure the changes of commits or steps are in the viewer, with the labels of
   * their fields. Changes made before the plot opened come from the server. Returns
   * false if another move started meanwhile; throws if the server can't be reached.
   */
  private async ensure(items: readonly { id: number; changes?: FieldChange[] }[]) {
    const unloaded = () => items.some(item => item.changes!.some(change => !this.host.labels(change.field)))
    if (items.some(item => !item.changes) || unloaded()) {
      if (this.working) return false
      this.working = true
      this.host.changed()
      try {
        for (const item of items) item.changes ??= decodeCommit(await this.host.fetchCommit(item.id))
        for (const field of new Set(items.flatMap(item => item.changes!.map(change => change.field)))) {
          if (this.host.labels(field)) continue
          // The server's labels must include every earlier edit before the viewer takes them over.
          if (!await this.host.flush()) throw Error('Earlier edits are not stored on the server yet. Try again in a moment.')
          await this.host.loadField(field)
        }
      } finally {
        this.working = false
        this.host.changed()
      }
      if (unloaded()) return false
    }
    for (const item of items) {
      for (const change of item.changes!) {
        const labels = this.host.labels(change.field)!
        if ([...change.affected].some(group => group !== 0 && !labels.instances.has(group))) {
          throw new OutOfSync('The viewer did not know a label of this edit.')
        }
      }
    }
    return true
  }

  private changedState() {
    this.version++
  }
}

