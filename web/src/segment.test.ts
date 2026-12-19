import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  describeMap, describeResult, Segmenter, type SegmentInfo, type SegmentMap, type SegmentResult, type SegmentServiceState, type SegmentStatus,
} from './segment'
import type { SelectionOp } from './polygon'
import { RequestError } from './api'

const info = (points: number, waited: number | null = null): SegmentInfo => ({
  score: 0.957, points, clicks: 1, window: { side: 42.4, cells: 1000, points: 2000, min: [0, 0, 0], max: [42.4, 42.4, 10] }, waitSeconds: waited, segmentSeconds: 0.1,
})

const map = (state: SegmentMap['state'], done = 0, total = 0, error: string | null = null): SegmentMap => ({
  domain: 'Outdoor', state, done, total, error, seconds: 1, tiles: [],
})

const status = (state: SegmentServiceState, error: string | null = null): SegmentStatus => ({
  state, device: state === 'ready' ? 'GPU' : null, error,
})

/**
 * A Segmenter whose requests wait until the test answers them. `service` is what it knows about
 * SNAP at the start, `unknown` before the server said; `statuses` are the server's next answers
 * about it, then ready.
 */
function setup(maps: (SegmentMap | Error)[] = [], statuses: SegmentStatus[] = [], service: SegmentServiceState | 'unknown' = 'ready',
  onDone?: (segmenter: Segmenter) => void) {
  const requests: { clicks: number[]; resolve(result: SegmentResult): void; reject(error: Error): void }[] = []
  const prepared: string[] = []
  const applied: { points: number[]; op: SelectionOp; replace: boolean }[] = []
  const log: string[] = []
  let asked = 0
  const segmenter = new Segmenter({
    status: async () => {
      asked++
      return statuses.shift() ?? status('ready')
    },
    segment: clicks => new Promise((resolve, reject) => requests.push({ clicks: [...clicks], resolve, reject })),
    prepare: async domain => {
      prepared.push(domain)
      const next = maps.shift() ?? map('ready', 2, 2)
      if (next instanceof Error) throw next
      return next
    },
    apply: (points, op, replace) => applied.push({ points: [...points], op, replace }),
    remove: () => log.push('remove'),
    done: op => {
      log.push('done ' + op)
      onDone?.(segmenter)
    },
    error: message => log.push('error: ' + message),
  })
  segmenter.state.set({ service: service === 'unknown' ? undefined : service })
  const answer = async (index: number, points: number[]) => {
    requests[index].resolve({ points: Uint32Array.from(points), info: info(points.length) })
    await Promise.resolve()
    await Promise.resolve()
  }
  return { segmenter, requests, applied, log, answer, prepared, asked: () => asked }
}

