import { describe, expect, it } from 'vitest'
import { decodeCommit, History, Transaction } from './history'
import { InstanceEdits } from './instance-edits'

function labels(groups: number[], names: string[]) {
  const edits = new InstanceEdits(new Uint32Array(groups))
  names.forEach((label, index) => edits.instances.set(index + 1, { label }))
  return edits
}

const commit = (id: number) => ({ id, message: 'commit ' + id, time: null, fields: [0], points: 1 })

describe('History', () => {
  it('moves over whole commits and drops what could be redone after a new commit', () => {
    const history = new History()
    history.reset({ head: 1, commits: [commit(1), commit(2)] })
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

describe('Transaction', () => {
  it('applies changes to several fields and builds one commit request', () => {
    const classes = labels([1, 1, 2, 2], ['ground', 'stem'])
    const instances = labels([0, 1, 1, 0], ['7'])
    const transaction = new Transaction()
    expect(transaction.assign(3, classes, new Uint32Array([0, 1, 2]), 2)).toBe(2)
    // Points already in the group change nothing and add no change.
    expect(transaction.assign(3, classes, new Uint32Array([2]), 2)).toBe(0)
    const split = transaction.split(5, instances, new Uint32Array([0, 1]), '8')
    expect(split).toEqual({ group: 2, count: 2 })
    expect(transaction.assign(5, instances, new Uint32Array([2]), 0)).toBe(1)
    expect([...classes.groups]).toEqual([2, 2, 2, 2])
    expect([...instances.groups]).toEqual([2, 2, 0, 0])
    expect(transaction.count).toBe(5)
    expect(transaction.fields).toEqual([3, 5])
    const { points, ...request } = transaction.request('fix')
    expect(request).toEqual({
      kind: 'commit',
      message: 'fix',
      changes: [
        { field: 3, to: { label: 'stem' }, count: 3 },
        { field: 5, to: { label: '8' }, count: 2 },
        { field: 5, to: 'unassigned', count: 1 },
      ],
    })
    expect([...points!]).toEqual([0, 1, 2, 0, 1, 2])
    expect([...transaction.changes[1].affected].sort()).toEqual([0, 1, 2])

    // Undoing applies the changes backwards.
    for (const change of [...transaction.changes].reverse()) {
      ;(change.field === 3 ? classes : instances).apply(change, 'before')
    }
    expect([...classes.groups]).toEqual([1, 1, 2, 2])
    expect([...instances.groups]).toEqual([0, 1, 1, 0])
  })

  it('refuses a group the field does not have', () => {
    expect(() => new Transaction().assign(0, labels([1], ['a']), new Uint32Array([0]), 4)).toThrow()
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
