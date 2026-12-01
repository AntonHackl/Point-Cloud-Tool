import {
  CLASS_KEYS, classFile, hexColor, parseClassFile, parseHexColor, toDefinitions, validateClasses,
  type ClassDefinition, type ResolvedClass,
} from './class-schema'

export type ClassEditorOptions = {
  fieldName: string
  classes: ResolvedClass[]
  counts: ReadonlyMap<string, number>
  /** True when the list only holds defaults that were never saved. */
  isDefault: boolean
  onSave(classes: ClassDefinition[]): void
  onReset(): void
}

const counts = new Intl.NumberFormat()

function cell(...children: (Node | string)[]) {
  const td = document.createElement('td')
  td.append(...children)
  return td
}

/** Opens a modal dialog to name, color, and assign keys to the classes of one field. */
export function openClassEditor(options: ClassEditorOptions) {
  const dialog = document.createElement('dialog')
  dialog.className = 'class-editor'
  dialog.setAttribute('aria-labelledby', 'class-editor-title')
  const form = document.createElement('form')
  form.method = 'dialog'
  const title = document.createElement('h2')
  title.id = 'class-editor-title'
  title.textContent = 'Classes of ' + options.fieldName
  const hint = document.createElement('p')
  hint.className = 'muted'
  hint.textContent = 'Names, colors, and keys are saved with the project. Press a class key to pick that class.'
  const table = document.createElement('table')
  table.innerHTML = '<thead><tr><th>Color</th><th>Value</th><th>Name</th><th>Key</th><th class="number">Points</th></tr></thead>'
  const body = document.createElement('tbody')
  table.append(body)
  const error = document.createElement('p')
  error.className = 'form-error'
  error.setAttribute('role', 'alert')

  let rows: ResolvedClass[] = options.classes.map(entry => ({ ...entry, color: [...entry.color] }))
  const render = () => {
    body.replaceChildren(...rows.map((entry, index) => {
      const row = document.createElement('tr')
      if (!entry.present) row.className = 'absent'
      const color = document.createElement('input')
      color.type = 'color'
      color.value = hexColor(entry.color)
      color.setAttribute('aria-label', 'Color of class ' + entry.value)
      color.addEventListener('input', () => { rows[index].color = parseHexColor(color.value) ?? rows[index].color })
      const name = document.createElement('input')
      name.type = 'text'
      name.value = entry.name
      name.maxLength = 64
      name.required = true
      name.setAttribute('aria-label', 'Name of class ' + entry.value)
      name.addEventListener('input', () => { rows[index].name = name.value })
      const key = document.createElement('select')
      key.setAttribute('aria-label', 'Key of class ' + entry.value)
      key.add(new Option('–', ''))
      for (const digit of CLASS_KEYS) key.add(new Option(digit, digit))
      key.value = entry.key ?? ''
      key.addEventListener('change', () => { rows[index].key = key.value || undefined })
      const value = document.createElement('code')
      value.textContent = entry.value
      const count = entry.present ? counts.format(options.counts.get(entry.value) ?? 0) : 'not in this plot'
      const points = cell(count)
      points.className = 'number muted'
      row.append(cell(color), cell(value), cell(name), cell(key), points)
      return row
    }))
  }
  render()

  const button = (label: string, action: () => void, className = '') => {
    const element = document.createElement('button')
    element.type = 'button'
    element.textContent = label
    element.className = className
    element.addEventListener('click', action)
    return element
  }
  const close = () => {
    dialog.close()
    dialog.remove()
  }
  const importInput = document.createElement('input')
  importInput.type = 'file'
  importInput.accept = '.json,application/json'
  importInput.hidden = true
  importInput.addEventListener('change', async () => {
    const file = importInput.files?.[0]
    importInput.value = ''
    if (!file) return
    try {
      const lists = parseClassFile(await file.text())
      const imported = lists[options.fieldName] ?? (Object.keys(lists).length === 1 ? Object.values(lists)[0] : undefined)
      if (!imported) throw Error('The file has no class list for ' + options.fieldName + '.')
      const byValue = new Map(imported.map(entry => [entry.value, entry]))
      const present = new Set(rows.filter(entry => entry.present).map(entry => entry.value))
      rows = rows.filter(entry => entry.present).map(entry => {
        const match = byValue.get(entry.value)
        return match ? { ...match, color: [...match.color], present: true } : { ...entry, key: undefined }
      })
      for (const entry of imported) {
        if (!present.has(entry.value)) rows.push({ ...entry, color: [...entry.color], present: false })
      }
      rows.sort((a, b) => a.value.localeCompare(b.value, undefined, { numeric: true }))
      error.textContent = ''
      render()
    } catch (reason) {
      error.textContent = reason instanceof Error ? reason.message : 'Could not import the class list.'
    }
  })
  const exportList = () => {
    const link = document.createElement('a')
    link.download = options.fieldName + '-classes.json'
    link.href = URL.createObjectURL(new Blob([classFile({ [options.fieldName]: toDefinitions(rows) })], { type: 'application/json' }))
    link.click()
    setTimeout(() => URL.revokeObjectURL(link.href), 30_000)
  }
  const save = () => {
    const definitions = toDefinitions(rows)
    const message = validateClasses(definitions)
    if (message) {
      error.textContent = message
      return
    }
    options.onSave(definitions)
    close()
  }

  const actions = document.createElement('div')
  actions.className = 'dialog-actions'
  const secondary = document.createElement('div')
  secondary.append(
    button('Import…', () => importInput.click()),
    button('Export…', exportList),
    button('Reset to defaults', () => {
      options.onReset()
      close()
    }),
  )
  secondary.lastElementChild!.toggleAttribute('disabled', options.isDefault)
  const primary = document.createElement('div')
  primary.append(button('Cancel', close), button('Save', save, 'primary'))
  actions.append(secondary, primary)

  const scroller = document.createElement('div')
  scroller.className = 'table-scroll'
  scroller.append(table)
  form.append(title, hint, scroller, error, actions, importInput)
  form.addEventListener('submit', event => {
    event.preventDefault()
    save()
  })
  dialog.append(form)
  dialog.addEventListener('cancel', event => {
    event.preventDefault()
    close()
  })
  document.body.append(dialog)
  dialog.showModal()
}
