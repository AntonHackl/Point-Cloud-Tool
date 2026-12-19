/**
 * The Segment tool: clicks on an object become a selection, computed by SNAP on the server.
 *
 * The viewer asks the server whether the SNAP service is off, starting or ready
 * (`checkService`), and again every few seconds while it starts. When a plot opens and the
 * service is ready, it prepares the plot in the background (`prepare`), and the tool follows the
 * progress. Each click adds a point on the current object, and the object's whole mask
 * is computed again from all its clicks. The first click's modifiers decide how the object changes the selection,
 * as for the lasso: replace, Shift adds, Ctrl removes. Enter (or an edit) finishes the object, so
 * the next click starts a new one; Escape takes the object back.
 */
import { RequestError } from './api'
import type { SegmentDomain } from './api-types/SegmentDomain'
import type { SegmentInfo } from './api-types/SegmentInfo'
import type { SegmentMap } from './api-types/SegmentMap'
import type { SegmentServiceState } from './api-types/SegmentServiceState'
import type { SegmentStatus } from './api-types/SegmentStatus'
import type { SegmentWindow } from './api-types/SegmentWindow'
import type { SelectionOp } from './polygon'
import { createStore } from './store'

export type { SegmentDomain, SegmentInfo, SegmentMap, SegmentServiceState, SegmentStatus, SegmentWindow }

/** How often the progress of preparing a plot is asked for. */
const POLL_MS = 1000
/** While the SNAP service starts, how often its status is asked for. */
const STATUS_MS = 2000

export const DOMAINS: { value: SegmentDomain; label: string; title: string }[] = [
  { value: 'Outdoor', label: 'Outdoor', title: 'Street, terrain and forest scans from the ground or a drone (5 cm grid)' },
  { value: 'Indoor', label: 'Indoor', title: 'Rooms and buildings (2 cm grid)' },
  { value: 'Aerial', label: 'Aerial', title: 'Airborne scans of large areas (33 cm grid)' },
]

export type SegmentResult = { points: Uint32Array; info: SegmentInfo }

export type SegmentState = {
  /** The tool is on. */
  tool: boolean
  /** Clicked points of the current object, in order. */
  clicks: readonly number[]
  /** How the current object changes the selection. */
  op: SelectionOp
  /** A request is on its way. */
  busy: boolean
  /** The last result for the current object. */
  info: SegmentInfo | undefined
  domain: SegmentDomain
  /** The window the service holds on the GPU, from the last result; kept across objects until `reset`. */
  window: SegmentWindow | undefined
  /** How far the service has prepared the plot; undefined when it can't be reached. */
  map: SegmentMap | undefined
  /** Whether the service can be used; undefined until the server has said. */
  service: SegmentServiceState | undefined
  /** Why the service can't be used, when it is off. */
  serviceError: string | undefined
}

/** A finished object: its clicks, and what computed its last result. */
export type SegmentObject = {
  clicks: readonly number[]
  domain: SegmentDomain
  info: SegmentInfo | undefined
  /** When its first click came (`Date.now()`). */
  started: number
}

export type SegmentHandlers = {
  /** Asks the server whether the SNAP service is off, starting or ready. */
  status(): Promise<SegmentStatus>
  /** Asks the server for the object's points. */
  segment(clicks: readonly number[], domain: SegmentDomain): Promise<SegmentResult>
  /** Asks the server to prepare the plot for the scan type, and for the progress. */
  prepare(domain: SegmentDomain): Promise<SegmentMap>
  /** Shows the object's points; `replace` means they take the place of its previous result. */
  apply(points: Uint32Array, op: SelectionOp, replace: boolean): void
  /** Takes the object's result back out of the selection. */
  remove(): void
  /** The object is finished with its result in the selection, for example to record it for undo. */
  done(op: SelectionOp, object: SegmentObject): void
  error(message: string): void
}

const DOMAIN_KEY = 'point-cloud-tool:segment-domain'

