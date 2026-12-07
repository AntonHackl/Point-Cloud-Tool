/**
 * The Segment tool: clicks on an object become a selection, computed by SNAP on the server.
 *
 * Each click adds a point on the current object, and the object's whole mask is computed again
 * from all its clicks. The first click's modifiers decide how the object changes the selection,
 * as for the lasso: replace, Shift adds, Ctrl removes. Enter (or an edit) finishes the object, so
 * the next click starts a new one; Escape takes the object back.
 */
import { RequestError } from './api'
import type { SegmentDomain } from './api-types/SegmentDomain'
import type { SegmentInfo } from './api-types/SegmentInfo'
import type { SegmentTile } from './api-types/SegmentTile'
import type { SelectionOp } from './polygon'
import { createStore } from './store'

export type { SegmentDomain, SegmentInfo, SegmentTile }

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
  /** The tile the service holds, from the last result; kept across objects until `reset`. */
  tile: SegmentTile | undefined
}

export type SegmentHandlers = {
  /** Asks the server for the object's points. */
  segment(clicks: readonly number[], domain: SegmentDomain): Promise<SegmentResult>
  /** Shows the object's points; `replace` means they take the place of its previous result. */
  apply(points: Uint32Array, op: SelectionOp, replace: boolean): void
  /** Takes the object's result back out of the selection. */
  remove(): void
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
    tool: false, clicks: [], op: 'replace', busy: false, info: undefined, domain: storedDomain(), tile: undefined,
  })
  /** Whether the current object's result is in the selection. */
  private applied = false
  /** Counts requests, so only the answer to the latest one is shown. */
  private serial = 0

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
    // The current object is computed again in the new domain.
    if (this.active) void this.request()
  }

  /** A click on `point`. `op` only counts for the first click of an object. */
  click(point: number, op: SelectionOp) {
    const { clicks } = this.state.get()
    if (clicks.includes(point)) return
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
    this.applied = false
    this.state.set({ clicks: [], busy: false, info: undefined })
  }

  /** Takes the object back out of the selection. */
  cancel() {
    if (this.applied) this.handlers.remove()
    this.finish()
  }

  /** Forgets the object without changing the selection, for example after the selection was cleared. */
  forget() {
    this.finish()
  }

  /** Forgets the object and the tile, for another plot. */
  reset() {
    this.finish()
    this.state.set({ tile: undefined })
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
      this.state.set({ busy: false, info, tile: info.tile })
    } catch (error) {
      if (serial !== this.serial) return
      this.handlers.error(error instanceof Error ? error.message : 'Segmenting failed.')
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

/** A short line about the result, such as "4,178 points · 96 % sure". */
export function describeResult(info: SegmentInfo, format: (value: number) => string) {
  const parts = [format(info.points) + ' points', Math.round(info.score * 100) + ' % sure']
  if (info.preparedSeconds !== null) parts.push(Math.round(info.tile.side) + ' m tile in ' + info.preparedSeconds.toFixed(1) + ' s')
  return parts.join(' · ')
}
