import './style.css'
import { buffer, cloudUrl, request } from './api'
import { Autosaver } from './autosave'
import { openClassEditor } from './class-editor'
import { hexColor, resolveClasses, type ClassDefinition, type ResolvedClass } from './class-schema'
import { Commands, formatChord } from './commands'
import { EditQueue } from './edit-sync'
import { InstanceEdits } from './instance-edits'
import { Lasso } from './lasso'
import { compareTreeIds, loadReview, type ReviewProgress, type ReviewTree } from './tree-review'
import type {
  Cloud, EditKind, EditMode, EditTarget, Field, FreeLabels, LabelEntry, LabelTable, PlotList, ProjectManifest,
} from './types'
import { Viewport } from './viewport'

const LAST_PLOT = 'point-cloud-tool:last-plot'

const element = <T extends HTMLElement>(id: string) => document.getElementById(id) as T
const input = element<HTMLInputElement>('file')
const open = element<HTMLButtonElement>('open')
const reset = element<HTMLButtonElement>('reset')
const color = element<HTMLSelectElement>('color')
const scale = element<HTMLSelectElement>('scale')
const instanceField = element<HTMLSelectElement>('instance-field')
const editMode = element<HTMLSelectElement>('edit-mode')
const classList = element('class-list')
const assignClass = element<HTMLButtonElement>('assign-class')
const lassoButton = element<HTMLButtonElement>('lasso')
const clearLassoButton = element<HTMLButtonElement>('clear-lasso')
const finishLassoButton = element<HTMLButtonElement>('finish-lasso')
const lassoTree = element<HTMLInputElement>('lasso-tree')
const moveButton = element<HTMLButtonElement>('move-points')
const splitButton = element<HTMLButtonElement>('split-tree')
const unassignButton = element<HTMLButtonElement>('unassign-points')
const undoButton = element<HTMLButtonElement>('undo-move')
const redoButton = element<HTMLButtonElement>('redo-move')
const exportButton = element<HTMLButtonElement>('export-laz')
const saveProjectButton = element<HTMLButtonElement>('save-project')
const startReviewButton = element<HTMLButtonElement>('start-review')
const previousTreeButton = element<HTMLButtonElement>('review-previous')
const nextTreeButton = element<HTMLButtonElement>('review-next')
const markReviewedButton = element<HTMLButtonElement>('review-done')
const reviewList = element('review-trees')
const pivotCrosshair = element('pivot-crosshair')
const editClassesButton = element<HTMLButtonElement>('edit-classes')
const saveState = element('save-state')
const plotPicker = element<HTMLSelectElement>('plot-picker')
const discardButton = element<HTMLButtonElement>('discard-edits')
const viewportContainer = element('viewport')
const counts = new Intl.NumberFormat()
const commands = new Commands()
/** Stores the session (mode, field, review progress, class lists) a moment after it changes. */
const autosaver = new Autosaver(() => saveSession())
/** Sends every edit to the server as it happens. */
const editQueue = new EditQueue(message => editRejected(message))

let cloud: Cloud | undefined
let viewport: Viewport
let lasso: Lasso
let lassoActive = false
let lassoHasOutline = false
let opening = false
let downloading: 'project' | 'laz' | undefined
let treeEditPending = false
let activeField: number | undefined
let activeGroup = 0
let mode: EditMode = 'semantic'
const modeFields = new Map<EditMode, string>()
let classCatalog: LabelEntry[] = []
let classTarget = 0
/** Class lists that were configured or loaded, by field name. Only these are saved. */
const classLists = new Map<string, ClassDefinition[]>()
/** The classes of the active semantic field, by label value. */
let activeClasses = new Map<string, ResolvedClass>()
let activeEdits: InstanceEdits | undefined
const reviewByField = new Map<number, ReviewProgress>()
let reviewProgress: ReviewProgress | undefined
let reviewRows: ReviewTree[] = []
let reviewRequest = 0
let reviewLoading = false
const editedFields = new Map<number, InstanceEdits>()
let scalarColors: { field: number; source: Uint8Array; categorical: boolean } | undefined
let lassoPointCount = 0
let moveSelection: Uint32Array | undefined
let colorRequest = 0
let groupRequest = 0
let pickRequest = 0

