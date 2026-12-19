import { hexColor, type Rgb } from './class-schema'

export type ActionClass = { group: number; name: string; color: Rgb; key?: string }
export type ActionNeighbour = { group: number; label: string; color: Rgb; key?: string }
/**
 * An instance that touches the selection: `touching` of its `of` points lie within `reach`
 * metres of a point of it; `about` when counted on a sample. `key` names the neighbour key
 * that moves there too.
 */
export type ActionTouch = ActionNeighbour & { touching: number; of: number; reach: number; about?: boolean; suggested?: boolean }
/** The selected points of one class or instance. */
export type MakeupEntry = { group: number; name: string; color: Rgb; count: number; unassigned?: boolean }
/**
 * What the selection is made of: one entry per class or instance, most first. `focus` is the
 * instance in focus, if the selection takes points of others too; `open` shows the list.
 */
export type Makeup = {
  entries: MakeupEntry[]; noun: 'classes' | 'instances'; focus?: MakeupEntry; open: boolean; all?: boolean
  /** The instance in focus, when the selection holds none of its points. */
  missing?: string
}

/** What the bar offers, derived from the current selection. */
export type ActionBarModel =
  | { kind: 'hidden' }
  /** Points are lassoed in Semantic mode. `area` is true while part of the cloud is isolated. */
  | { kind: 'classes'; count: number; classes: ActionClass[]; area?: boolean; makeup?: Makeup; escLeavesTool?: boolean }
  /** Points are lassoed in Instances mode. `labels` is false for fields that can't create or clear labels. */
  | {
    kind: 'instances'; count: number; labels: boolean; neighbours: ActionNeighbour[]; area?: boolean; makeup?: Makeup
    /** Esc leaves the tool before it clears the selection, so Clear shows no key. */
    escLeavesTool?: boolean
    /** The instance in focus, offered first under Move to while the selection holds points of others. */
    focus?: ActionNeighbour
    /**
     * The instances that touch the selection most, offered in a row above the bar, so the bar's
     * buttons stay in place when they arrive; undefined while they are being found.
     */
    touching?: ActionTouch[]
  }
  /** An instance is selected in the view, without a lasso. `splitTrees` offers Split into trees. */
  | { kind: 'instance'; label: string; count: number; splitTrees?: boolean }
  /**
   * Split into trees runs on an instance: its trees in seed order, with their point counts once
   * the preview has them, and the points no path reached, which went to the nearest tree.
   */
  | { kind: 'trees'; label: string; seeds: number; trees: { color: Rgb; count?: number }[]; unreached: number; working: boolean; canApply: boolean }
  /** A move waits for its destination. */
  | { kind: 'move'; count: number }

export type Action = 'assign' | 'neighbour' | 'move' | 'split' | 'unassign' | 'clear' | 'cancel-move' | 'merge' | 'hide' | 'hide-others' | 'isolate' | 'cut'
  | 'makeup' | 'makeup-more' | 'keep-only' | 'drop' | 'split-trees' | 'apply-trees' | 'cancel-trees'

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

