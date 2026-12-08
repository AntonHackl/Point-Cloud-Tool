import { describe, expect, it } from 'vitest'
import type { EditRequest } from './edit-sync'
import { Editing, OutOfSync } from './editing'
import { Edit } from './history'
import { InstanceEdits } from './instance-edits'

const points = (...values: number[]) => new Uint32Array(values)

/** An `Editing` over one field (0), with a fake server that records what it is sent. */
function setup(groups: number[], names: string[], fetched?: Uint32Array, changed = () => {}) {
  const field = new InstanceEdits(new Uint32Array(groups))
  names.forEach((label, index) => field.instances.set(index + 1, { label }))
  const sent: EditRequest[] = []
  const editing = new Editing({
    push: edit => sent.push(edit),
    flush: async () => true,
    fetchCommit: async () => {
      if (!fetched) throw Error('Nothing to fetch.')
      return fetched.slice().buffer
    },
    labels: id => id === 0 ? field : undefined,
    loadField: async () => {},
    changed,
  }, 0)
  editing.reset({ field: 0, head: 0, commits: [], transaction: null })
  const edit = (selection: Uint32Array, group: number, message: string) => {
    const change = new Edit()
    change.assign(0, field, selection, group)
    editing.edit(change, message, 'class', { selection })
    return change
  }
  return { field, sent, editing, edit, groups: () => [...field.groups] }
}

