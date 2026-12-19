import { describe, expect, it } from 'vitest'
import { checkPasses, currentStep, missingEvents, parseTutorial, refreshCheckProgress, STEPS, stepOutcome, type TutorialLabels } from './tutorial'

// Points 0–3 are a tree, 4–7 its neighbour, 8–9 a car.
const raw = {
  version: 1,
  parts: { 'tree A': [0, 4], 'tree B': [4, 8], car: [8, 10] },
  checks: {
    'segment-car': [{ part: 'car', class: 4, atLeast: 0.9 }],
    'split-trees': [
      { part: 'tree A', oneInstance: 0.75 },
      { part: 'tree B', oneInstance: 0.75 },
      { differentInstances: ['tree A', 'tree B'] },
    ],
    'crown-part': [{ sameInstance: ['tree B', 'tree A'], atLeast: 0.75 }],
  },
}
const data = parseTutorial(raw, 10)!

function labels(classes: number[], instances: number[]): TutorialLabels {
  return { classOf: point => String(classes[point]), instanceOf: point => instances[point] }
}

describe('tutorial', () => {
  it('reads the parts and checks, with the default fields', () => {
    expect(data.parts.car).toEqual([8, 10])
    expect(data.checks['split-trees']).toHaveLength(3)
    expect(data.fields).toEqual({ class: 'classification', instance: 'instance_id' })
  })

  it('rejects data that doesn\'t fit the plot or names unknown parts', () => {
    expect(parseTutorial(raw, 9)).toBeUndefined()
    expect(parseTutorial(null, 10)).toBeUndefined()
    expect(parseTutorial({ ...raw, checks: { x: [{ part: 'house', class: 1, atLeast: 1 }] } }, 10)).toBeUndefined()
    expect(parseTutorial({ ...raw, parts: { a: [3, 2] } }, 10)).toBeUndefined()
    expect(parseTutorial({ ...raw, checks: { x: [{ part: 'car', oneInstance: 2 }] } }, 10)).toBeUndefined()
  })

  it('checks classes by share of the part', () => {
    const check = data.checks['segment-car'][0]
    expect(checkPasses(check, data, labels([3, 3, 3, 3, 3, 3, 3, 3, 4, 2], []))).toBe(false)
    expect(checkPasses(check, data, labels([3, 3, 3, 3, 3, 3, 3, 3, 4, 4], []))).toBe(true)
  })

  it('needs two different instances for trees that shared one', () => {
    const step = STEPS.find(step => step.id === 'split-trees')!
    const classes = Array(10).fill(3)
    expect(stepOutcome(step, data, labels(classes, [1, 1, 1, 1, 1, 1, 1, 1, 0, 0])).done).toBe(false)
    expect(stepOutcome(step, data, labels(classes, [1, 1, 1, 1, 2, 2, 2, 1, 0, 0])).done).toBe(true)
    // Mostly unassigned isn't an instance of its own.
    expect(stepOutcome(step, data, labels(classes, [1, 1, 1, 1, 0, 0, 0, 0, 0, 0])).done).toBe(false)
  })

  it('compares a part with the instance most of another part has', () => {
    const check = data.checks['crown-part'][0]
    expect(checkPasses(check, data, labels([], [5, 5, 5, 5, 5, 5, 5, 6, 0, 0]))).toBe(true)
    expect(checkPasses(check, data, labels([], [5, 5, 5, 5, 6, 6, 5, 5, 0, 0]))).toBe(false)
  })

  it('fails steps whose checks the data lacks, so they can only be skipped', () => {
    const step = STEPS.find(step => step.id === 'noise')!
    expect(stepOutcome(step, data, labels([], [])).done).toBe(false)
  })

  it('updates outcome ticks from labels while preserving action ticks', () => {
    const progress = { done: new Set(['look', 'segment-car']), skipped: new Set<string>(), events: new Set<never>(), hidden: false }
    refreshCheckProgress(progress, data, labels([3, 3, 3, 3, 3, 3, 3, 3, 4, 2], []))
    expect(progress.done).toEqual(new Set(['look']))
    refreshCheckProgress(progress, data, labels([3, 3, 3, 3, 3, 3, 3, 3, 4, 4], []))
    expect(progress.done).toEqual(new Set(['look', 'segment-car']))
  })

  it('waits for the requested commit before advancing from noise', () => {
    const step = STEPS.find(step => step.id === 'noise')!
    const tutorial = parseTutorial({ ...raw, checks: { noise: [{ part: 'car', class: 6, atLeast: 1 }] } }, 10)!
    const fixed = labels([3, 3, 3, 3, 3, 3, 3, 3, 6, 6], [])
    const draft = { ...fixed, hasDraftClassChanges: (range: [number, number]) => range[0] === 8 }
    expect(stepOutcome(step, tutorial, draft)).toEqual({
      done: false, feedback: 'Commit the edit with **Ctrl+Enter** to finish this step.',
    })
    expect(stepOutcome(step, tutorial, fixed).done).toBe(true)
    expect(stepOutcome(step, tutorial, labels([3, 3, 3, 3, 3, 3, 3, 3, 6, 3], [])).done).toBe(false)
  })

  it('requires both the hidden fix and every live instance to be reviewed', () => {
    const step = STEPS.find(step => step.id === 'review')!
    const tutorial = parseTutorial({ ...raw, checks: {
      review: [{ part: 'tree B', oneInstance: 1 }, { differentInstances: ['tree A', 'tree B'] }],
    } }, 10)!
    const fixed = labels([], [1, 1, 1, 1, 2, 2, 2, 2, 0, 0])
    expect(stepOutcome(step, tutorial, { ...fixed, instancesToReview: () => 8 })).toEqual({
      done: false, feedback: '8 instances still need review.',
    })
    expect(stepOutcome(step, tutorial, { ...fixed, instancesToReview: () => 0 }).done).toBe(true)
    const wrong = labels([], [1, 1, 1, 1, 1, 1, 1, 1, 0, 0])
    expect(stepOutcome(step, tutorial, { ...wrong, instancesToReview: () => 0 }).done).toBe(false)
  })

  it('goes to the first step neither done nor skipped', () => {
    const progress = { done: new Set(['look']), skipped: new Set(['segment-car']), events: new Set<never>(), hidden: false }
    expect(currentStep(progress)?.id).toBe('stem')
  })

  it('names the events a step still waits for once some happened', () => {
    const history = STEPS.find(step => step.id === 'history')!
    expect(missingEvents(history, new Set())).toBeUndefined()
    expect(missingEvents(history, new Set(['undo']))).toBe('redo with **Ctrl+Y**, open the *History*')
    expect(missingEvents(history, new Set(['undo', 'redo', 'history']))).toBeUndefined()
    expect(missingEvents(STEPS.find(step => step.check)!, new Set(['undo']))).toBeUndefined()
  })
})