try {
  viewport = new Viewport(viewportContainer, element('frame-rate'), (x, y) => { void selectPoint(x, y) })
  showGpu()
  lasso = new Lasso(viewportContainer, (path, draftVertexCount) => {
    lassoHasOutline = path.length > 0
    finishLassoButton.disabled = (draftVertexCount ?? 0) < 3
    if (draftVertexCount === undefined) {
      showLassoCount(viewport.previewLasso(path, lassoTree.checked))
    } else if (draftVertexCount === 1) {
      showLassoCount(viewport.previewLasso([], false))
    }
  })
  lassoButton.addEventListener('click', () => setLassoActive(!lassoActive))
  clearLassoButton.addEventListener('click', clearLasso)
  finishLassoButton.addEventListener('click', () => lasso.finish())
  lassoTree.addEventListener('change', () => showLassoCount(viewport.filterLasso(lassoTree.checked)))
  moveButton.addEventListener('click', () => moveSelection ? cancelMove() : startMove())
  splitButton.addEventListener('click', () => { void applyTreeEdit('split') })
  unassignButton.addEventListener('click', () => { void applyTreeEdit('unassign') })
  undoButton.addEventListener('click', () => changeHistory('undo'))
  redoButton.addEventListener('click', () => changeHistory('redo'))
  exportButton.addEventListener('click', () => { void downloadCloud('laz') })
  saveProjectButton.addEventListener('click', () => { void downloadCloud('project') })
  editMode.addEventListener('change', () => {
    modeFields.set(mode, instanceField.value)
    configureMode(editMode.value === 'semantic' ? 'semantic' : 'instances')
    void updateInstanceField()
    sessionChanged()
  })
  classList.addEventListener('click', event => {
    const row = (event.target as HTMLElement).closest<HTMLButtonElement>('button[data-group]')
    if (row) selectClassTarget(Number(row.dataset.group))
  })
  editClassesButton.addEventListener('click', editClasses)
  assignClass.addEventListener('click', () => {
    const edits = activeEdits
    if (mode !== 'semantic' || !edits || activeField === undefined || !classTarget) return
    const selection = viewport.lassoSelection()
    const changed = edits.move(selection, classTarget)
    if (!changed) {
      editStatus('The selected points already have this class.')
      return
    }
    recordEdit(activeField, 'assign', selection, { label: edits.instances.get(classTarget)!.label })
    editedFields.set(activeField, edits)
    pickRequest++
    setLassoActive(false)
    clearLasso()
    refreshEditedField(edits)
    editStatus('Assigned ' + counts.format(changed) + ' points to ' + className(edits.instances.get(classTarget)!.label) + '.')
  })
  startReviewButton.addEventListener('click', () => { void startReview() })
  previousTreeButton.addEventListener('click', () => stepReview(-1))
  nextTreeButton.addEventListener('click', () => stepReview(1))
  markReviewedButton.addEventListener('click', markReviewed)
  reviewList.addEventListener('click', event => {
    const row = (event.target as HTMLElement).closest<HTMLButtonElement>('button[data-group]')
    if (row && !row.disabled) focusReviewTree(Number(row.dataset.group))
  })
  viewportContainer.addEventListener('pointerdown', event => {
    if (!(event.target instanceof HTMLCanvasElement)) return
    viewportContainer.setAttribute('data-pointer-focus', '')
    viewportContainer.focus({ preventScroll: true })
  })
  viewportContainer.addEventListener('blur', () => {
    viewportContainer.removeAttribute('data-pointer-focus')
  })
  // Clicking a panel control keeps keyboard focus where it was, so shortcuts such as
  // Space keep working. Keyboard users still reach the controls with Tab.
  document.addEventListener('mousedown', event => {
    if ((event.target as Element).closest('aside button, aside input[type="checkbox"], .topbar button')) {
      event.preventDefault()
    }
  })
  registerCommands()
  window.addEventListener('keydown', event => { commands.handle(event) })
  autosaver.state.subscribe(showSaveState)
  editQueue.state.subscribe(showSaveState)
  window.addEventListener('beforeunload', event => {
    if (!autosaver.unsaved && !editQueue.unsaved) return
    event.preventDefault()
    event.returnValue = ''
  })
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden' && autosaver.unsaved) void autosaver.flush()
  })
  plotPicker.addEventListener('change', () => {
    if (plotPicker.value && plotPicker.value !== cloud?.id) void openPlot(plotPicker.value)
  })
  discardButton.addEventListener('click', () => { void discardEdits() })
  open.addEventListener('click', () => input.click())
  reset.addEventListener('click', () => {
    lasso.cancelDraft()
    viewport.reset()
  })
  input.addEventListener('change', () => {
    const file = input.files?.[0]
    input.value = ''
    if (file) void openFile(file)
  })
  color.addEventListener('change', () => {
    const field = cloud?.fields.find(field => String(field.id) === color.value)
    element('scale-control').hidden = !field
    if (field) scale.value = field.categorical ? 'categories' : 'gradient'
    void updateColors()
  })
  scale.addEventListener('change', () => { void updateColors() })
  instanceField.addEventListener('change', () => {
    void updateInstanceField()
    sessionChanged()
  })
  void openStartPlot()
} catch {
  open.disabled = true
  status('WebGL 2 is unavailable. Open the viewer in a browser with hardware acceleration enabled.', true)
}

function status(message = '', error = false) {
  const output = element('status')
  output.textContent = message
  output.dataset.error = String(error)
}

/**
 * Shows the GPU and frame rate with `?debug` in the URL. Always warns when the
 * browser draws without graphics hardware, because the viewer is unusable then.
 */
function showGpu() {
  const gpu = viewport.gpu
  console.info('Rendering with ' + gpu.name + ' (' + gpu.kind + ')')
  element('gpu-name').textContent = 'GPU: ' + gpu.name + (gpu.kind === 'unknown' ? '' : ' (' + gpu.kind + ')')
  element('frame-rate').hidden = !new URLSearchParams(location.search).has('debug')
  const warning = element('gpu-warning')
  warning.hidden = gpu.kind !== 'software'
  warning.textContent = 'The browser draws without graphics hardware (' + gpu.name + '), so the viewer will be very slow. '
    + 'Turn on hardware acceleration in the browser settings and restart the browser.'
}

function report(error: unknown) {
  status(error instanceof Error ? error.message : 'Something went wrong.', true)
}

function controls() {
  open.disabled = plotPicker.disabled = opening
  reset.disabled = color.disabled = scale.disabled = instanceField.disabled = !cloud || opening
  editMode.disabled = !cloud || opening
  pivotCrosshair.hidden = !cloud || opening || lassoActive
  editControls()
}