describe('Segmenter', () => {
  it('sends every click of an object and replaces its previous result', async () => {
    const { segmenter, requests, applied, answer } = setup()
    void segmenter.click(5, 'add')
    await answer(0, [5, 6])
    void segmenter.click(9, 'subtract')
    await answer(1, [5, 6, 9])
    expect(requests.map(request => request.clicks)).toEqual([[5], [5, 9]])
    // The first click's operation counts for the whole object.
    expect(applied).toEqual([{ points: [5, 6], op: 'add', replace: false }, { points: [5, 6, 9], op: 'add', replace: true }])
    expect(segmenter.state.get().info?.points).toBe(3)
  })

  it('keeps the window for the next object until reset', async () => {
    const { segmenter, answer } = setup()
    void segmenter.click(1, 'replace')
    await answer(0, [1])
    segmenter.finish()
    expect(segmenter.state.get().window?.side).toBe(42.4)
    segmenter.reset()
    expect(segmenter.state.get().window).toBeUndefined()
  })

  it('shows only the answer to the latest request', async () => {
    const { segmenter, applied, answer } = setup()
    void segmenter.click(1, 'replace')
    void segmenter.click(2, 'replace')
    await answer(1, [1, 2])
    await answer(0, [1])
    expect(applied.map(entry => entry.points)).toEqual([[1, 2]])
    expect(segmenter.state.get().busy).toBe(false)
  })

  it('starts a new object after finishing', async () => {
    const { segmenter, requests, applied, answer } = setup()
    void segmenter.click(1, 'replace')
    await answer(0, [1])
    segmenter.finish()
    void segmenter.click(7, 'add')
    await answer(1, [7])
    expect(requests[1].clicks).toEqual([7])
    expect(applied[1]).toEqual({ points: [7], op: 'add', replace: false })
  })

  it('finishes the object once when recording its result changes the area', async () => {
    const { segmenter, log, answer } = setup([], [], 'ready', segmenter => {
      if (log.length === 1) segmenter.finish()
    })
    void segmenter.click(1, 'replace')
    await answer(0, [1])
    segmenter.finish()
    expect(log).toEqual(['done replace'])
    expect(segmenter.active).toBe(false)
  })

  it('takes the object back on cancel, and after undoing its only click', async () => {
    const { segmenter, log, answer } = setup()
    void segmenter.click(1, 'replace')
    await answer(0, [1])
    void segmenter.undoClick()
    expect(log).toEqual(['remove'])
    expect(segmenter.active).toBe(false)
  })

  it('asks how the service is when a click finds it gone', async () => {
    const { segmenter, requests, asked } = setup([], [status('off', 'The SNAP service stopped.')])
    const click = segmenter.click(1, 'replace')
    requests[0].reject(new RequestError("The SNAP service doesn't answer.", 503))
    await click
    await Promise.resolve()
    expect(asked()).toBe(1)
    expect(segmenter.state.get()).toMatchObject({ service: 'off', serviceError: 'The SNAP service stopped.' })
  })

  it('drops a click that failed', async () => {
    const { segmenter, requests, log, answer } = setup()
    void segmenter.click(1, 'replace')
    await answer(0, [1])
    void segmenter.click(2, 'replace')
    requests[1].reject(Error('too far'))
    await Promise.resolve()
    await Promise.resolve()
    expect(log).toEqual(['error: too far'])
    expect(segmenter.state.get().clicks).toEqual([1])
  })

  it('reports a finished object once, but not one taken back or left for another plot', async () => {
    const { segmenter, log, answer } = setup()
    void segmenter.click(1, 'add')
    await answer(0, [1])
    void segmenter.click(2, 'replace')
    await answer(1, [1, 2])
    segmenter.finish()
    segmenter.finish()
    expect(log).toEqual(['done add'])
    void segmenter.click(5, 'replace')
    await answer(2, [5])
    segmenter.cancel()
    void segmenter.click(6, 'replace')
    await answer(3, [6])
    segmenter.reset()
    expect(log).toEqual(['done add', 'remove'])
  })

  it('ignores a second click on the same point', () => {
    const { segmenter, requests } = setup()
    void segmenter.click(1, 'replace')
    void segmenter.click(1, 'replace')
    expect(requests).toHaveLength(1)
  })
})

