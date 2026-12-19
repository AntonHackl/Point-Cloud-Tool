import { describe, expect, it } from 'vitest'
import { decodeCommit, Edit, History, revertPlan, squash } from './history'
import { InstanceEdits } from './instance-edits'

function labels(groups: number[], names: string[]) {
  const edits = new InstanceEdits(new Uint32Array(groups))
  names.forEach((label, index) => edits.instances.set(index + 1, { label }))
  return edits
}

const commit = (id: number) => ({ id, message: 'commit ' + id, time: null, fields: [0], points: 1 })

describe('revertPlan', () => {
  it('puts points back to their labels before a commit, except points changed again later', () => {
    const field = labels([1, 1, 2, 2, 3], ['a', 'b', 'c'])
    const commit = new Edit()
    commit.assign(0, field, new Uint32Array([0, 1, 2]), 3)
    // A later edit moves point 1 on.
    field.move(new Uint32Array([1]), 2)
    const plan = revertPlan(commit.changes, field.groups)
    expect(plan.reverted).toBe(2)
    expect(plan.kept).toBe(1)
    expect([...plan.byGroup].map(([group, points]) => [group, [...points]])).toEqual([[1, [0]], [2, [2]]])
  })

  it('keeps points a later commit changed, even back to the label after the reverted one', () => {
    const field = labels([1, 1, 1], ['a', 'b', 'c'])
    const first = new Edit()
    first.assign(0, field, new Uint32Array([0, 1, 2]), 2)
    // Later commits move point 0 on and back again, and point 1 back to where it began.
    const second = new Edit()
    second.assign(0, field, new Uint32Array([0]), 3)
    const third = new Edit()
    third.assign(0, field, new Uint32Array([0]), 2)
    third.assign(0, field, new Uint32Array([1]), 1)
    // A change of another field doesn't count.
    const other = new Edit()
    other.assign(1, labels([1, 1, 1], ['a', 'b']), new Uint32Array([2]), 2)
    const plan = revertPlan(first.changes, field.groups, [second.changes, third.changes, other.changes])
    expect([...plan.byGroup].map(([group, points]) => [group, [...points]])).toEqual([[1, [2]]])
    expect(plan.reverted).toBe(1)
    expect(plan.kept).toBe(2)
  })

  it('follows a point through several changes of one commit', () => {
    const field = labels([1, 2], ['a', 'b', 'c'])
    const commit = new Edit()
    commit.assign(0, field, new Uint32Array([0]), 2)
    commit.assign(0, field, new Uint32Array([0, 1]), 3)
    const plan = revertPlan(commit.changes, field.groups)
    expect([...plan.byGroup].map(([group, points]) => [group, [...points]])).toEqual([[1, [0]], [2, [1]]])
    expect(plan.kept).toBe(0)
  })
})

describe('History', () => {
  it('moves over whole commits and drops what could be redone after a new commit', () => {
    const history = new History()
    history.reset({ field: 0, head: 1, commits: [commit(1), commit(2)], transaction: null })
    expect(history.undoTarget?.id).toBe(1)
    expect(history.redoTarget?.id).toBe(2)
    history.step('redo')
    expect(history.redoTarget).toBeUndefined()
    history.step('undo')
    history.step('undo')
    expect(history.undoTarget).toBeUndefined()
    expect(() => history.step('undo')).toThrow()
    history.add(commit(5))
    expect(history.undoTarget?.id).toBe(5)
    expect(history.redoTarget).toBeUndefined()
    history.step('undo')
    expect(history.redoTarget?.id).toBe(5)
  })
})

describe('Edit', () => {
  it('applies changes to several fields and builds one step request', () => {
    const classes = labels([1, 1, 2, 2], ['ground', 'stem'])
    const instances = labels([0, 1, 1, 0], ['7'])
    const edit = new Edit()
    expect(edit.assign(3, classes, new Uint32Array([0, 1, 2]), 2)).toBe(2)
    // Points already in the group change nothing and add no change.
    expect(edit.assign(3, classes, new Uint32Array([2]), 2)).toBe(0)
    const split = edit.split(5, instances, new Uint32Array([0, 1]), '8')
    expect(split).toEqual({ group: 2, count: 2 })
    expect(edit.assign(5, instances, new Uint32Array([2]), 0)).toBe(1)
    expect([...classes.groups]).toEqual([2, 2, 2, 2])
    expect([...instances.groups]).toEqual([2, 2, 0, 0])
    expect(edit.count).toBe(5)
    const { points, ...request } = edit.request('fix')
    expect(request).toEqual({
      kind: 'step',
      message: 'fix',
      changes: [
        { field: 3, to: { label: 'stem' }, count: 3 },
        { field: 5, to: { label: '8' }, count: 2 },
        { field: 5, to: 'unassigned', count: 1 },
      ],
    })
    expect([...points!]).toEqual([0, 1, 2, 0, 1, 2])
    expect([...edit.changes[1].affected].sort()).toEqual([0, 1, 2])

    // Undoing applies the changes backwards.
    for (const change of [...edit.changes].reverse()) {
      ;(change.field === 3 ? classes : instances).apply(change, 'before')
    }
    expect([...classes.groups]).toEqual([1, 1, 2, 2])
    expect([...instances.groups]).toEqual([0, 1, 1, 0])
  })

  it('refuses a group the field does not have', () => {
    expect(() => new Edit().assign(0, labels([1], ['a']), new Uint32Array([0]), 4)).toThrow()
  })
})

describe('squash', () => {
  it('keeps the net change of several edits, one change per group after', () => {
    const field = labels([1, 1, 2, 2], ['a', 'b', 'c'])
    const first = new Edit()
    first.assign(0, field, new Uint32Array([0, 1, 2]), 3)
    const second = new Edit()
    // Point 0 goes back to its group, so it drops out.
    second.assign(0, field, new Uint32Array([0]), 1)
    second.assign(0, field, new Uint32Array([3]), 1)
    const changes = squash([first.changes, second.changes], () => field)
    expect(changes.map(change => change.count)).toEqual([1, 2])
    for (const change of [...changes].reverse()) field.apply(change, 'before')
    expect([...field.groups]).toEqual([1, 1, 2, 2])
    for (const change of changes) field.apply(change, 'after')
    expect([...field.groups]).toEqual([1, 3, 3, 1])
    expect(() => squash([first.changes], () => undefined)).toThrow()
  })
})

describe('decodeCommit', () => {
  it('reads the changes the server sends', () => {
    // Two changes: field 3, points 4 and 9 from groups 1 and 0 to 2; field 5, point 1 from 6 to 0.
    const words = new Uint32Array([2, 3, 2, 2, 4, 9, 1, 0, 5, 0, 1, 1, 6])
    const [first, second] = decodeCommit(words.buffer)
    const groups = new Uint32Array(10)
    groups[4] = 1
    const edits = new InstanceEdits(groups)
    edits.apply(first, 'after')
    expect([groups[4], groups[9]]).toEqual([2, 2])
    edits.apply(first, 'before')
    expect([groups[4], groups[9]]).toEqual([1, 0])
    expect(first.field).toBe(3)
    expect([...first.affected].sort()).toEqual([0, 1, 2])
    expect(second).toMatchObject({ field: 5, count: 1 })
    expect(() => decodeCommit(new Uint32Array([1, 3, 2, 2, 4]).buffer)).toThrow()
  })
})
