import type { EditOperation } from './api-types/EditOperation'
import type { ErrorBody } from './api-types/ErrorBody'
import { createStore } from './store'

/** An edit before it gets its place in the log. A commit carries the points of its assignments. */
export type EditRequest = Omit<EditOperation, 'seq'> & { points?: Uint32Array }
export type QueueState = { pending: number; retrying: boolean; error?: string; savedAt?: number }

/** The server refused an edit, so the viewer's labels no longer match the server's. */
export class EditRejected extends Error {}

/**
 * The server's log doesn't continue where this viewer's does: another tab or window
 * stored edits in the meantime, or the log was discarded or compacted.
 */
export class EditConflict extends EditRejected {}

export type SendEdit = (url: string, op: EditOperation, points?: Uint32Array) => Promise<void>

/** Posts one edit. Client errors mean the edit can never succeed; other failures can be retried. */
export const sendEdit: SendEdit = async (url, op, points) => {
  const form = new FormData()
  form.append('op', JSON.stringify(op))
  if (points) form.append('points', new Blob([points as unknown as BlobPart]), 'points.bin')
  let response: Response
  try {
    response = await fetch(url, { method: 'POST', body: form })
  } catch {
    throw Error('The server is unreachable.')
  }
  if (response.ok) return
  const body = await response.json().catch(() => undefined) as ErrorBody | undefined
  const message = body?.error ?? 'The server could not store the edit.'
  if (response.status === 409) throw new EditConflict(message)
  if (response.status >= 400 && response.status < 500) throw new EditRejected(message)
  throw Error(message)
}

/**
 * Sends edits to the server one at a time, in order. Each edit gets the next
 * `seq`, so resending after a lost response is harmless. Failed sends retry
 * until they succeed; a refused edit drops the queue and calls `onRejected`.
 */
export class EditQueue {
  readonly state = createStore<QueueState>({ pending: 0, retrying: false })
  private queue: { op: EditOperation; points?: Uint32Array }[] = []
  private seq = 0
  private url = ''
  private running: Promise<void> | undefined
  private generation = 0

  constructor(
    private readonly onRejected: (message: string, conflict: boolean) => void,
    private readonly send: SendEdit = sendEdit,
    private readonly retryDelays = [1000, 3000, 10_000],
  ) {}

  /** True while an edit is not stored on the server yet. */
  get unsaved() {
    return this.queue.length > 0
  }

  /** Starts over for another plot. `seq` is the plot's last stored edit. */
  reset(url: string, seq: number) {
    this.generation++
    this.queue = []
    this.running = undefined
    this.url = url
    this.seq = seq
    this.state.set({ pending: 0, retrying: false, error: undefined, savedAt: undefined })
  }

  /** Queues an edit. Returns its `seq`, which is also the ID of a commit. */
  push(edit: EditRequest) {
    const { points, ...rest } = edit
    const seq = ++this.seq
    this.queue.push({ op: { ...rest, seq }, points })
    this.state.set({ pending: this.queue.length })
    void this.run()
    return seq
  }

  /** Resolves true once every edit is stored, or false when sending fails for now. */
  flush(): Promise<boolean> {
    if (!this.queue.length) return Promise.resolve(!this.state.get().retrying)
    return new Promise(resolve => {
      let done = false
      let stop: (() => void) | undefined
      stop = this.state.subscribe(state => {
        if (done) return
        if (state.retrying || (state.error !== undefined && !this.queue.length)) {
          done = true
          resolve(false)
        } else if (!this.queue.length) {
          done = true
          resolve(true)
        }
        if (done) stop?.()
      })
      if (done) stop()
    })
  }

  private run() {
    if (this.running) return this.running
    const generation = this.generation
    const task = (async () => {
      let attempt = 0
      while (this.queue.length && generation === this.generation) {
        const { op, points } = this.queue[0]
        try {
          await this.send(this.url, op, points)
          if (generation !== this.generation) return
          this.queue.shift()
          attempt = 0
          this.state.set({ pending: this.queue.length, retrying: false, error: undefined, savedAt: Date.now() })
        } catch (error) {
          if (generation !== this.generation) return
          const message = error instanceof Error ? error.message : 'The edit could not be stored.'
          if (error instanceof EditRejected) {
            this.queue = []
            this.state.set({ pending: 0, retrying: false, error: message, savedAt: undefined })
            this.onRejected(message, error instanceof EditConflict)
            return
          }
          this.state.set({ retrying: true, error: message })
          await new Promise(resolve => setTimeout(resolve, this.retryDelays[Math.min(attempt++, this.retryDelays.length - 1)]))
        }
      }
    })()
    this.running = task
    void task.finally(() => {
      if (this.running !== task) return
      this.running = undefined
      // An edit queued after the loop's last check but before this ran.
      if (this.queue.length && generation === this.generation) void this.run()
    })
    return task
  }
}