describe('Editing', () => {
  it('moves back and forth over the steps of a transaction and commits their net change', async () => {
    const { sent, editing, edit, groups } = setup([1, 1, 2, 2], ['a', 'b'])
    editing.select({ selection: points(0, 1) }, { selection: points() }, 'Lasso')
    expect(sent).toEqual([])
    edit(points(0, 1), 2, 'to b')
    edit(points(0), 1, 'back to a')
    expect(groups()).toEqual([1, 2, 2, 2])
    expect(editing.transaction?.cursor).toBe(3)
    // Commits stay out of reach while the transaction is open.
    expect(editing.undoTarget).toBeUndefined()
    expect(editing.autoMessage()).toBe('2 class changes · 1 point')

    expect((await editing.back())?.message).toBe('back to a')
    expect(groups()).toEqual([2, 2, 2, 2])
    const moved = await editing.back()
    expect(groups()).toEqual([1, 1, 2, 2])
    // The selection after the lasso step comes back, ready for another try.
    expect([...moved!.view!.selection]).toEqual([0, 1])
    expect((await editing.back())?.changes).toEqual([])
    expect(editing.transaction?.cursor).toBe(0)
    // At the start of the transaction, back does nothing.
    expect(await editing.back()).toBeUndefined()
    expect(sent.slice(2)).toEqual([{ field: 0, kind: 'back', step: 2 }, { field: 0, kind: 'back', step: 1 }])

    await editing.forward()
    await editing.forward()
    await editing.forward()
    expect(groups()).toEqual([1, 2, 2, 2])
    const result = await editing.commit('')
    expect(result?.commit).toMatchObject({ message: '2 class changes · 1 point', points: 1 })
    expect(sent.at(-1)).toEqual({ field: 0, kind: 'commit', message: '2 class changes · 1 point' })
    expect(editing.transaction).toBeUndefined()
    expect(editing.history.head).toBe(1)

    await editing.undo('undo')
    expect(groups()).toEqual([1, 1, 2, 2])
    expect(sent.at(-1)).toEqual({ field: 0, kind: 'undo', commit: result!.commit!.id })
    await editing.undo('redo')
    expect(groups()).toEqual([1, 2, 2, 2])
  })

  it('drops the steps after the cursor when a new step is taken', async () => {
    const { editing, edit, groups } = setup([1, 1], ['a', 'b'])
    edit(points(0), 2, 'first')
    edit(points(1), 2, 'second')
    await editing.back()
    edit(points(1), 1, 'other')
    expect(editing.transaction?.steps.map(step => step.message)).toEqual(['first', 'other'])
    expect(editing.forwardTarget).toBeUndefined()
    expect(groups()).toEqual([2, 1])
  })

  it('closes a transaction that only changed the selection without telling the server', async () => {
    const { sent, editing } = setup([1], ['a'])
    editing.select({ selection: points(0) }, { selection: points() }, 'Lasso')
    expect(await editing.commit()).toEqual({})
    expect(editing.transaction).toBeUndefined()
    expect(editing.history.commits).toEqual([])
    expect(sent).toEqual([])
  })

  it('changes the area back and forth only over the steps that changed it', async () => {
    const { editing, edit } = setup([1, 1, 2], ['a', 'b'])
    const isolated = points(0, 1)
    const extended = points(0, 1, 2)
    editing.select({ selection: isolated }, { selection: points() }, 'Isolated', { after: isolated })
    edit(points(0), 2, 'inside')
    editing.select({ selection: points() }, { selection: points() }, 'Extended', { before: isolated, after: extended })
    expect(await editing.back()).toMatchObject({ view: { selection: points() }, area: { from: extended, to: isolated } })
    const edited = await editing.back()
    expect(edited?.view).toEqual({ selection: isolated })
    expect(edited).not.toHaveProperty('area')
    expect(await editing.back()).toMatchObject({ view: { selection: points() }, area: { from: isolated, to: undefined } })
    expect((await editing.forward())?.area).toEqual({ from: undefined, to: isolated })
  })

  it('leaves the area out of commits and discards', async () => {
    const { editing, edit } = setup([1, 1, 2], ['a', 'b'])
    editing.select({ selection: points(0) }, { selection: points() }, 'Isolated', { after: points(0) })
    edit(points(0), 2, 'inside')
    expect(await editing.discard()).not.toHaveProperty('area')
  })

  it('lists the points the open transaction changes, without ones changed back', async () => {
    const { editing, edit } = setup([1, 1, 1, 2], ['a', 'b'])
    expect(await editing.changedPoints()).toBeUndefined()
    edit(points(0, 1, 2), 2, 'to b')
    edit(points(1), 1, 'back to a')
    expect([...await editing.changedPoints() ?? []]).toEqual([0, 2])
    await editing.back()
    expect([...await editing.changedPoints() ?? []]).toEqual([0, 1, 2])
    const step = editing.transaction!.steps[0] as { id: number }
    expect([...await editing.pointsChangedBy(step)]).toEqual([0, 1, 2])
  })

  it('discards every applied step', async () => {
    const { sent, editing, edit, groups } = setup([1, 1, 2], ['a', 'b'])
    edit(points(0), 2, 'first')
    edit(points(1, 2), 1, 'second')
    edit(points(2), 2, 'third')
    await editing.back()
    expect(editing.changesLabels).toBe(true)
    const moved = await editing.discard()
    expect(groups()).toEqual([1, 1, 2])
    expect(moved?.view).toEqual({ selection: points() })
    expect(sent.at(-1)).toEqual({ field: 0, kind: 'discard' })
    expect(editing.transaction).toBeUndefined()
  })

  it('gets the changes of steps made before the plot was opened from the server', async () => {
    // One change: field 0, group after 2, one point (0), which was in group 1.
    const { sent, editing, groups } = setup([2, 1], ['a', 'b'], points(1, 0, 2, 1, 0, 1))
    editing.reset({
      field: 0,
      head: 0,
      commits: [],
      transaction: { cursor: 1, steps: [{ id: 7, message: 'earlier', time: 1, fields: [0], points: 1 }] },
    })
    expect(editing.backTarget?.message).toBe('earlier')
    await editing.back()
    expect(groups()).toEqual([1, 1])
    expect(sent).toEqual([{ field: 0, kind: 'back', step: 7 }])
  })

  it('counts the points of steps made before the plot was opened once their changes are fetched', async () => {
    let changed!: () => void
    const done = new Promise<void>(resolve => { changed = resolve })
    const { editing } = setup([2, 1], ['a', 'b'], points(1, 0, 2, 1, 0, 1), () => changed())
    editing.reset({
      field: 0,
      head: 0,
      commits: [],
      transaction: { cursor: 1, steps: [{ id: 7, message: 'earlier', time: 1, fields: [0], points: 1 }] },
    })
    expect(editing.netPoints()).toBeUndefined()
    editing.loadSummary()
    await done
    expect(editing.netPoints()).toBe(1)
  })

  it('names a commit as a checkpoint and removes the name', async () => {
    const { sent, editing, edit } = setup([1, 2], ['a', 'b'])
    edit(points(0), 2, 'to b')
    const { commit } = (await editing.commit(''))!
    const revision = editing.revision
    editing.name(commit!, '  first pass ')
    expect(editing.history.commits[0].name).toBe('first pass')
    expect(editing.revision).not.toBe(revision)
    editing.name(commit!, '')
    expect(editing.history.commits[0].name).toBeUndefined()
    expect(sent.slice(-2)).toEqual([
      { field: 0, kind: 'name', commit: commit!.id, message: 'first pass' },
      { field: 0, kind: 'name', commit: commit!.id, message: '' },
    ])
  })

  it('refuses a change to a group the viewer does not know', async () => {
    const { editing } = setup([1], ['a'], points(1, 0, 9, 1, 0, 1))
    editing.reset({ field: 0, head: 1, commits: [{ id: 3, message: 'odd', time: null, fields: [0], points: 1 }], transaction: null })
    await expect(editing.undo('undo')).rejects.toBeInstanceOf(OutOfSync)
  })
})
