/** What the Areas menu offers. */
export type AreasMenuModel = {
  /** True while part of the plot is isolated, so it can be saved. */
  canSave: boolean
  /** The saved area the current one came from, if it changed since. */
  update?: string
  areas: { id: number; name: string; points: number; current: boolean; done: boolean; changed: boolean }[]
  /** What A does now: show the whole plot, or go back to the area left last. */
  toggle?: 'whole' | 'back'
  /** The field that done marks are for: the edited one. Without it, areas can't be marked done. */
  field?: string
  /** How much of the plot the areas done for the field cover, once known. */
  coverage?: { points: number; total: number; areas: number }
  /** True while the points in no done area are highlighted. */
  showingLeft: boolean
}

/** Names the action of a menu button; `data-area` holds the saved area's id. */
export type AreasMenuAction = 'save' | 'update' | 'go' | 'rename' | 'delete' | 'toggle' | 'done' | 'isolate-left' | 'show-left'

const counts = new Intl.NumberFormat()

/** A share as a percentage that only shows 100 % when it is complete. */
export function percent(part: number, total: number) {
  if (!total) return '0 %'
  const value = part / total * 100
  const shown = part < total ? Math.min(Math.floor(value * 10) / 10, 99.9) : 100
  return shown.toLocaleString(undefined, { maximumFractionDigits: 1 }) + ' %'
}

function item(label: string, action: AreasMenuAction, extra: Partial<HTMLButtonElement> = {}) {
  const button = document.createElement('button')
  button.type = 'button'
  button.setAttribute('role', 'menuitem')
  button.dataset.action = action
  button.append(label)
  Object.assign(button, extra)
  return button
}

function key(value: string) {
  const element = document.createElement('kbd')
  element.textContent = value
  element.setAttribute('aria-hidden', 'true')
  return element
}

/** Renders the list of saved areas with save, update, rename, and delete. The caller handles clicks. */
export function renderAreasMenu(menu: HTMLElement, model: AreasMenuModel) {
  const items: Node[] = []
  if (model.field) {
    const coverage = document.createElement('p')
    coverage.className = 'areas-coverage'
    const done = model.areas.filter(area => area.done).length
    coverage.textContent = model.coverage
      ? model.field + ': ' + percent(model.coverage.points, model.coverage.total) + ' of the points in done areas · '
        + done + ' of ' + model.areas.length + ' areas done'
      : model.field + ': ' + done + ' of ' + model.areas.length + ' areas done'
    items.push(coverage)
  }
  items.push(
    item('Save area…', 'save', {
      disabled: !model.canSave,
      title: model.canSave ? 'Save the isolated area and the camera under a name' : 'Isolate part of the plot first (Shift+H or R)',
    }),
  )
  if (model.update) {
    items.push(item('Update “' + model.update + '”', 'update', { title: 'Replace the saved area with the current one and the camera' }))
  }
  if (model.toggle) {
    const toggle = item(model.toggle === 'whole' ? 'Show the whole plot' : 'Back to the area', 'toggle')
    toggle.append(key('A'))
    toggle.setAttribute('aria-keyshortcuts', 'A')
    items.push(toggle)
  }
  if (model.field) {
    items.push(
      item('Isolate what’s left', 'isolate-left', { title: 'Make every point outside the areas done for ' + model.field + ' the area, to cut the next chunk from it' }),
      item('Show what’s left', 'show-left', { title: 'Highlight the points outside the areas done for ' + model.field }),
    )
    ;(items.at(-1) as HTMLElement).setAttribute('aria-pressed', String(model.showingLeft))
  }
  items.push(document.createElement('hr'))
  if (!model.areas.length) {
    const empty = document.createElement('p')
    empty.className = 'areas-empty'
    empty.textContent = 'No saved areas yet. Isolate part of the plot, then save it to come back to it.'
    items.push(empty)
  }
  for (const area of model.areas) {
    const row = document.createElement('div')
    row.className = 'area-row'
    row.dataset.done = String(area.done)
    row.setAttribute('role', 'none')
    const go = item('', 'go', { title: 'Go to this area and its view' })
    go.className = 'area-go'
    go.dataset.area = String(area.id)
    if (area.current) go.setAttribute('aria-current', 'true')
    const name = document.createElement('span')
    name.className = 'area-name'
    name.textContent = area.name
    const size = document.createElement('span')
    size.className = 'area-points'
    size.textContent = counts.format(area.points)
    go.replaceChildren(name)
    if (area.changed) {
      const changed = document.createElement('span')
      changed.className = 'area-changed'
      changed.textContent = 'changed'
      changed.title = 'Labels in this area changed after it was marked done'
      go.append(changed)
    }
    go.append(size)
    const done = item('✓', 'done', {
      disabled: !model.field,
      title: !model.field ? 'Choose a field to edit first'
        : area.changed ? 'Done for ' + model.field + ', but labels changed since. Click to confirm it is still done'
        : area.done ? 'Done for ' + model.field + '. Click to mark it not done'
        : 'Mark done for ' + model.field,
    })
    done.className = 'area-done'
    done.setAttribute('aria-label', (area.done ? 'Done: ' : 'Mark done: ') + area.name)
    done.setAttribute('aria-pressed', String(area.done))
    done.dataset.area = String(area.id)
    const rename = item('✎', 'rename', { title: 'Rename ' + area.name })
    rename.setAttribute('aria-label', 'Rename ' + area.name)
    rename.dataset.area = String(area.id)
    const remove = item('✕', 'delete', { title: 'Delete ' + area.name })
    remove.setAttribute('aria-label', 'Delete ' + area.name)
    remove.dataset.area = String(area.id)
    row.append(done, go, rename, remove)
    items.push(row)
  }
  menu.replaceChildren(...items)
}
