import type { LibraryFolder } from './api-types/LibraryFolder'
import type { PlotEntry } from './api-types/PlotEntry'
import type { PlotList } from './api-types/PlotList'

/** A collection or one of its subfolders, such as "for-instance" holding "NIBIO". */
export type PlotGroup = {
  /** The group's path, unique in the tree. */
  key: string
  name: string
  depth: number
  description?: string
  groups: PlotGroup[]
  entries: PlotEntry[]
  /** Plots in this group and all below it. */
  count: number
}

/** One line of the list: a group header or a plot, indented by depth. */
export type PlotLine =
  | { kind: 'heading'; title: string }
  | { kind: 'group'; group: PlotGroup; open: boolean }
  | { kind: 'plot'; entry: PlotEntry; depth: number; showCollection: boolean }

/** How many plots "Recent" shows. */
const RECENT = 5
const EXPANDED_KEY = 'point-cloud-tool:expanded-collections'

/** Whether every word of the query appears in the plot's name or collection. */
export function matches(entry: PlotEntry, query: string) {
  const text = (entry.name + ' ' + entry.collection).toLowerCase()
  return query.toLowerCase().split(/\s+/).filter(Boolean).every(word => text.includes(word))
}

/** The plots worked on last, once per workspace (identical files share one). */
export function recentEntries(entries: readonly PlotEntry[]) {
  return entries
    .filter(entry => entry.workspace)
    .sort((a, b) => b.workspace!.updatedAt - a.workspace!.updatedAt)
    .filter((entry, index, all) => all.findIndex(other => other.workspace!.id === entry.workspace!.id) === index)
    .slice(0, RECENT)
}

/** Nests the plots by their groups, keeping the server's order. */
export function groupTree(entries: readonly PlotEntry[]): PlotGroup[] {
  const roots: PlotGroup[] = []
  const byKey = new Map<string, PlotGroup>()
  for (const entry of entries) {
    let siblings = roots
    let group: PlotGroup | undefined
    for (const [depth, name] of entry.groups.entries()) {
      const key = entry.groups.slice(0, depth + 1).join('\u001f')
      group = byKey.get(key)
      if (!group) {
        group = { key, name, depth, groups: [], entries: [], count: 0 }
        byKey.set(key, group)
        siblings.push(group)
      }
      group.count++
      // A manifest describes the collection it names, the outermost group.
      if (depth === 0 && entry.description) group.description ??= entry.description
      siblings = group.groups
    }
    group?.entries.push(entry)
  }
  return roots
}

/**
 * The lines the browser shows. Without a search: the plots worked on last, then the
 * groups, folded unless in `expanded`. A search lists every match with its collection.
 */
export function listLines(entries: readonly PlotEntry[], expanded: ReadonlySet<string>, query = ''): PlotLine[] {
  if (query.trim()) {
    return entries.filter(entry => matches(entry, query))
      .map(entry => ({ kind: 'plot', entry, depth: 0, showCollection: true }))
  }
  const lines: PlotLine[] = []
  const recent = recentEntries(entries)
  if (recent.length) {
    lines.push({ kind: 'heading', title: 'Recent' })
    for (const entry of recent) lines.push({ kind: 'plot', entry, depth: 0, showCollection: true })
    lines.push({ kind: 'heading', title: 'All plots' })
  }
  const visit = (group: PlotGroup) => {
    const open = expanded.has(group.key)
    lines.push({ kind: 'group', group, open })
    if (!open) return
    for (const child of group.groups) visit(child)
    for (const entry of group.entries) lines.push({ kind: 'plot', entry, depth: group.depth + 1, showCollection: false })
  }
  for (const group of groupTree(entries)) visit(group)
  return lines
}

/** 3.3M, 820k, 950. */
export function formatPoints(count: number) {
  if (count >= 1e6) return (count / 1e6).toFixed(count >= 1e7 ? 0 : 1) + 'M'
  if (count >= 1e3) return Math.round(count / 1e3) + 'k'
  return String(count)
}

/** "just now", "5 min ago", "3 h ago", "2 days ago", or a date. */
export function ago(time: number, now = Date.now()) {
  const minutes = Math.round((now - time) / 60_000)
  if (minutes < 1) return 'just now'
  if (minutes < 60) return minutes + ' min ago'
  const hours = Math.round(minutes / 60)
  if (hours < 24) return hours + ' h ago'
  const days = Math.round(hours / 24)
  if (days < 14) return days + (days === 1 ? ' day ago' : ' days ago')
  return new Date(time).toLocaleDateString()
}

