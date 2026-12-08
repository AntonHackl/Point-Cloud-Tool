import { hexColor, type Rgb } from './class-schema'

export type ActionClass = { group: number; name: string; color: Rgb; key?: string }
export type ActionNeighbour = { group: number; label: string; color: Rgb; key?: string }

/** What the bar offers, derived from the current selection. */
export type ActionBarModel =
  | { kind: 'hidden' }
  /** Points are lassoed in Semantic mode. `area` is true while part of the cloud is isolated. */
  | { kind: 'classes'; count: number; classes: ActionClass[]; area?: boolean }
  /** Points are lassoed in Instances mode. `labels` is false for fields that can't create or clear labels. */
  | { kind: 'instances'; count: number; labels: boolean; neighbours: ActionNeighbour[]; area?: boolean }
  /** An instance is selected in the view, without a lasso. */
  | { kind: 'instance'; label: string; count: number }
  /** A move waits for its destination. */
  | { kind: 'move'; count: number }

export type Action = 'assign' | 'neighbour' | 'move' | 'split' | 'unassign' | 'clear' | 'cancel-move' | 'merge' | 'hide' | 'hide-others' | 'isolate' | 'cut'

const counts = new Intl.NumberFormat()

function key(value: string) {
  const element = document.createElement('kbd')
  element.textContent = value
  element.setAttribute('aria-hidden', 'true')
  return element
}

function button(label: string, action: Action, shortcut?: string, extra: Partial<HTMLButtonElement> = {}) {
  const element = document.createElement('button')
  element.type = 'button'
  element.dataset.action = action
  element.append(label)
  if (shortcut) {
    element.append(key(shortcut))
    element.setAttribute('aria-keyshortcuts', shortcut === 'Del' ? 'Delete' : shortcut)
  }
  Object.assign(element, extra)
  return element
}

function hideButtons(area = false) {
  return [
    button('Hide', 'hide', 'H', { title: 'Hide the selected points' }),
    button('Isolate', 'isolate', 'Shift+H', { title: 'Work on the selection only: the rest of the cloud fades and can\'t be edited' }),
    button('Cut', 'cut', 'R', { title: area ? 'Take the selected points out of the isolated area; they fade into the context' : 'Cut the selected points away: the rest of the cloud becomes the area you work in, and they fade into the context' }),
  ]
}

function count(text: string) {
  const element = document.createElement('span')
  element.className = 'action-count'
  element.textContent = text
  return element
}

/**
 * Renders the floating bar with the fixes that apply to the selection. Buttons
 * carry `data-action` (and `data-group` for classes); the caller handles clicks.
 */
export function renderActionBar(bar: HTMLElement, model: ActionBarModel) {
  bar.hidden = model.kind === 'hidden'
  const items: Node[] = []
  const separator = () => Object.assign(document.createElement('span'), { className: 'action-separator' })
  switch (model.kind) {
    case 'hidden':
      break
    case 'classes': {
      items.push(count(counts.format(model.count) + ' selected'), separator())
      const label = document.createElement('span')
      label.className = 'action-label'
      label.textContent = 'Assign'
      items.push(label)
      for (const entry of model.classes) {
        const element = button('', 'assign', undefined, { title: entry.name + (entry.key ? ' (' + entry.key + ')' : '') })
        element.dataset.group = String(entry.group)
        element.className = 'action-class'
        const swatch = document.createElement('span')
        swatch.className = 'class-swatch'
        swatch.style.backgroundColor = hexColor(entry.color)
        element.replaceChildren(...(entry.key ? [key(entry.key)] : []), swatch, entry.name)
        if (entry.key) element.setAttribute('aria-keyshortcuts', entry.key)
        items.push(element)
      }
      items.push(separator(), ...hideButtons(model.area), button('Clear', 'clear', 'Esc'))
      break
    }
    case 'instances':
      items.push(count(counts.format(model.count) + ' selected'), separator())
      if (model.neighbours.length) {
        const label = document.createElement('span')
        label.className = 'action-label'
        label.textContent = 'Move to'
        items.push(label)
        for (const entry of model.neighbours) {
          const element = button('', 'neighbour', undefined, { title: 'Instance ' + entry.label + (entry.key ? ' (' + entry.key + ')' : '') })
          element.dataset.group = String(entry.group)
          element.className = 'action-class'
          const swatch = document.createElement('span')
          swatch.className = 'class-swatch'
          swatch.style.backgroundColor = hexColor(entry.color)
          element.replaceChildren(...(entry.key ? [key(entry.key)] : []), swatch, entry.label)
          if (entry.key) element.setAttribute('aria-keyshortcuts', entry.key)
          items.push(element)
        }
        items.push(separator())
      }
      items.push(
        button(model.neighbours.length ? 'Other…' : 'Move to…', 'move', 'M', { title: 'Click the instance to move the points to' }),
        button('New instance', 'split', 'N', { disabled: !model.labels, title: model.labels ? '' : 'Needs an integer LAS Extra Bytes field.' }),
        button('Unassign', 'unassign', 'Del', { disabled: !model.labels, title: model.labels ? '' : 'Needs an integer LAS Extra Bytes field.' }),
        separator(), ...hideButtons(model.area), button('Clear', 'clear', 'Esc'),
      )
      break
    case 'instance':
      items.push(
        count('Instance ' + model.label + ' · ' + counts.format(model.count) + ' points'), separator(),
        button('Merge into…', 'merge', 'M', { title: 'Move all points of this instance to another instance' }),
        button('Isolate', 'isolate', 'Shift+H', { title: "Work on this instance only: the rest of the cloud fades and can't be edited" }),
      )
      break
    case 'move':
      items.push(
        count('Click the instance that gets the ' + counts.format(model.count) + ' points'), separator(),
        button('Cancel', 'cancel-move', 'Esc'),
      )
      break
  }
  bar.replaceChildren(...items)
}
