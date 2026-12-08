/** What the Areas menu offers. */
export type AreasMenuModel = {
  /** True while part of the plot is isolated, so it can be saved. */
  canSave: boolean
  /** The saved area the current one came from, if it changed since. */
  update?: string
  areas: { id: number; name: string; points: number; current: boolean }[]
  /** What A does now: show the whole plot, or go back to the area left last. */
  toggle?: 'whole' | 'back'
}

/** Names the action of a menu button; `data-area` holds the saved area's id. */
export type AreasMenuAction = 'save' | 'update' | 'go' | 'rename' | 'delete' | 'toggle'

const counts = new Intl.NumberFormat()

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
  const items: Node[] = [
    item('Save area…', 'save', {
      disabled: !model.canSave,
      title: model.canSave ? 'Save the isolated area and the camera under a name' : 'Isolate part of the plot first (Shift+H or R)',
    }),
  ]
  if (model.update) {
    items.push(item('Update “' + model.update + '”', 'update', { title: 'Replace the saved area with the current one and the camera' }))
  }
  if (model.toggle) {
    const toggle = item(model.toggle === 'whole' ? 'Show the whole plot' : 'Back to the area', 'toggle')
    toggle.append(key('A'))
    toggle.setAttribute('aria-keyshortcuts', 'A')
    items.push(toggle)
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
    go.replaceChildren(name, size)
    const rename = item('✎', 'rename', { title: 'Rename ' + area.name })
    rename.setAttribute('aria-label', 'Rename ' + area.name)
    rename.dataset.area = String(area.id)
    const remove = item('✕', 'delete', { title: 'Delete ' + area.name })
    remove.setAttribute('aria-label', 'Delete ' + area.name)
    remove.dataset.area = String(area.id)
    row.append(go, rename, remove)
    items.push(row)
  }
  menu.replaceChildren(...items)
}