/** What the plot's workspace holds: "edited 2 h ago", "opened 3 days ago", or nothing. */
export function statusText(entry: PlotEntry, now = Date.now()) {
  const workspace = entry.workspace
  if (!workspace) return ''
  return (workspace.edited ? 'edited ' : 'opened ') + ago(workspace.updatedAt, now)
}

function loadExpanded(): Set<string> {
  try {
    return new Set(JSON.parse(localStorage.getItem(EXPANDED_KEY) ?? '[]'))
  } catch {
    return new Set()
  }
}

function saveExpanded(expanded: Set<string>) {
  try {
    localStorage.setItem(EXPANDED_KEY, JSON.stringify([...expanded]))
  } catch {
    // Storage can be blocked; the groups then start folded.
  }
}

export type BrowserHandlers = {
  /** The current list; `rescan` reads the library folders again. */
  load(rescan: boolean): Promise<PlotList>
  /** The workspace ID of the plot in the view. */
  current(): string | undefined
  open(entry: PlotEntry): void
  /** Removes the plot's workspace. Resolves false when the user cancelled. */
  remove(entry: PlotEntry): Promise<boolean>
  addFiles(): void
  editFolders(folders: LibraryFolder[]): Promise<boolean>
  error(error: unknown): void
}

function span(className: string, text: string) {
  const element = document.createElement('span')
  element.className = className
  element.textContent = text
  return element
}