function storedDomain(): SegmentDomain {
  try {
    const value = localStorage.getItem(DOMAIN_KEY)
    if (DOMAINS.some(domain => domain.value === value)) return value as SegmentDomain
  } catch {
    // Storage may be unavailable; use the default.
  }
  return 'Outdoor'
}

export class Segmenter {
  readonly state = createStore<SegmentState>({
    tool: false, clicks: [], op: 'replace', busy: false, info: undefined, domain: storedDomain(), window: undefined,
    map: undefined, service: undefined, serviceError: undefined,
  })
  /** Whether the current object's result is in the selection. */
  private applied = false
  /** Counts requests, so only the answer to the latest one is shown. */
  private serial = 0
  /** Counts progress requests, so only the latest one goes on. */
  private mapSerial = 0
  private mapTimer: ReturnType<typeof setTimeout> | undefined
  /** Counts status requests, so only the latest one goes on. */
  private statusSerial = 0
  private statusTimer: ReturnType<typeof setTimeout> | undefined
  /** When the current object's first click came. */
  private started = 0

  constructor(private readonly handlers: SegmentHandlers) {}

  get active() {
    return this.state.get().clicks.length > 0
  }

  setTool(on: boolean) {
    if (!on) this.finish()
    this.state.set({ tool: on })
  }

  setDomain(domain: SegmentDomain) {
    try {
      localStorage.setItem(DOMAIN_KEY, domain)
    } catch {
      // Not remembered then.
    }
    this.state.set({ domain })
    void this.prepare()
    // The current object is computed again in the new domain.
    if (this.active) void this.request()
  }

  /**
   * Asks whether the service is off, starting or ready, and again every few seconds while it
   * starts. Prepares the plot once it becomes ready. Undefined when the local server doesn't answer.
   */
  async checkService(): Promise<SegmentStatus | undefined> {
    const serial = ++this.statusSerial
    clearTimeout(this.statusTimer)
    let status: SegmentStatus
    try {
      status = await this.handlers.status()
    } catch {
      return undefined
    }
    if (serial !== this.statusSerial) return status
    const was = this.state.get().service
    this.state.set({ service: status.state, serviceError: status.error ?? undefined })
    if (status.state === 'starting') this.statusTimer = setTimeout(() => void this.checkService(), STATUS_MS)
    if (status.state === 'ready' && was !== 'ready') void this.prepare()
    return status
  }

  /** Has the plot prepared for the current scan type, then follows the progress until it is done. Only while the service is ready. */
  async prepare() {
    const serial = ++this.mapSerial
    clearTimeout(this.mapTimer)
    if (this.state.get().service !== 'ready') return
    const previous = this.state.get().map
    try {
      const map = await this.handlers.prepare(this.state.get().domain)
      if (serial !== this.mapSerial) return
      this.state.set({ map })
      if (map.state === 'failed' && previous?.state !== 'failed') this.handlers.error(map.error ?? 'SNAP could not prepare the plot.')
      if (map.state === 'planning' || map.state === 'building') this.mapTimer = setTimeout(() => void this.prepare(), POLL_MS)
    } catch {
      // The service may have stopped or be starting again: ask how it is. A click tries again.
      if (serial !== this.mapSerial) return
      this.state.set({ map: undefined })
      void this.checkService()
    }
  }

  /** A click on `point`. `op` only counts for the first click of an object. */
  click(point: number, op: SelectionOp) {
    const { clicks } = this.state.get()
    if (clicks.includes(point)) return
    if (!clicks.length) this.started = Date.now()
    this.state.set(clicks.length ? { clicks: [...clicks, point] } : { clicks: [point], op, info: undefined })
    return this.request()
  }

  /** Takes back the last click; without clicks left, the object too. */
  undoClick() {
    const { clicks } = this.state.get()
    if (clicks.length <= 1) return this.cancel()
    this.state.set({ clicks: clicks.slice(0, -1) })
    return this.request()
  }