function editControls() {
  const busy = opening || treeEditPending
  moveButton.textContent = moveSelection ? 'Cancel move' : 'Move to instance'
  assignClass.disabled = busy || !activeEdits || !classTarget || !lassoPointCount
  moveButton.disabled = busy || !activeEdits || (!moveSelection && lassoPointCount === 0)
  const supportsTreeEdits = cloud?.fields.find(field => field.id === activeField)?.treeEdits
  splitButton.disabled = unassignButton.disabled = busy || !supportsTreeEdits || !!moveSelection || !lassoPointCount
  undoButton.disabled = busy || !activeEdits?.canUndo
  redoButton.disabled = busy || !activeEdits?.canRedo
  exportButton.disabled = saveProjectButton.disabled = discardButton.disabled = busy || !!downloading || !cloud
  saveProjectButton.textContent = downloading === 'project' ? 'Saving…' : 'Save Project'
  exportButton.textContent = downloading === 'laz' ? 'Exporting…' : 'Export LAZ'
  lassoButton.disabled = busy || !cloud
  clearLassoButton.disabled = busy || !lassoHasOutline
  lassoTree.disabled = busy || !activeGroup || !!moveSelection
  reviewControls()
}

function isClassField(field: Field) {
  return /(^|[^a-z])(?:class(?:ification)?|semantic)(?:[^a-z]|$)|^classification/i.test(field.name)
}

function configureMode(next: EditMode, selected?: string) {
  mode = next
  const semantic = mode === 'semantic'
  editMode.value = mode
  editMode.options[0].disabled = !cloud?.fields.some(isClassField)
  element('edit-field-label').textContent = semantic ? 'Class field' : 'Instance field'
  element('lasso-scope').textContent = semantic ? 'Active class only' : 'Active instance only'
  element('semantic-classes').hidden = assignClass.hidden = !semantic
  element('instance-actions').hidden = element('instance-review').hidden = semantic
  const fields = cloud?.fields.filter(field => isClassField(field) === semantic) ?? []
  instanceField.replaceChildren(new Option('None', ''))
  for (const field of fields) instanceField.add(new Option(field.name, String(field.id)))
  const preferred = fields.find(field => field.name.toLowerCase() === (semantic ? 'classification' : 'instance_id'))
    ?? (semantic ? fields[0] : fields.find(field => /instance/i.test(field.name)))
  const value = selected ?? modeFields.get(mode) ?? (preferred ? String(preferred.id) : '')
  instanceField.value = value === '' || fields.some(field => String(field.id) === value) ? value : ''
}

function activeFieldInfo() {
  return cloud?.fields.find(field => field.id === activeField)
}

function className(label: string) {
  return activeClasses.get(label)?.name ?? 'Class ' + label
}

function resolveActiveClasses() {
  const field = activeFieldInfo()
  activeClasses = new Map(field ? resolveClasses(
    field.name, classCatalog.map(({ label, color }) => ({ label, color })), classLists.get(field.name),
  ).map(entry => [entry.value, entry]) : [])
}

function classTotals(edits: InstanceEdits) {
  const totals = new Uint32Array(classCatalog.length + 1)
  for (const group of edits.groups) totals[group]++
  return totals
}

function renderClasses(edits: InstanceEdits) {
  const totals = classTotals(edits)
  const items = document.createDocumentFragment()
  for (const { group, label } of classCatalog) {
    const entry = activeClasses.get(label)
    const item = document.createElement('li')
    const button = document.createElement('button')
    const text = document.createElement('span')
    const swatch = document.createElement('span')
    const detail = document.createElement('span')
    button.type = 'button'
    button.dataset.group = String(group)
    button.dataset.label = label
    button.setAttribute('aria-pressed', String(group === classTarget))
    if (entry?.key) button.setAttribute('aria-keyshortcuts', entry.key)
    swatch.className = 'class-swatch'
    swatch.style.backgroundColor = hexColor(entry?.color ?? [133, 144, 153])
    swatch.setAttribute('aria-hidden', 'true')
    text.className = 'class-name'
    text.append(swatch, className(label))
    text.title = 'Value ' + label
    detail.className = 'muted class-detail'
    detail.append(counts.format(totals[group]))
    if (entry?.key) {
      const key = document.createElement('kbd')
      key.textContent = entry.key
      key.setAttribute('aria-hidden', 'true')
      detail.append(key)
    }
    button.append(text, detail)
    item.append(button)
    items.append(item)
  }
  classList.replaceChildren(items)
}

function selectClassTarget(group: number) {
  if (!activeEdits || opening || !classCatalog.some(entry => entry.group === group)) return
  classTarget = group
  for (const button of classList.querySelectorAll<HTMLButtonElement>('button')) {
    button.setAttribute('aria-pressed', String(Number(button.dataset.group) === classTarget))
  }
  editControls()
}

/** Colors each point by the class list of the active semantic field. */
function classColors(edits: InstanceEdits) {
  const table = new Uint8Array((classCatalog.length + 1) * 3).fill(133)
  for (const { group, label } of classCatalog) {
    const color = activeClasses.get(label)?.color
    if (color) table.set(color, group * 3)
  }
  const colors = new Uint8Array(edits.groups.length * 3)
  for (let point = 0; point < edits.groups.length; point++) {
    const from = edits.groups[point] * 3
    const to = point * 3
    colors[to] = table[from]
    colors[to + 1] = table[from + 1]
    colors[to + 2] = table[from + 2]
  }
  return colors
}

/** True when the view shows the active semantic field's classes, which the viewer colors itself. */
function colorsShowClasses() {
  return mode === 'semantic' && !!activeEdits && activeField !== undefined
    && color.value === String(activeField) && scale.value === 'categories'
}