/** Clear, with Esc as its key unless Esc would leave the tool first. */
function clearButton(escLeavesTool = false) {
  return escLeavesTool
    ? button('Clear', 'clear', undefined, { title: 'Clear the selection. Esc leaves the tool first, then clears it.' })
    : button('Clear', 'clear', 'Esc')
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

function swatch(color: Rgb) {
  const element = document.createElement('span')
  element.className = 'class-swatch'
  element.style.backgroundColor = hexColor(color)
  return element
}

/** How many points the selection holds, and, when it spans several labels, what of. */
function selectionCount(total: number, makeup: Makeup | undefined) {
  const items: Node[] = [count(counts.format(total) + ' selected')]
  if (makeup?.entries.length === 1) {
    // One label: say which, so a clean selection is confirmed without opening anything.
    const [only] = makeup.entries
    const all = document.createElement('span')
    all.className = 'makeup-all'
    all.title = 'Every selected point is ' + (makeup.noun === 'classes' ? 'in ' : 'of ') + only.name
    all.append('all ', swatch(only.color), only.name)
    items.push(all)
  }
  if (makeup?.missing) {
    const none = document.createElement('span')
    none.className = 'makeup-all'
    none.title = 'The selection holds no points of ' + makeup.missing + ', the instance in focus'
    none.textContent = 'none of ' + makeup.missing
    items.push(none)
  }
  if (!makeup || makeup.entries.length < 2) return items
  const { entries, noun, focus, open, all } = makeup
  const toggle = button('', 'makeup', undefined, {
    title: entries.map(entry => entry.name + ': ' + counts.format(entry.count)).join('\n'),
  })
  toggle.className = 'makeup-toggle'
  toggle.setAttribute('aria-expanded', String(open))
  if (focus) {
    const others = total - focus.count
    toggle.dataset.warning = 'true'
    // Unassigned points are not another instance; they are named as such.
    const unassigned = entries.some(entry => entry.unassigned && entry !== focus)
    const kinds = entries.filter(entry => !entry.unassigned && entry !== focus).length
    const from = kinds ? 'from ' + kinds + ' other ' + (kinds === 1 ? (noun === 'classes' ? 'class' : 'instance') : noun) : ''
    toggle.append('⚠ ' + counts.format(others) + ' ' + (from && unassigned ? from + ' and unassigned' : from || 'unassigned') + ' ▾')
    const only = button('Only ' + focus.name, 'keep-only', undefined, { title: 'Keep only the points of ' + focus.name + ' in the selection' })
    only.dataset.group = String(focus.group)
    items.push(toggle, only)
  } else {
    toggle.append('from ' + entries.length + ' ' + noun + ' ▾')
    items.push(toggle)
  }
  if (open) {
    const list = document.createElement('div')
    list.className = 'makeup-list'
    for (const entry of all ? entries : entries.slice(0, MAKEUP_ROWS)) {
      const row = document.createElement('div')
      row.className = 'makeup-row'
      const name = document.createElement('span')
      name.className = 'makeup-name'
      name.append(swatch(entry.color), entry.name)
      const amount = document.createElement('span')
      amount.className = 'muted'
      amount.textContent = counts.format(entry.count)
      const only = button('Only', 'keep-only', undefined, { title: 'Keep only the points of ' + entry.name })
      const drop = button('Remove', 'drop', undefined, { title: 'Take the points of ' + entry.name + ' out of the selection' })
      only.dataset.group = drop.dataset.group = String(entry.group)
      row.append(name, amount, only, drop)
      list.append(row)
    }
    if (entries.length > MAKEUP_ROWS && !all) {
      const more = button('Show ' + (entries.length - MAKEUP_ROWS) + ' more', 'makeup-more', undefined, {
        title: 'List every ' + (noun === 'classes' ? 'class' : 'instance') + ' in the selection',
      })
      more.className = 'makeup-more'
      list.append(more)
    }
    items.push(list)
  }
  return items
}

const MAKEUP_ROWS = 8

/** A Move to button for the instance in focus or one of its neighbours. */
function moveButton(entry: ActionNeighbour, focused: boolean) {
  const element = button('', 'neighbour', undefined, {
    title: 'Instance ' + entry.label + (focused ? ', the one in focus' : '') + (entry.key ? ' (' + entry.key + ')' : ''),
  })
  element.dataset.group = String(entry.group)
  element.className = 'action-class'
  if (focused) element.dataset.focus = 'true'
  element.replaceChildren(...(entry.key ? [key(entry.key)] : []), swatch(entry.color), entry.label)
  if (entry.key) element.setAttribute('aria-keyshortcuts', entry.key)
  return element
}

/**
 * The row above the bar: the instances the selection touches, most first, or while they are
 * being found, a line that says so, so the row takes its place at once.
 */
function renderTouching(row: HTMLElement, model: ActionBarModel) {
  const touching = model.kind === 'instances' ? model.touching : []
  row.hidden = model.kind !== 'instances' || touching?.length === 0
  if (row.hidden) return row.replaceChildren()
  const label = document.createElement('span')
  label.className = 'action-label'
  if (!touching) {
    label.textContent = 'Finding the instances the selection touches…'
    return row.replaceChildren(label)
  }
  // The row says how many points a click moves: each button's count is only how many touch it.
  label.textContent = touching.length ? 'Move all ' + counts.format(touching[0].of) + ' to' : 'Touches'
  const focus = model.kind === 'instances' ? model.focus?.group : undefined
  row.replaceChildren(label, ...touching.map(entry => touchButton(entry, entry.group === focus)))
}

/** Below this share of the selection touching an instance, its suggestion is a guess: it looks faint. */
export const WEAK_TOUCH = 0.05

/**
 * A Move to button for an instance the selection touches, with how many selected points touch it.
 * It shows no key: the neighbour keys keep naming the neighbours, and the title says when one of
 * them moves there too.
 */
function touchButton(entry: ActionTouch, focused: boolean) {
  const amount = (entry.about ? 'about ' : '') + counts.format(entry.touching)
  const weak = entry.touching < entry.of * WEAK_TOUCH
  const element = button('', 'neighbour', undefined, {
    title: 'Instance ' + entry.label + (focused ? ', the one in focus,' : '') + ' touches the selection: ' + amount + ' of the '
      + counts.format(entry.of) + ' selected points lie within ' + entry.reach + ' m of its points.'
      + (weak ? ' That is few of them, so look before you move them.' : '') + ' Click to move all '
      + counts.format(entry.of) + ' selected points to it' + (entry.key ? ' (or press ' + entry.key + ')' : '') + '; Shift+click also commits.',
  })
  element.dataset.group = String(entry.group)
  element.dataset.touch = 'true'
  element.className = 'action-class'
  if (focused) element.dataset.focus = 'true'
  if (weak) element.dataset.weak = 'true'
  const detail = document.createElement('span')
  detail.className = 'touch-count'
  detail.textContent = '· ' + amount + (entry.touching === 1 && !entry.about ? ' touches it' : ' touch it')
  element.replaceChildren(swatch(entry.color), entry.label, detail)
  // T, the suggested fix, moves the selection here.
  if (entry.suggested) element.append(key('T'))
  return element
}

/**
 * Renders the floating bar with the fixes that apply to the selection, and above it, in
 * `above`, the instances the selection touches. Buttons carry `data-action` (and
 * `data-group` for classes); the caller handles clicks.
 */
export function renderActionBar(bar: HTMLElement, model: ActionBarModel, above?: HTMLElement) {
  bar.hidden = model.kind === 'hidden'
  if (above) renderTouching(above, model)
  const items: Node[] = []
  const separator = () => Object.assign(document.createElement('span'), { className: 'action-separator' })
  switch (model.kind) {
    case 'hidden':
      break
    case 'classes': {
      items.push(...selectionCount(model.count, model.makeup), separator())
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
      items.push(separator(), ...hideButtons(model.area), clearButton(model.escLeavesTool))
      break
    }
    case 'instances':
      items.push(...selectionCount(model.count, model.makeup), separator())
      if (model.neighbours.length || model.focus) {
        const label = document.createElement('span')
        label.className = 'action-label'
        label.textContent = 'Move to'
        items.push(label)
        // First the instance in focus, then, after "or", its neighbours. What the selection
        // touches is offered above the bar.
        const lead = model.focus ? [moveButton(model.focus, true)] : []
        items.push(...lead)
        if (lead.length && model.neighbours.length) {
          const divider = document.createElement('span')
          divider.className = 'action-label'
          divider.textContent = 'or'
          items.push(divider)
        }
        for (const entry of model.neighbours) items.push(moveButton(entry, false))
        items.push(separator())
      }
      items.push(
        button(model.neighbours.length ? 'Other…' : 'Move to…', 'move', 'M', { title: 'Click the instance to move the points to' }),
        button('New instance', 'split', 'N', { disabled: !model.labels, title: model.labels ? '' : 'Needs an integer LAS Extra Bytes field.' }),
        button('Unassign', 'unassign', 'Del', { disabled: !model.labels, title: model.labels ? '' : 'Needs an integer LAS Extra Bytes field.' }),
        separator(), ...hideButtons(model.area), clearButton(model.escLeavesTool),
      )
      break
    case 'instance':
      items.push(
        count('Instance ' + model.label + ' · ' + counts.format(model.count) + ' points'), separator(),
        button('Merge into…', 'merge', 'M', { title: 'Move all points of this instance to another instance' }),
        ...(model.splitTrees ? [button('Split into trees…', 'split-trees', undefined, {
          title: 'Click a point on the stem of each tree this instance holds; each point goes to the tree it reaches by the shortest path',
        })] : []),
        button('Isolate', 'isolate', 'Shift+H', { title: "Work on this instance only: the rest of the cloud fades and can't be edited" }),
      )
      break
    case 'trees': {
      items.push(count('Split instance ' + model.label), separator())
      if (model.seeds < 2) {
        const help = document.createElement('span')
        help.className = 'action-label'
        help.textContent = model.seeds ? 'Click the stem of the next tree' : 'Click a point on the stem of each tree; the first keeps the ID'
        items.push(help)
      }
      model.trees.forEach((tree, index) => {
        const entry = document.createElement('span')
        entry.className = 'tree-count'
        entry.append(swatch(tree.color), 'Tree ' + (index + 1) + (tree.count === undefined ? '' : ': ' + counts.format(tree.count)))
        if (tree.count === 0) entry.title = 'No point goes to this seed: it shares a cube with an earlier seed, or lies too close to one.'
        items.push(entry)
      })
      if (model.working) items.push(count('working…'))
      else if (model.unreached && model.seeds >= 2) {
        const loose = document.createElement('span')
        loose.className = 'action-label'
        loose.title = 'Parts of the instance that no path from a seed reaches go, whole, to the tree with the nearest point.'
        loose.textContent = counts.format(model.unreached) + ' in loose parts → nearest tree'
        items.push(loose)
      }
      items.push(separator(), button('Apply', 'apply-trees', 'Enter', {
        disabled: !model.canApply,
        title: model.canApply ? 'Split the instance as shown, as one edit' : 'Click at least two stems first',
      }), button('Cancel', 'cancel-trees', 'Esc'))
      break
    }
    case 'move':
      items.push(
        count('Click the instance that gets the ' + counts.format(model.count) + ' points, or pick it in a list'), separator(),
        button('Cancel', 'cancel-move', 'Esc'),
      )
      break
  }
  bar.replaceChildren(...items)
}
