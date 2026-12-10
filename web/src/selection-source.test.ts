import { describe, expect, it } from 'vitest'
import {
  completed, editSource, replay, SelectionTracker, single, stepPoints, union, without, type StepDraft,
} from './selection-source'

const points = (...values: number[]) => new Uint32Array(values)
const lasso = (mode: StepDraft['mode']): StepDraft => ({ kind: 'lasso', corners: [[0, 0], [1, 0], [0, 1]], mode, start: 1 })
const brush = (mode: StepDraft['mode']): StepDraft => ({ kind: 'brush', dabs: [[5, 5, 10]], mode, start: 1 })

describe('sorted point sets', () => {
  it('takes away and joins', () => {
    expect([...without(points(1, 2, 3, 5), points(2, 5, 9))]).toEqual([1, 3])
    expect([...union(points(1, 4), points(2, 4, 7))]).toEqual([1, 2, 4, 7])
  })
})

describe('SelectionTracker', () => {
  it('records what each step added and removed, and replays to the selection', () => {
    const tracker = new SelectionTracker()
    tracker.record(points(), points(1, 2, 3), lasso('replace'), 10)
    tracker.record(points(1, 2, 3), points(1, 2, 3, 7, 8), brush('add'), 20)
    const steps = tracker.record(points(1, 2, 3, 7, 8), points(1, 7, 8), lasso('subtract'), 30)
    expect(steps.map(({ step }) => [step.kind, step.mode, step.added, step.removed, step.end])).toEqual([
      ['lasso', 'replace', 3, 0, 10], ['brush', 'add', 2, 0, 20], ['lasso', 'subtract', 0, 2, 30],
    ])
    expect([...steps[2].removed]).toEqual([2, 3])
    expect([...replay(steps)]).toEqual([1, 7, 8])
  })

  it('starts over on replace, from nothing, and when the selection empties', () => {
    const tracker = new SelectionTracker()
    tracker.record(points(), points(1, 2), lasso('replace'))
    expect(tracker.record(points(1, 2), points(5), lasso('replace')).map(({ step }) => step.added)).toEqual([1])
    expect(tracker.record(points(5), points(), brush('subtract'))).toEqual([])
    expect(tracker.record(points(), points(3), brush('add')).map(({ step }) => step.mode)).toEqual(['add'])
  })

  it('explains a change without a tool with an other step', () => {
    const tracker = new SelectionTracker()
    tracker.record(points(), points(1, 2, 3), lasso('replace'))
    // Hiding point 2 drops it from the lasso's selection.
    const steps = tracker.record(points(1, 3), points(1, 3, 9), brush('add'))
    expect(steps.map(({ step }) => [step.kind, step.mode, step.added, step.removed])).toEqual([
      ['lasso', 'replace', 3, 0], ['other', 'subtract', 0, 1], ['brush', 'add', 1, 0],
    ])
    expect([...replay(steps)]).toEqual([1, 3, 9])
  })

  it('brings back the steps of a restored selection', () => {
    const tracker = new SelectionTracker()
    const first = tracker.record(points(), points(1, 2), lasso('replace'))
    tracker.clear()
    // The view keeps only the visible points of the restored selection.
    const steps = tracker.restore(first, points(1))
    expect(steps.map(({ step }) => step.kind)).toEqual(['lasso', 'other'])
    expect(steps[1].step).toMatchObject({ reason: 'restored', removed: 1 })
    expect([...replay(steps)]).toEqual([1])
  })

  it('keeps earlier lists unchanged for the views that hold them', () => {
    const tracker = new SelectionTracker()
    const kept = tracker.record(points(), points(1), lasso('replace'))
    tracker.record(points(1), points(1, 2), lasso('add'))
    expect(kept).toHaveLength(1)
  })
})

describe('edit sources', () => {
  it('lists the step points after one another and completes the steps', () => {
    const steps = single({ kind: 'instance', field: 0, label: '4', mode: 'replace', start: 1 }, points(4, 6), 2)
    expect([...stepPoints(completed(steps, points(4, 6, 8), 3))]).toEqual([4, 6, 8])
    const base = { v: 1 as const, at: 3, session: 's', annotator: 'P07' }
    const { source, points: extra } = editSource(base, 'merge', points(4, 6), steps)
    expect(source).toMatchObject({ v: 1, at: 3, session: 's', annotator: 'P07', tool: 'merge', selected: 2 })
    expect(source.steps).toEqual([{ kind: 'instance', field: 0, label: '4', mode: 'replace', start: 1, end: 2, added: 2, removed: 0 }])
    expect([...extra]).toEqual([4, 6])
  })
})