function editClasses() {
  const field = activeFieldInfo()
  const edits = activeEdits
  if (!field || !edits || mode !== 'semantic') return
  const totals = classTotals(edits)
  openClassEditor({
    fieldName: field.name,
    classes: [...activeClasses.values()],
    counts: new Map(classCatalog.map(({ group, label }) => [label, totals[group]])),
    isDefault: !classLists.has(field.name),
    onSave(classes) {
      classLists.set(field.name, classes)
      applyClassLists()
    },
    onReset() {
      classLists.delete(field.name)
      applyClassLists()
    },
  })
}

function applyClassLists() {
  if (!activeEdits || mode !== 'semantic') return
  resolveActiveClasses()
  renderClasses(activeEdits)
  if (colorsShowClasses()) void updateColors()
  if (activeGroup) showInstance(activeEdits, activeGroup)
  sessionChanged()
}

function reviewControls() {
  const busy = opening || treeEditPending || reviewLoading || !!moveSelection
  const index = reviewRows.findIndex(row => row.group === activeGroup)
  startReviewButton.disabled = busy || !activeEdits
  previousTreeButton.disabled = busy || !reviewProgress || index <= 0
  nextTreeButton.disabled = busy || !reviewProgress || index >= reviewRows.length - 1
  markReviewedButton.disabled = busy || !reviewProgress || index < 0
}

function resetReview() {
  reviewRequest++
  reviewLoading = false
  reviewProgress = undefined
  reviewRows = []
  reviewList.replaceChildren()
  startReviewButton.hidden = false
  element('review-queue').hidden = true
  element('review-status').textContent = ''
}

async function startReview(saved?: ReviewProgress) {
  const dataset = cloud
  const field = activeField
  const edits = activeEdits
  if (!dataset || field === undefined || !edits || reviewLoading) return
  const serial = ++reviewRequest
  reviewLoading = true
  reviewControls()
  try {
    if (serial !== reviewRequest || cloud !== dataset || activeEdits !== edits) return
    reviewProgress = saved ?? reviewByField.get(field) ?? { reviewed: new Set() }
    reviewByField.set(field, reviewProgress)
    startReviewButton.hidden = true
    element('review-queue').hidden = false
    updateReviewRows(edits)
    const current = reviewRows.find(row => row.label === reviewProgress?.current && !reviewProgress.reviewed.has(row.label))
    const next = current ?? reviewRows.find(row => !reviewProgress?.reviewed.has(row.label))
    if (next && !opening) focusReviewTree(next.group)
    else renderReview()
  } catch (error) {
    if (serial === reviewRequest) element('review-status').textContent = error instanceof Error ? error.message : 'Could not start review.'
  } finally {
    if (serial === reviewRequest) {
      reviewLoading = false
      reviewControls()
    }
  }
}

function updateReviewRows(edits: InstanceEdits) {
  let highestGroup = 0
  for (const group of edits.instances.keys()) highestGroup = Math.max(highestGroup, group)
  const totals = new Uint32Array(highestGroup + 1)
  for (const group of edits.groups) totals[group]++
  reviewRows = []
  for (const [group, instance] of edits.instances) {
    if (totals[group]) reviewRows.push({ group, label: instance.label, pointCount: totals[group] })
  }
  reviewRows.sort(compareTreeIds)
}

function renderReview() {
  const progress = reviewProgress
  if (!progress) {
    reviewControls()
    return
  }
  const focused = (document.activeElement as HTMLElement)?.closest<HTMLButtonElement>('button[data-group]')?.dataset.group
  const items = document.createDocumentFragment()
  let selected: HTMLButtonElement | undefined
  let reviewed = 0
  for (const tree of reviewRows) {
    const item = document.createElement('li')
    const button = document.createElement('button')
    const label = document.createElement('span')
    const detail = document.createElement('span')
    const done = progress.reviewed.has(tree.label)
    if (done) reviewed++
    button.type = 'button'
    button.dataset.group = String(tree.group)
    button.dataset.label = tree.label
    button.setAttribute('aria-current', String(tree.group === activeGroup))
    button.setAttribute('aria-label', 'Instance ' + tree.label + ', ' + counts.format(tree.pointCount) + ' points, ' + (done ? 'reviewed' : 'unreviewed'))
    if (tree.group === activeGroup) selected = button
    label.textContent = 'Instance ' + tree.label
    detail.className = 'muted'
    detail.textContent = (done ? '✓ ' : '') + counts.format(tree.pointCount)
    button.append(label, detail)
    item.append(button)
    items.append(item)
  }
  const previousScroll = reviewList.scrollTop
  reviewList.replaceChildren(items)
  reviewList.scrollTop = previousScroll
  if (selected) {
    const listBox = reviewList.getBoundingClientRect()
    const rowBox = selected.getBoundingClientRect()
    if (rowBox.top < listBox.top) reviewList.scrollTop += rowBox.top - listBox.top
    else if (rowBox.bottom > listBox.bottom) reviewList.scrollTop += rowBox.bottom - listBox.bottom
    if (focused) selected.focus({ preventScroll: true })
  }
  element('review-status').textContent = counts.format(reviewed) + ' of ' + counts.format(reviewRows.length) + ' instances reviewed.'
  reviewControls()
}

function focusReviewTree(group: number) {
  if (!activeEdits || opening || treeEditPending || moveSelection) return
  pickRequest++
  setLassoActive(false)
  clearLasso()
  viewport.focusTree(group)
  showInstance(activeEdits, group)
}

