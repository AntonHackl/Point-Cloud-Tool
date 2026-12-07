import { describe, expect, it } from 'vitest'
import { describeResult, Segmenter, type SegmentInfo, type SegmentResult } from './segment'
import type { SelectionOp } from './polygon'

const info = (points: number, prepared: number | null = null): SegmentInfo => ({
  score: 0.957, points, clicks: 1, tile: { side: 42.4, cells: 1000, points: 2000, min: [0, 0, 0], max: [42.4, 42.4, 10] }, preparedSeconds: prepared, segmentSeconds: 0.1,
})

/** A Segmenter whose requests wait until the test answers them. */
function setup() {
  const requests: { clicks: number[]; resolve(result: SegmentResult): void; reject(error: Error): void }[] = []
  const applied: { points: number[]; op: SelectionOp; replace: boolean }[] = []
  const log: string[] = []
  const segmenter = new Segmenter({
    segment: clicks => new Promise((resolve, reject) => requests.push({ clicks: [...clicks], resolve, reject })),
    apply: (points, op, replace) => applied.push({ points: [...points], op, replace }),
    remove: () => log.push('remove'),
    error: message => log.push('error: ' + message),
  })
  const answer = async (index: number, points: number[]) => {
    requests[index].resolve({ points: Uint32Array.from(points), info: info(points.length) })
    await Promise.resolve()
    await Promise.resolve()
  }
  return { segmenter, requests, applied, log, answer }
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

  it('keeps the tile for the next object until reset', async () => {
    const { segmenter, answer } = setup()
    void segmenter.click(1, 'replace')
    await answer(0, [1])
    segmenter.finish()
    expect(segmenter.state.get().tile?.side).toBe(42.4)
    segmenter.reset()
    expect(segmenter.state.get().tile).toBeUndefined()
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

  it('takes the object back on cancel, and after undoing its only click', async () => {
    const { segmenter, log, answer } = setup()
    void segmenter.click(1, 'replace')
    await answer(0, [1])
    void segmenter.undoClick()
    expect(log).toEqual(['remove'])
    expect(segmenter.active).toBe(false)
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

  it('ignores a second click on the same point', () => {
    const { segmenter, requests } = setup()
    void segmenter.click(1, 'replace')
    void segmenter.click(1, 'replace')
    expect(requests).toHaveLength(1)
  })
})

describe('describeResult', () => {
  it('mentions the tile only when one was prepared', () => {
    const format = (value: number) => value.toLocaleString('en')
    expect(describeResult(info(4178), format)).toBe('4,178 points · 96 % sure')
    expect(describeResult(info(12, 2.34), format)).toBe('12 points · 96 % sure · 42 m tile in 2.3 s')
  })
})