  /** Keeps the object in the selection; the next click starts a new one. */
  finish() {
    this.serial++
    const { op, clicks, domain, info } = this.state.get()
    const applied = this.applied
    const started = this.started
    this.applied = false
    this.state.set({ clicks: [], busy: false, info: undefined })
    if (applied) this.handlers.done(op, { clicks, domain, info, started })
  }

  /** Takes the object back out of the selection. */
  cancel() {
    if (this.applied) this.handlers.remove()
    this.applied = false
    this.finish()
  }

  /** Ends the object without changing the selection, for example before the selection is cleared. */
  forget() {
    this.finish()
  }

  /** Forgets the object, the window and the progress, for another plot. */
  reset() {
    this.applied = false
    this.finish()
    this.mapSerial++
    clearTimeout(this.mapTimer)
    this.state.set({ window: undefined, map: undefined })
  }

  private async request() {
    const serial = ++this.serial
    const { clicks, domain, op } = this.state.get()
    this.state.set({ busy: true })
    try {
      const { points, info } = await this.handlers.segment(clicks, domain)
      if (serial !== this.serial) return
      this.handlers.apply(points, op, this.applied)
      this.applied = true
      this.state.set({ busy: false, info, window: info.window })
      // A click prepares the plot too, for example again after a failure: follow it.
      if (this.state.get().map?.state !== 'ready') void this.prepare()
    } catch (error) {
      if (serial !== this.serial) return
      this.handlers.error(error instanceof Error ? error.message : 'Segmenting failed.')
      // The service stopped: the button shows it, and the next try says why.
      if (error instanceof RequestError && error.status === 503) void this.checkService()
      // Without the failed click, the clicks match the selection again.
      const remaining = clicks.slice(0, -1)
      if (!remaining.length) this.cancel()
      else this.state.set({ busy: false, clicks: remaining })
    }
  }
}

/** Asks the server to segment an object of plot `id`. */
export async function requestSegment(id: string, clicks: readonly number[], domain: SegmentDomain): Promise<SegmentResult> {
  const response = await fetch('/api/plots/' + id + '/segment', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ clicks, domain }),
  })
  if (!response.ok) {
    const data = await response.json().catch(() => undefined)
    throw new RequestError(data?.error ?? 'The local server could not segment the object.', response.status)
  }
  const info = JSON.parse(response.headers.get('x-segment-info') ?? 'null') as SegmentInfo | null
  if (!info) throw Error('The server sent no segment info.')
  return { points: new Uint32Array(await response.arrayBuffer()), info }
}

/** Asks the server whether the SNAP service is off, starting or ready. */
export async function requestStatus(): Promise<SegmentStatus> {
  const response = await fetch('/api/segment/status')
  if (!response.ok) throw new RequestError('The local server could not say whether SNAP runs.', response.status)
  return await response.json() as SegmentStatus
}

/** Asks the server to prepare plot `id` for the Segment tool, and for the progress. */
export async function requestMap(id: string, domain: SegmentDomain): Promise<SegmentMap> {
  const response = await fetch('/api/plots/' + id + '/segment/map', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ domain }),
  })
  if (!response.ok) {
    const data = await response.json().catch(() => undefined)
    throw new RequestError(data?.error ?? 'The local server could not reach SNAP.', response.status)
  }
  return await response.json() as SegmentMap
}

/** A short line about the result, such as "4,178 points · 96 % sure". */
export function describeResult(info: SegmentInfo, format: (value: number) => string) {
  const parts = [format(info.points) + ' points', Math.round(info.score * 100) + ' % sure']
  if (info.waitSeconds !== null && info.waitSeconds >= 0.5) parts.push('waited ' + info.waitSeconds.toFixed(1) + ' s')
  return parts.join(' · ')
}

/** The progress of preparing the plot, such as "preparing 6 / 12", while it isn't ready. */
export function describeMap(map: SegmentMap | undefined) {
  if (!map || map.state === 'ready') return undefined
  if (map.state === 'failed') return 'not prepared, a click tries again'
  return map.total ? 'preparing ' + map.done + ' / ' + map.total : 'preparing…'
}