function stepReview(direction: -1 | 1) {
  const index = reviewRows.findIndex(row => row.group === activeGroup)
  const tree = reviewRows[index + direction]
  if (tree) focusReviewTree(tree.group)
}

function markReviewed() {
  const progress = reviewProgress
  const index = reviewRows.findIndex(row => row.group === activeGroup)
  if (!progress || index < 0 || markReviewedButton.disabled) return
  progress.reviewed.add(reviewRows[index].label)
  sessionChanged()
  const unfinished = (tree: ReviewTree) => !progress.reviewed.has(tree.label)
  const next = reviewRows.find((tree, i) => i > index && unfinished(tree)) ?? reviewRows.find(unfinished)
  if (next) focusReviewTree(next.group)
  else {
    progress.current = undefined
    renderReview()
  }
}

async function applyTreeEdit(operation: 'split' | 'unassign') {
  const dataset = cloud
  const field = activeField
  const edits = activeEdits
  if (!dataset || field === undefined || !edits || treeEditPending) return
  const selection = viewport.lassoSelection()
  if (!selection.length) return
  setLassoActive(false)
  pickRequest++
  treeEditPending = true
  editControls()
  try {
    // The server picks a free label from the labels it knows, so earlier edits must arrive first.
    if (!await editQueue.flush()) throw Error('Earlier edits are not stored on the server yet. Try again in a moment.')
    const response = await request(cloudUrl(dataset) + '/fields/' + field + '/free-label')
    const labels: FreeLabels = await response.json()
    if (cloud !== dataset || activeEdits !== edits || opening) return
    if (operation === 'split') {
      if (labels.next === null) throw Error('This field has no free instance IDs.')
      const split = edits.split(selection, labels.next)
      if (split.count) recordEdit(field, 'assign', selection, { label: labels.next })
      activeGroup = split.group
      editStatus('Split ' + counts.format(split.count) + ' points into instance ' + labels.next + '.')
    } else {
      if (labels.unassigned === null) throw Error('This field has no free value for unassigned points.')
      const changed = edits.unassign(selection)
      if (!changed) {
        editStatus('The selection is already unassigned.')
        return
      }
      recordEdit(field, 'assign', selection, 'unassigned')
      editStatus('Unassigned ' + counts.format(changed) + ' points.')
    }
    editedFields.set(field, edits)
    clearLasso()
    refreshEditedField(edits)
  } catch (error) {
    if (cloud === dataset && activeEdits === edits) editStatus(error instanceof Error ? error.message : 'Could not edit instance assignments.')
  } finally {
    treeEditPending = false
    editControls()
  }
}

function buildManifest(): ProjectManifest {
  const selectedInstanceField = instanceField.value ? Number(instanceField.value) : null
  const manifest: ProjectManifest = { version: 1, selectedInstanceField, mode }
  const progress = [...reviewByField].filter(([, entry]) => entry.reviewed.size || entry.current !== undefined)
  if (progress.length) {
    const fields = Object.fromEntries(progress.map(([field, entry]) =>
      [field, { reviewed: [...entry.reviewed], current: entry.current }],
    ))
    const preferred = selectedInstanceField !== null && selectedInstanceField in fields ? selectedInstanceField : undefined
    manifest.review = { version: 1, fields, activeField: preferred }
  }
  if (classLists.size) manifest.classes = Object.fromEntries(classLists)
  return manifest
}

/** Schedules an autosave after a change to edits, review progress, classes, or the editing setup. */
function sessionChanged() {
  if (cloud && !opening) autosaver.markDirty()
}

/** Queues an edit for the server. The viewer has already applied it. */
function recordEdit(field: number, kind: EditKind, points?: Uint32Array, to?: EditTarget) {
  editQueue.push({ field, kind, to, points })
}

async function saveSession() {
  const dataset = cloud
  if (!dataset) return undefined
  await request(cloudUrl(dataset) + '/session', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(buildManifest()),
  })
  return Date.now()
}

function showSaveState() {
  const edits = editQueue.state.get()
  const session = autosaver.state.get()
  const failed = edits.retrying || session.status === 'error'
  const saving = edits.pending > 0 || session.status === 'pending' || session.status === 'saving'
  const saved = edits.savedAt !== undefined || session.status === 'saved'
  const state = failed ? 'error' : saving ? 'saving' : saved ? 'saved' : 'idle'
  saveState.dataset.state = state
  saveState.textContent = { error: '⚠ Not saved', saving: 'Saving…', saved: '✓ Saved', idle: '' }[state]
  saveState.title = failed ? ((edits.retrying ? edits.error : session.error) ?? '') + ' Retrying…'
    : saved && !saving ? 'All changes are stored on the server.' : ''
}

/** The server refused an edit, so its labels and the viewer's differ. Reload them from the server. */
function editRejected(message: string) {
  const dataset = cloud
  if (!dataset) return
  void openPlot(dataset.id, 'An edit was not saved (' + message + '). The plot was reloaded from the server.')
}

async function downloadCloud(kind: 'project' | 'laz') {
  const dataset = cloud
  if (!dataset || downloading) return
  const project = kind === 'project'
  const feedback = project ? status : editStatus
  downloading = kind
  editControls()
  feedback(project ? 'Saving project…' : 'Exporting LAZ…')
  try {
    if (!await editQueue.flush()) throw Error('Some edits are not stored on the server yet. Try again in a moment.')
    await autosaver.flush()
    const response = await request(cloudUrl(dataset) + (project ? '/project.pctproject' : '/export.laz'))
    const file = await response.blob()
    const download = document.createElement('a')
    const stem = dataset.name.replace(/\.(?:las|laz|pctproject)$/i, '')
    download.download = stem + (project ? '.pctproject' : '_edited.laz')
    download.href = URL.createObjectURL(file)
    download.click()
    setTimeout(() => URL.revokeObjectURL(download.href), 30_000)
    if (cloud === dataset) {
      feedback('Downloaded ' + download.download + '.')
    }
  } catch (error) {
    if (cloud === dataset) feedback(error instanceof Error ? error.message : 'Could not download the file.', true)
  } finally {
    downloading = undefined
    editControls()
  }
}

