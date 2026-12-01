/** One entry of the command search. */
export type PaletteItem = {
  label: string
  /** The keyboard shortcut, shown on the right. */
  keys?: string
  /** A group name, shown before the label, such as "Assign" or "Go to". */
  section?: string
  run(): void
}

/**
 * Scores how well a query matches a label: every word of the query must start a
 * word of the label or appear inside it. Higher is better; undefined means no match.
 */
export function matchScore(query: string, label: string) {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean)
  if (!words.length) return 0
  const text = label.toLowerCase()
  const starts = new Set([0])
  for (let i = 1; i < text.length; i++) if (/[\s→(/:·-]/.test(text[i - 1])) starts.add(i)
  let score = 0
  for (const word of words) {
    let index = text.indexOf(word)
    if (index < 0) return undefined
    let atStart = starts.has(index)
    while (!atStart) {
      const next = text.indexOf(word, index + 1)
      if (next < 0) break
      index = next
      atStart = starts.has(index)
    }
    score += atStart ? 3 : 1
    if (index === 0) score += 1
  }
  return score
}

/** Filters and orders items for a query. Without a query, keeps the given order. */
export function filterItems(items: readonly PaletteItem[], query: string) {
  if (!query.trim()) return [...items]
  const scored = items.flatMap((item, order) => {
    const score = matchScore(query, (item.section ? item.section + ' ' : '') + item.label)
    return score === undefined ? [] : [{ item, score, order }]
  })
  return scored.sort((a, b) => b.score - a.score || a.order - b.order).map(entry => entry.item)
}

const MAX_SHOWN = 60

/** Opens the command search. Arrow keys pick, Enter runs, Escape closes. */
export function openPalette(items: readonly PaletteItem[]) {
  const dialog = document.createElement('dialog')
  dialog.className = 'palette'
  dialog.setAttribute('aria-label', 'Search commands')
  const input = document.createElement('input')
  input.type = 'search'
  input.placeholder = 'Search commands, classes, instances…'
  input.setAttribute('aria-label', 'Search commands')
  input.setAttribute('aria-controls', 'palette-results')
  input.autocomplete = 'off'
  const list = document.createElement('ul')
  list.id = 'palette-results'
  list.setAttribute('role', 'listbox')
  const empty = document.createElement('p')
  empty.className = 'muted palette-empty'
  empty.textContent = 'Nothing matches.'
  dialog.append(input, list, empty)

  let shown: PaletteItem[] = []
  let active = 0
  const close = () => {
    dialog.close()
    dialog.remove()
  }
  const run = (item: PaletteItem | undefined) => {
    if (!item) return
    close()
    item.run()
  }
  const render = () => {
    shown = filterItems(items, input.value).slice(0, MAX_SHOWN)
    active = Math.min(active, Math.max(0, shown.length - 1))
    empty.hidden = shown.length > 0
    list.replaceChildren(...shown.map((item, index) => {
      const row = document.createElement('li')
      row.setAttribute('role', 'option')
      row.setAttribute('aria-selected', String(index === active))
      if (item.section) {
        const section = document.createElement('span')
        section.className = 'palette-section'
        section.textContent = item.section
        row.append(section)
      }
      const label = document.createElement('span')
      label.className = 'palette-label'
      label.textContent = item.label
      row.append(label)
      if (item.keys) {
        const keys = document.createElement('kbd')
        keys.textContent = item.keys
        row.append(keys)
      }
      row.addEventListener('mousedown', event => event.preventDefault())
      row.addEventListener('click', () => run(item))
      row.addEventListener('mousemove', () => {
        if (active === index) return
        active = index
        for (const [i, other] of [...list.children].entries()) other.setAttribute('aria-selected', String(i === active))
      })
      return row
    }))
    list.children[active]?.scrollIntoView({ block: 'nearest' })
  }
  input.addEventListener('input', () => {
    active = 0
    render()
  })
  input.addEventListener('keydown', event => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      if (!shown.length) return
      active = (active + (event.key === 'ArrowDown' ? 1 : -1) + shown.length) % shown.length
      render()
    } else if (event.key === 'Enter') {
      event.preventDefault()
      run(shown[active])
    }
  })
  dialog.addEventListener('cancel', event => {
    event.preventDefault()
    close()
  })
  dialog.addEventListener('click', event => {
    if (event.target === dialog) close()
  })
  document.body.append(dialog)
  dialog.showModal()
  render()
  input.focus()
}