describe('Segmenter.prepare', () => {
  afterEach(() => vi.useRealTimers())

  it('follows the progress until the plot is ready', async () => {
    vi.useFakeTimers()
    const { segmenter, prepared } = setup([map('planning'), map('building', 1, 3), map('ready', 3, 3)])
    await segmenter.prepare()
    expect(segmenter.state.get().map?.state).toBe('planning')
    await vi.advanceTimersByTimeAsync(1000)
    expect(segmenter.state.get().map?.done).toBe(1)
    await vi.advanceTimersByTimeAsync(1000)
    expect(segmenter.state.get().map?.state).toBe('ready')
    await vi.advanceTimersByTimeAsync(5000)
    expect(prepared).toEqual(['Outdoor', 'Outdoor', 'Outdoor'])
  })

  it('stops following an old plot', async () => {
    vi.useFakeTimers()
    const { segmenter, prepared } = setup([map('building', 1, 3)])
    await segmenter.prepare()
    segmenter.reset()
    await vi.advanceTimersByTimeAsync(5000)
    expect(prepared).toHaveLength(1)
    expect(segmenter.state.get().map).toBeUndefined()
  })

  it('reports a failure once, and quietly a service that is not running', async () => {
    const failed = map('failed', 0, 0, 'SNAP needs 9 GB of RAM.')
    const { segmenter, log } = setup([failed, failed, Error('not running')])
    await segmenter.prepare()
    await segmenter.prepare()
    expect(log).toEqual(['error: SNAP needs 9 GB of RAM.'])
    await segmenter.prepare()
    expect(segmenter.state.get().map).toBeUndefined()
    expect(log).toHaveLength(1)
    segmenter.reset()
  })

  it('asks how the service is after a failure, and prepares again once a restarting one is ready', async () => {
    vi.useFakeTimers()
    const { segmenter, prepared, asked } = setup([Error('stopped'), map('building', 1, 3)], [status('starting'), status('starting')])
    await segmenter.prepare()
    expect(segmenter.state.get().service).toBe('starting')
    await vi.advanceTimersByTimeAsync(4000)
    expect(asked()).toBe(3)
    expect(segmenter.state.get().service).toBe('ready')
    expect(segmenter.state.get().map?.state).toBe('building')
    expect(prepared).toHaveLength(2)
    segmenter.reset()
  })

  it('stops asking once the service is off', async () => {
    vi.useFakeTimers()
    const { segmenter, prepared, asked } = setup([Error('stopped')], [status('off', 'The SNAP service stopped.')])
    await segmenter.prepare()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(asked()).toBe(1)
    expect(prepared).toHaveLength(1)
    expect(segmenter.state.get()).toMatchObject({ service: 'off', serviceError: 'The SNAP service stopped.', map: undefined })
  })

  it('prepares again for another scan type', async () => {
    const { segmenter, prepared } = setup()
    segmenter.setDomain('Indoor')
    await Promise.resolve()
    expect(prepared).toEqual(['Indoor'])
  })
})

describe('Segmenter.checkService', () => {
  afterEach(() => vi.useRealTimers())

  it('prepares nothing until the service is ready, then the open plot', async () => {
    vi.useFakeTimers()
    const { segmenter, prepared } = setup([], [status('starting')], 'unknown')
    await segmenter.prepare()
    expect(prepared).toEqual([])
    await segmenter.checkService()
    expect(segmenter.state.get().service).toBe('starting')
    expect(prepared).toEqual([])
    await vi.advanceTimersByTimeAsync(2000)
    expect(segmenter.state.get().service).toBe('ready')
    expect(prepared).toEqual(['Outdoor'])
  })

  it('never asks SNAP to prepare a plot while it is off', async () => {
    vi.useFakeTimers()
    const { segmenter, prepared, asked } = setup([], [status('off', 'No NVIDIA GPU.')], 'unknown')
    await segmenter.checkService()
    await segmenter.prepare()
    segmenter.setDomain('Indoor')
    await vi.advanceTimersByTimeAsync(60_000)
    expect(prepared).toEqual([])
    expect(asked()).toBe(1)
    expect(segmenter.state.get().serviceError).toBe('No NVIDIA GPU.')
  })

  it('keeps what it knew when the local server does not answer', async () => {
    const { segmenter } = setup([], [], 'off')
    const failing = new Segmenter({
      status: () => Promise.reject(Error('offline')),
      segment: () => Promise.reject(Error('offline')),
      prepare: () => Promise.reject(Error('offline')),
      apply: () => {}, remove: () => {}, done: () => {}, error: () => {},
    })
    expect(await failing.checkService()).toBeUndefined()
    expect(failing.state.get().service).toBeUndefined()
    expect(segmenter.state.get().service).toBe('off')
  })
})

describe('describeResult', () => {
  it('mentions waiting only when it took a while', () => {
    const format = (value: number) => value.toLocaleString('en')
    expect(describeResult(info(4178), format)).toBe('4,178 points · 96 % sure')
    expect(describeResult(info(4178, 0.2), format)).toBe('4,178 points · 96 % sure')
    expect(describeResult(info(12, 2.34), format)).toBe('12 points · 96 % sure · waited 2.3 s')
  })
})

describe('describeMap', () => {
  it('says how far preparing is, until it is ready', () => {
    expect(describeMap(undefined)).toBeUndefined()
    expect(describeMap(map('planning'))).toBe('preparing…')
    expect(describeMap(map('building', 6, 12))).toBe('preparing 6 / 12')
    expect(describeMap(map('ready', 12, 12))).toBeUndefined()
    expect(describeMap(map('failed'))).toBe('not prepared, a click tries again')
  })
})