async function discardEdits() {
  const dataset = cloud
  if (!dataset || opening || !confirm('Discard all edits to ' + dataset.name
    + '? The points go back to their labels in the original file. Review progress and class lists stay.')) return
  try {
    await editQueue.flush()
    await request(cloudUrl(dataset) + '/edits', { method: 'DELETE' })
    await openPlot(dataset.id, 'All edits were discarded.', false)
  } catch (error) {
    report(error)
  }
}

function editStatus(message = '', _error = false) {
  element('edit-status').textContent = message
}

function startMove() {
  const selected = viewport.lassoSelection()
  if (!activeEdits || !selected.length) return
  setLassoActive(false)
  pickRequest++
  moveSelection = selected
  editStatus('Click a destination instance in the view.')
  editControls()
}

function cancelMove() {
  if (!moveSelection) return
  moveSelection = undefined
  pickRequest++
  editStatus()
  editControls()
}

function refreshEditedField(edits: InstanceEdits) {
  const progress = activeField === undefined ? undefined : reviewByField.get(activeField)
  if (progress) {
    for (const group of edits.affectedGroups) {
      if (!group) continue
      const label = edits.instances.get(group)?.label
      if (label === undefined) progress.reviewed.clear()
      else progress.reviewed.delete(label)
    }
  }
  if (reviewProgress) updateReviewRows(edits)
  if (mode === 'semantic') renderClasses(edits)
  viewport.setGroups(edits.groups)
  if (colorsShowClasses()) viewport.setColors(classColors(edits))
  else if (scalarColors && scalarColors.field === activeField) {
    viewport.setColors(edits.colors(scalarColors.source))
  }
  if (activeGroup) showInstance(edits, activeGroup)
  else renderReview()
  editControls()
  sessionChanged()
}

function changeHistory(direction: 'undo' | 'redo') {
  const edits = activeEdits
  if (!edits) return
  const changed = edits[direction]()
  if (!changed) return
  if (activeField !== undefined) recordEdit(activeField, direction)
  pickRequest++
  clearLasso()
  refreshEditedField(edits)
  editStatus((direction === 'undo' ? 'Undid' : 'Redid') + ' assignment changes for ' + counts.format(changed) + ' points.')
}

function showInstance(edits: InstanceEdits, group: number) {
  const count = reviewRows.find(row => row.group === group)?.pointCount ?? edits.count(group)
  if (!count) {
    clearSelection()
    return
  }
  const instance = edits.instances.get(group)!
  activeGroup = group
  viewport.highlight(group)
  element('selected-label').textContent = mode === 'semantic' ? className(instance.label) : 'Instance ' + instance.label
  element('selected-count').textContent = counts.format(count) + ' points'
  if (reviewProgress) {
    if (reviewProgress.current !== instance.label) sessionChanged()
    reviewProgress.current = instance.label
    renderReview()
  }
  editControls()
}

function setLassoActive(active: boolean) {
  if (active === lassoActive) return
  lassoActive = active
  finishLassoButton.hidden = !active
  pivotCrosshair.hidden = !cloud || opening || active
  if (active) {
    cancelMove()
    pickRequest++
  }
  lassoButton.setAttribute('aria-pressed', String(active))
  lasso.setActive(active)
  viewport.setLassoActive(active)
}

function showLassoCount(count: number) {
  lassoPointCount = count
  element('lasso-count').textContent = count > 0 ? counts.format(count) + ' points selected' : 'No points selected'
  editControls()
}

function clearLasso() {
  cancelMove()
  lasso.cancelDraft()
  lassoHasOutline = false
  showLassoCount(viewport.previewLasso([], false))
}

function clearSelection(label = mode === 'semantic' ? 'No class selected' : 'No instance selected') {
  activeGroup = 0
  lassoTree.checked = false
  lassoTree.disabled = true
  clearLasso()
  viewport.highlight(0)
  element('selected-label').textContent = label
  element('selected-count').textContent = ''
  if (reviewProgress) renderReview()
}

function openFile(file: File) {
  return loadCloud('Opening ' + file.name + '…', async () => {
    const form = new FormData()
    form.set('file', file)
    const response = await request('/api/plots', { method: 'POST', body: form })
    return response.json()
  })
}

function openPlot(id: string, note?: string, error = true) {
  return loadCloud('Opening the plot…', async () => (await request('/api/plots/' + id)).json(), note, error)
}

/** Opens the plot used last in this browser, else the server's default plot. */
async function openStartPlot() {
  try {
    const list = await refreshPlots()
    let remembered: string | null = null
    try {
      remembered = localStorage.getItem(LAST_PLOT)
    } catch {
      // Storage can be blocked. Fall back to the default plot.
    }
    const id = list.plots.some(plot => plot.id === remembered) ? remembered : list.defaultPlot ?? list.plots[0]?.id
    if (id) await openPlot(id)
  } catch (error) {
    report(error)
  }
}