/** Ctrl+O: the plots in the library and the server's other workspaces, grouped and searchable. */
export function openPlotBrowser(handlers: BrowserHandlers) {
  const dialog = document.createElement('dialog')
  dialog.className = 'plot-browser'
  dialog.setAttribute('aria-label', 'Plots')
  const head = document.createElement('div')
  head.className = 'plot-browser-head'
  const input = document.createElement('input')
  input.type = 'search'
  input.placeholder = 'Search plots and collections…'
  input.setAttribute('aria-label', 'Search plots')
  input.setAttribute('aria-controls', 'plot-browser-list')
  input.autocomplete = 'off'
  const button = (label: string, title: string, run: () => void) => {
    const element = document.createElement('button')
    element.type = 'button'
    element.textContent = label
    element.title = title
    element.addEventListener('click', run)
    return element
  }
  const refresh = button('↻', 'Read the library folders again', () => void reload(true))
  refresh.setAttribute('aria-label', 'Refresh')
  head.append(
    input,
    button('Add files…', 'Upload LAS, LAZ or project files. You can also drop them on the window.', () => {
      close()
      handlers.addFiles()
    }),
    button('Folders…', 'Choose the folders the library lists', () => void editFolders()),
    refresh,
  )
  const list = document.createElement('div')
  list.id = 'plot-browser-list'
  list.className = 'plot-browser-list'
  list.setAttribute('role', 'listbox')
  list.setAttribute('aria-label', 'Plots')
  const footer = document.createElement('p')
  footer.className = 'plot-browser-footer muted'
  dialog.append(head, list, footer)

  let data: PlotList | undefined
  const expanded = loadExpanded()
  /** The lines that arrow keys move over: plots and group headers. */
  type Row = { key: string; element: HTMLElement; entry?: PlotEntry; group?: PlotGroup }
  let rows: Row[] = []
  let active = 0
  let poll: number | undefined
  let closed = false

  const close = () => {
    closed = true
    window.clearTimeout(poll)
    dialog.close()
    dialog.remove()
  }
  const open = (entry: PlotEntry) => {
    close()
    handlers.open(entry)
  }
  const toggle = (group: PlotGroup, open = !expanded.has(group.key)) => {
    if (open === expanded.has(group.key)) return
    if (open) expanded.add(group.key)
    else expanded.delete(group.key)
    saveExpanded(expanded)
    render(group.key)
  }
  const setActive = (index: number) => {
    rows[active]?.element.setAttribute('aria-selected', 'false')
    active = Math.max(0, Math.min(rows.length - 1, index))
    const row = rows[active]
    if (!row) return
    row.element.setAttribute('aria-selected', 'true')
    row.element.scrollIntoView({ block: 'nearest' })
    input.setAttribute('aria-activedescendant', row.element.id)
  }
  const track = (row: Row) => {
    const index = rows.length
    row.element.id = 'plot-row-' + index
    row.element.setAttribute('aria-selected', 'false')
    row.element.addEventListener('mousedown', event => event.preventDefault())
    row.element.addEventListener('mousemove', () => { if (active !== index) setActive(index) })
    rows.push(row)
  }

  const renderGroup = (group: PlotGroup, open: boolean) => {
    const header = document.createElement('div')
    header.className = 'plot-group'
    header.setAttribute('role', 'option')
    header.setAttribute('aria-expanded', String(open))
    header.style.setProperty('--depth', String(group.depth))
    header.append(span('plot-group-caret', open ? '▾' : '▸'), span('plot-group-name', group.name))
    header.append(span('plot-group-description', group.description ?? ''))
    header.append(span('plot-group-count', group.count + (group.count === 1 ? ' plot' : ' plots')))
    header.addEventListener('click', () => toggle(group))
    track({ key: 'group:' + group.key, element: header, group })
    return header
  }

  const renderRow = (entry: PlotEntry, depth: number, showCollection: boolean, section: string) => {
    const row = document.createElement('div')
    row.className = 'plot-row'
    row.setAttribute('role', 'option')
    row.style.setProperty('--depth', String(depth))
    const current = !!entry.workspace && entry.workspace.id === handlers.current()
    if (current) row.setAttribute('aria-current', 'true')
    const dot = span('plot-dot', '')
    dot.dataset.state = !entry.workspace ? 'new' : entry.workspace.edited ? 'edited' : 'opened'
    dot.title = !entry.workspace ? 'Not opened yet' : entry.workspace.edited ? 'Has edits' : 'Opened, no edits'
    const main = document.createElement('span')
    main.className = 'plot-main'
    main.append(span('plot-name', entry.name))
    main.title = entry.collection + ' / ' + entry.name
    if (showCollection) main.append(span('plot-collection', entry.collection))
    if (entry.sameAs) {
      // The row names only the other file; the tooltip has its full path.
      main.append(span('plot-collection', '= ' + entry.sameAs.split(' / ').pop()))
      main.title += '\nSame file as ' + entry.sameAs + '. Both share your work.'
    }
    const facts = [formatPoints(entry.pointCount) + ' pts']
    if (entry.hasRgb) facts.push('RGB')
    if (entry.instances) facts.push('instances')
    row.append(dot, main, span('plot-facts', facts.join(' · ')), span('plot-status', current ? 'open now' : statusText(entry)))
    if (entry.workspace) {
      const remove = document.createElement('button')
      remove.type = 'button'
      remove.className = 'plot-remove'
      remove.textContent = '✕'
      remove.disabled = current
      const what = entry.library ? 'Remove your edits to ' + entry.name + '; the file stays in the library'
        : 'Delete ' + entry.name + ' and its edits'
      remove.title = current ? 'Open another plot first' : what
      remove.setAttribute('aria-label', what)
      remove.addEventListener('click', event => {
        event.stopPropagation()
        void handlers.remove(entry).then(removed => { if (removed) void reload(false) }, handlers.error)
      })
      row.append(remove)
    }
    row.addEventListener('click', () => open(entry))
    track({ key: section + ':' + entry.key, element: row, entry })
    return row
  }

  /** Draws the list, keeping the active line (or the group `focus`) active. */
  const render = (focus?: string) => {
    if (!data) return
    const keep = focus ? 'group:' + focus : rows[active]?.key
    rows = []
    const children: HTMLElement[] = []
    let section = 'all'
    for (const line of listLines(data.entries, expanded, input.value)) {
      if (line.kind === 'heading') {
        section = line.title
        children.push(span('plot-heading', line.title))
      } else if (line.kind === 'group') {
        children.push(renderGroup(line.group, line.open))
      } else {
        children.push(renderRow(line.entry, line.depth, line.showCollection, section))
      }
    }
    if (!children.length) {
      const empty = document.createElement('p')
      empty.className = 'muted plot-browser-empty'
      empty.textContent = data.entries.length ? 'No plot matches.' : 'No plots yet. Choose Folders… to list a folder of LAS/LAZ files, or Add files….'
      children.push(empty)
    }
    list.replaceChildren(...children)
    const index = rows.findIndex(row => row.key === keep)
    active = 0
    setActive(index >= 0 ? index : 0)
    const missing = data.folders.filter(folder => !folder.exists).map(folder => folder.path)
    footer.textContent = [
      data.entries.length + (data.entries.length === 1 ? ' plot' : ' plots'),
      data.indexing ? 'checking which files you worked on…' : '',
      missing.length ? 'missing folder: ' + missing.join(', ') : '',
      '↑↓ choose · → ← open or fold · Enter open · Esc close',
    ].filter(Boolean).join(' · ')
  }

  const reload = async (rescan: boolean) => {
    try {
      data = await handlers.load(rescan)
      if (closed) return
      render()
      window.clearTimeout(poll)
      // Fingerprints arrive in the background; refresh until they're all known.
      if (data.indexing) poll = window.setTimeout(() => void reload(false), 1000)
    } catch (error) {
      handlers.error(error)
    }
  }

  const editFolders = async () => {
    if (!data) return
    if (await handlers.editFolders(data.folders)) await reload(false)
    input.focus()
  }

  input.addEventListener('input', () => {
    active = 0
    render()
  })
  input.addEventListener('keydown', event => {
    const row = rows[active]
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      setActive(active + (event.key === 'ArrowDown' ? 1 : -1))
    } else if (event.key === 'Enter') {
      event.preventDefault()
      if (row?.entry) open(row.entry)
      else if (row?.group) toggle(row.group)
    } else if ((event.key === 'ArrowRight' || event.key === 'ArrowLeft') && row?.group && !input.value) {
      // With an empty search field, the side arrows open and fold groups.
      event.preventDefault()
      toggle(row.group, event.key === 'ArrowRight')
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
  input.focus()
  list.replaceChildren(span('muted plot-browser-empty', 'Loading plots…'))
  void reload(true)
}

/** Edits the library folders. Resolves true when they were saved. */
export function openFolderEditor(folders: LibraryFolder[], save: (paths: string[]) => Promise<void>): Promise<boolean> {
  return new Promise(resolve => {
    const dialog = document.createElement('dialog')
    dialog.className = 'folder-editor'
    dialog.setAttribute('aria-labelledby', 'folder-editor-title')
    const title = document.createElement('h2')
    title.id = 'folder-editor-title'
    title.textContent = 'Library folders'
    const intro = document.createElement('p')
    intro.className = 'muted'
    intro.textContent = 'The plot list shows every LAS/LAZ file in these folders and their subfolders, grouped by subfolder. '
      + 'A file is copied into a workspace the first time you open it; the file itself is never changed.'
    const label = document.createElement('label')
    label.textContent = 'One full path per line'
    const text = document.createElement('textarea')
    text.rows = 5
    text.spellcheck = false
    text.placeholder = 'C:\\data\\point-clouds'
    text.value = folders.filter(folder => !folder.fixed).map(folder => folder.path).join('\n')
    label.append(text)
    dialog.append(title, intro, label)
    const fixed = folders.filter(folder => folder.fixed)
    if (fixed.length) {
      const note = document.createElement('p')
      note.className = 'muted'
      note.textContent = 'Also listed, set by POINT_CLOUD_LIBRARY: ' + fixed.map(folder => folder.path).join(', ')
      dialog.append(note)
    }
    const error = document.createElement('p')
    error.className = 'folder-error'
    error.hidden = true
    const actions = document.createElement('div')
    actions.className = 'dialog-actions'
    const buttons = document.createElement('div')
    const cancel = document.createElement('button')
    cancel.type = 'button'
    cancel.textContent = 'Cancel'
    const saveButton = document.createElement('button')
    saveButton.type = 'button'
    saveButton.className = 'primary'
    saveButton.textContent = 'Save'
    buttons.append(cancel, saveButton)
    actions.append(document.createElement('span'), buttons)
    dialog.append(error, actions)
    const finish = (saved: boolean) => {
      dialog.close()
      dialog.remove()
      resolve(saved)
    }
    cancel.addEventListener('click', () => finish(false))
    dialog.addEventListener('cancel', event => {
      event.preventDefault()
      finish(false)
    })
    saveButton.addEventListener('click', async () => {
      saveButton.disabled = true
      error.hidden = true
      try {
        await save(text.value.split(/\r?\n/).map(line => line.trim()).filter(Boolean))
        finish(true)
      } catch (reason) {
        error.textContent = reason instanceof Error ? reason.message : 'The folders could not be saved.'
        error.hidden = false
        saveButton.disabled = false
      }
    })
    document.body.append(dialog)
    dialog.showModal()
    text.focus()
  })
}