async function refreshPlots(): Promise<PlotList> {
  const list: PlotList = await (await request('/api/plots')).json()
  plotPicker.replaceChildren(new Option(list.plots.length ? 'Choose a plot…' : 'No plots yet', ''))
  plotPicker.options[0].disabled = true
  for (const plot of list.plots) {
    plotPicker.add(new Option(plot.name + (plot.edited ? ' · edited' : ''), plot.id))
  }
  plotPicker.value = cloud && list.plots.some(plot => plot.id === cloud!.id) ? cloud.id : ''
  plotPicker.disabled = opening || !list.plots.length
  return list
}

async function loadCloud(message: string, getDataset: () => Promise<Cloud | undefined>, note?: string, noteIsError = true) {
  if (opening) return
  const start = performance.now()
  let loaded = false
  opening = true
  cancelMove()
  setLassoActive(false)
  pickRequest++
  controls()
  status(message)
  try {
    // Store the last changes to the current plot before opening another one.
    await editQueue.flush()
    await autosaver.flush()
    if (cloud && (editQueue.unsaved || autosaver.unsaved)
      && !confirm('The latest changes to ' + cloud.name + ' are not saved yet. Open the other plot anyway?')) {
      status()
      plotPicker.value = cloud.id
      return
    }
    const dataset = await getDataset()
    if (!dataset) {
      status()
      return
    }
    const url = cloudUrl(dataset)
    const intensity = dataset.fields.find(field => field.name.toLowerCase() === 'intensity')
    const colorUrl = intensity
      ? url + '/fields/' + intensity.id + '/colors?categorical=false'
      : dataset.hasRgb ? url + '/rgb' : undefined
    const [positions, colors] = await Promise.all([
      buffer(url + '/positions', dataset.pointCount * 12),
      colorUrl ? buffer(colorUrl, dataset.pointCount * 3) : undefined,
    ])
    colorRequest++
    groupRequest++
    viewport.setCloud(new Float32Array(positions), dataset.bounds, colors && new Uint8Array(colors))
    cloud = dataset
    autosaver.reset()
    editQueue.reset(url + '/edits', dataset.editSeq)
    try {
      localStorage.setItem(LAST_PLOT, dataset.id)
    } catch {
      // Storage can be blocked. The server's default plot opens next time.
    }
    activeField = undefined
    activeEdits = undefined
    editedFields.clear()
    reviewByField.clear()
    classLists.clear()
    const session = dataset.session ?? undefined
    for (const field of dataset.fields) {
      const embedded = session?.review?.fields[field.id]
      // Older versions kept review progress of plain LAZ files in the browser.
      const progress = (!session ? loadReview(dataset.fingerprint, field.id) : undefined)
        ?? (embedded && { reviewed: new Set(embedded.reviewed), current: embedded.current })
      if (progress) reviewByField.set(field.id, progress)
    }
    for (const [name, classes] of Object.entries(session?.classes ?? {})) if (classes) classLists.set(name, classes)
    resetReview()
    scalarColors = intensity && colors
      ? { field: intensity.id, source: new Uint8Array(colors), categorical: false } : undefined
    editStatus()
    color.replaceChildren(new Option('Solid grey', 'grey'))
    if (dataset.hasRgb) color.add(new Option('RGB', 'rgb'))
    for (const field of dataset.fields) {
      color.add(new Option(field.name, String(field.id)))
    }
    const savedField = dataset.fields.find(field => field.id === session?.selectedInstanceField)
    const preferredMode = session?.mode
      ?? (session ? savedField && isClassField(savedField) ? 'semantic' : 'instances'
        : dataset.fields.some(isClassField) ? 'semantic' : 'instances')
    modeFields.clear()
    classCatalog = []
    classTarget = 0
    classList.replaceChildren()
    configureMode(preferredMode, session ? savedField ? String(savedField.id) : '' : undefined)
    color.value = intensity ? String(intensity.id) : dataset.hasRgb ? 'rgb' : 'grey'
    scale.value = 'gradient'
    element('scale-control').hidden = !intensity
    element('dataset').textContent = dataset.name
    element('point-count').textContent = counts.format(dataset.pointCount) + ' points'
    element('empty').hidden = true
    clearSelection()
    status(note ?? (dataset.resumed ? 'Opened your earlier work on ' + dataset.name
      + '. Use Discard all edits to start from the original file.' : ''), !!note && noteIsError)
    loaded = true
    requestAnimationFrame(() => performance.measure('cloud-open-to-first-view', { start, end: performance.now() }))
  } catch (error) {
    report(error)
  } finally {
    opening = false
    controls()
  }
  if (loaded) void refreshPlots().catch(report)
  if (loaded && instanceField.value) await updateInstanceField(true)
}

async function updateColors() {
  const dataset = cloud
  if (!dataset || opening) return
  const serial = ++colorRequest
  const mode = color.value
  if (mode === 'grey') {
    scalarColors = undefined
    viewport.setColors()
    status()
    return
  }
  if (colorsShowClasses() && activeEdits) {
    const source = classColors(activeEdits)
    scalarColors = { field: activeField!, source, categorical: true }
    viewport.setColors(source)
    status()
    return
  }
  status('Loading colors…')
  try {
    const url = cloudUrl(dataset)
    const endpoint = mode === 'rgb'
      ? url + '/rgb'
      : url + '/fields/' + mode + '/colors?categorical=' + (scale.value === 'categories')
    const bytes = await buffer(endpoint, dataset.pointCount * 3)
    if (serial !== colorRequest) return
    const source = new Uint8Array(bytes)
    scalarColors = mode === 'rgb' ? undefined : { field: Number(mode), source, categorical: scale.value === 'categories' }
    const edits = scalarColors && editedFields.get(scalarColors.field)
    viewport.setColors(edits ? edits.colors(source) : source)
    if (!opening) status()
  } catch (error) {
    if (serial === colorRequest && !opening) report(error)
  }
}

async function updateInstanceField(keepStatus = false) {
  const dataset = cloud
  if (!dataset || opening) return
  const serial = ++groupRequest
  const semantic = mode === 'semantic'
  pickRequest++
  activeField = undefined
  activeEdits = undefined
  resetReview()
  classCatalog = []
  classTarget = 0
  classList.replaceChildren()
  const field = instanceField.value
  clearSelection()
  editStatus()
  if (!field) {
    status()
    return
  }
  const note = keepStatus ? element('status').textContent ?? '' : ''
  const noteIsError = element('status').dataset.error === 'true'
  status(semantic ? 'Loading classes…' : 'Indexing instances…')
  try {
    const edited = editedFields.get(Number(field))
    const url = cloudUrl(dataset) + '/fields/' + field
    const [edits, table] = await Promise.all([
      edited ?? buffer(url + '/groups', dataset.pointCount * 4).then(bytes => new InstanceEdits(new Uint32Array(bytes))),
      request(url + '/labels').then(response => response.json() as Promise<LabelTable>),
    ])
    if (serial !== groupRequest) return
    for (const { group, label, color } of table.labels) {
      if (!edits.instances.has(group)) edits.instances.set(group, { label, color })
    }
    activeField = Number(field)
    activeEdits = edits
    viewport.setGroups(edits.groups)
    if (semantic) {
      classCatalog = table.labels.sort((a, b) => a.label.localeCompare(b.label, undefined, { numeric: true }))
      resolveActiveClasses()
      renderClasses(edits)
      if (colorsShowClasses()) void updateColors()
    }
    editControls()
    if (!opening) status(note, noteIsError)
    const progress = reviewByField.get(activeField)
    if (!semantic && progress) {
      reviewByField.set(activeField, progress)
      await startReview(progress)
    }
  } catch (error) {
    if (serial !== groupRequest) return
    instanceField.value = ''
    if (!opening) report(error)
  }
}

async function selectPoint(x: number, y: number) {
  const dataset = cloud
  const field = activeField
  const edits = activeEdits
  if (!dataset || !edits || field === undefined || opening || treeEditPending) return
  const serial = ++pickRequest
  const start = performance.now()
  try {
    const point = await viewport.pick(x, y)
    if (serial !== pickRequest) return
    const group = point === undefined ? 0 : edits.groups[point]
    if (point === undefined || !group) {
      if (moveSelection) editStatus('Click a point that belongs to a destination instance.')
      else clearSelection(point === undefined ? undefined : 'This point is unassigned')
      return
    }
    if (!edits.instances.has(group)) throw Error('This point has a label the viewer does not know. Reload the plot.')
    if (moveSelection) {
      const selection = moveSelection
      const changed = edits.move(selection, group)
      if (!changed) {
        editStatus('The selection already belongs to this instance. Choose another instance.')
        return
      }
      recordEdit(field, 'assign', selection, { label: edits.instances.get(group)!.label })
      editedFields.set(field, edits)
      clearLasso()
      activeGroup = group
      refreshEditedField(edits)
      editStatus('Moved ' + counts.format(changed) + ' points to instance ' + edits.instances.get(group)!.label + '.')
      return
    }
    if (activeGroup !== group) clearLasso()
    showInstance(edits, group)
    requestAnimationFrame(() => performance.measure('cloud-click-to-highlight', { start, end: performance.now() }))
  } catch (error) {
    if (serial === pickRequest) report(error)
  }
}


function classForKey(key: string) {
  if (mode !== 'semantic' || !activeEdits) return
  for (const { group, label } of classCatalog) {
    if (activeClasses.get(label)?.key === key) return group
  }
}

function registerCommands() {
  commands.register(
    {
      id: 'cancel',
      keys: ['Escape'],
      enabled: () => lassoActive || !!moveSelection,
      run: () => moveSelection ? cancelMove() : setLassoActive(false),
    },
    {
      id: 'mark-reviewed',
      keys: ['Space'],
      enabled: () => !lassoActive && !markReviewedButton.disabled,
      run: markReviewed,
    },
    { id: 'undo', keys: ['Mod+z'], enabled: () => !undoButton.disabled, run: () => changeHistory('undo') },
    { id: 'redo', keys: ['Mod+y', 'Mod+Shift+z'], enabled: () => !redoButton.disabled, run: () => changeHistory('redo') },
    { id: 'lasso', keys: ['x'], enabled: () => !lassoButton.disabled, run: () => lassoButton.click() },
    { id: 'clear-selection', keys: ['c'], enabled: () => !clearLassoButton.disabled, run: clearLasso },
    { id: 'active-only', keys: ['a'], enabled: () => !lassoTree.disabled, run: () => lassoTree.click() },
    ...['1', '2', '3', '4', '5', '6', '7', '8', '9', '0'].map(key => ({
      id: 'class-' + key,
      keys: [key],
      enabled: () => !opening && classForKey(key) !== undefined,
      run: () => selectClassTarget(classForKey(key)!),
    })),
  )
  const hint = (button: HTMLButtonElement, id: string) => {
    button.title = button.textContent!.trim() + ' (' + commands.keys(id).map(key => formatChord(key)).join(' or ') + ')'
  }
  hint(undoButton, 'undo')
  hint(redoButton, 'redo')
  hint(markReviewedButton, 'mark-reviewed')
}
