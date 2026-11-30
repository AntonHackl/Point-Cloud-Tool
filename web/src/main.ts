import './style.css'
import { InstanceEdits } from './instance-edits'
import { Lasso } from './lasso'
import { Viewport, type Bounds } from './viewport'

type Field = { id: number; name: string; categorical: boolean; treeEdits: boolean }
type Cloud = { id: number; name: string; pointCount: number; bounds: Bounds; hasRgb: boolean; fields: Field[] }
type Selection = { group: number; label: string | null }
type TreeLabels = { nextTree: string | null; unassigned: string | null }

const element = <T extends HTMLElement>(id: string) => document.getElementById(id) as T
const input = element<HTMLInputElement>('file')
const open = element<HTMLButtonElement>('open')
const reset = element<HTMLButtonElement>('reset')
const color = element<HTMLSelectElement>('color')
const scale = element<HTMLSelectElement>('scale')
const instanceField = element<HTMLSelectElement>('instance-field')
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
const pivotCrosshair = element('pivot-crosshair')
const lassoShortcuts = new Map<string, HTMLButtonElement | HTMLInputElement>([
  ['x', lassoButton], ['c', clearLassoButton], ['a', lassoTree],
])
const viewportContainer = element('viewport')
const counts = new Intl.NumberFormat()

let cloud: Cloud | undefined
let viewport: Viewport
let lasso: Lasso
let lassoActive = false
let lassoHasOutline = false
let opening = false
let exporting = false
let treeEditPending = false
let activeField: number | undefined
let activeGroup = 0
let activeEdits: InstanceEdits | undefined
const editedFields = new Map<number, InstanceEdits>()
let scalarColors: { field: number; source: Uint8Array } | undefined
let lassoPointCount = 0
let moveSelection: Uint32Array | undefined
let colorRequest = 0
let groupRequest = 0
let pickRequest = 0

try {
  viewport = new Viewport(viewportContainer, element('frame-rate'), (x, y) => { void selectPoint(x, y) })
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
  exportButton.addEventListener('click', () => { void exportLaz() })
  window.addEventListener('keydown', event => {
    if (event.key === 'Escape' && (lassoActive || moveSelection)) {
      if (moveSelection) cancelMove()
      else setLassoActive(false)
      return
    }
    if (event.defaultPrevented || event.repeat || event.isComposing || event.altKey) return
    if (event.target instanceof HTMLElement && event.target.closest('input:not([type="checkbox"]), select, textarea, [contenteditable]')) return
    const key = event.key.toLowerCase()
    const control = event.ctrlKey || event.metaKey
      ? key === 'z' ? (event.shiftKey ? redoButton : undoButton) : key === 'y' ? redoButton : undefined
      : lassoShortcuts.get(key)
    if (!control || control.disabled) return
    event.preventDefault()
    control.click()
  })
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
  instanceField.addEventListener('change', () => { void updateInstanceField() })
  void loadCloud('Loading the default plot…', async () => {
    const response = await request('/api/clouds/default')
    return response.status === 204 ? undefined : await response.json()
  })
} catch {
  open.disabled = true
  status('WebGL 2 is unavailable. Open the viewer in a browser with hardware acceleration enabled.', true)
}

function status(message = '', error = false) {
  const output = element('status')
  output.textContent = message
  output.dataset.error = String(error)
}

async function request(url: string, init?: RequestInit) {
  const response = await fetch(url, init)
  if (!response.ok) {
    const data = await response.json().catch(() => undefined)
    throw new Error(data?.error ?? 'The local server could not complete the request.')
  }
  return response
}

async function buffer(url: string, byteLength: number) {
  const bytes = await (await request(url)).arrayBuffer()
  if (bytes.byteLength !== byteLength) throw new Error('The server returned an incomplete point buffer.')
  return bytes
}

function report(error: unknown) {
  status(error instanceof Error ? error.message : 'Something went wrong.', true)
}

function controls() {
  open.disabled = opening
  reset.disabled = color.disabled = scale.disabled = instanceField.disabled = !cloud || opening
  pivotCrosshair.hidden = !cloud || opening || lassoActive
  editControls()
}

function editControls() {
  const busy = opening || treeEditPending
  moveButton.textContent = moveSelection ? 'Cancel move' : 'Move to tree'
  moveButton.disabled = busy || !activeEdits || (!moveSelection && lassoPointCount === 0)
  const supportsTreeEdits = cloud?.fields.find(field => field.id === activeField)?.treeEdits
  splitButton.disabled = unassignButton.disabled = busy || !supportsTreeEdits || !!moveSelection || !lassoPointCount
  undoButton.disabled = busy || !activeEdits?.canUndo
  redoButton.disabled = busy || !activeEdits?.canRedo
  exportButton.disabled = busy || exporting || ![...editedFields.values()].some(edits => edits.canUndo)
  lassoButton.disabled = busy || !cloud
  clearLassoButton.disabled = busy || !lassoHasOutline
  lassoTree.disabled = busy || !activeGroup || !!moveSelection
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
    const query = operation === 'split' && edits.lastSplitLabel ? '?after=' + encodeURIComponent(edits.lastSplitLabel) : ''
    const response = await request(cloudUrl(dataset) + '/fields/' + field + '/tree-labels' + query)
    const labels: TreeLabels = await response.json()
    if (cloud !== dataset || activeEdits !== edits || opening) return
    if (operation === 'split') {
      if (labels.nextTree === null) throw Error('This field has no free tree IDs.')
      const split = edits.split(selection, labels.nextTree)
      activeGroup = split.group
      editStatus('Split ' + counts.format(split.count) + ' points into instance ' + labels.nextTree + '.')
    } else {
      if (labels.unassigned === null) throw Error('This field has no free value for unassigned points.')
      const changed = edits.unassign(selection, labels.unassigned)
      if (!changed) {
        editStatus('The selection is already unassigned.')
        return
      }
      editStatus('Unassigned ' + counts.format(changed) + ' points.')
    }
    editedFields.set(field, edits)
    clearLasso()
    refreshEditedField(edits)
  } catch (error) {
    if (cloud === dataset && activeEdits === edits) editStatus(error instanceof Error ? error.message : 'Could not edit tree assignments.')
  } finally {
    treeEditPending = false
    editControls()
  }
}

async function exportLaz() {
  const dataset = cloud
  if (!dataset || exporting) return
  const form = new FormData()
  for (const [field, edits] of editedFields) {
    const assignments = edits.exportAssignments()
    if (assignments) {
      const name = assignments.literal ? 'labels:' + field : String(field)
      form.append(name, new Blob([assignments.buffer]), 'assignments.bin')
    }
  }
  if (!form.keys().next().value) {
    editStatus('There are no changes to export.')
    return
  }
  exporting = true
  editControls()
  editStatus('Exporting the edited LAZ…')
  try {
    const response = await request(cloudUrl(dataset) + '/export', { method: 'POST', body: form })
    const download = document.createElement('a')
    download.download = dataset.name.replace(/\.la[sz]$/i, '') + '_edited.laz'
    download.href = URL.createObjectURL(await response.blob())
    download.click()
    setTimeout(() => URL.revokeObjectURL(download.href), 30_000)
    if (cloud === dataset) editStatus('Downloaded ' + download.download + '.')
  } catch (error) {
    if (cloud === dataset) editStatus(error instanceof Error ? error.message : 'Could not export the edited LAZ.')
  } finally {
    exporting = false
    editControls()
  }
}

function editStatus(message = '') {
  element('edit-status').textContent = message
}

function startMove() {
  const selected = viewport.lassoSelection()
  if (!activeEdits || !selected.length) return
  setLassoActive(false)
  pickRequest++
  moveSelection = selected
  editStatus('Click a destination tree in the view.')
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
  viewport.setGroups(edits.groups)
  if (scalarColors && scalarColors.field === activeField) {
    viewport.setColors(edits.colors(scalarColors.source))
  }
  if (activeGroup) showInstance(edits, activeGroup)
  editControls()
}

function changeHistory(direction: 'undo' | 'redo') {
  const edits = activeEdits
  if (!edits) return
  const changed = edits[direction]()
  if (!changed) return
  pickRequest++
  clearLasso()
  refreshEditedField(edits)
  editStatus((direction === 'undo' ? 'Undid' : 'Redid') + ' assignment changes for ' + counts.format(changed) + ' points.')
}

function showInstance(edits: InstanceEdits, group: number) {
  const count = edits.count(group)
  if (!count) {
    clearSelection()
    return
  }
  const instance = edits.instances.get(group)!
  activeGroup = group
  viewport.highlight(group)
  element('selected-label').textContent = 'Instance ' + instance.label
  element('selected-count').textContent = counts.format(count) + ' points'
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

function cloudUrl(dataset: Cloud) {
  return '/api/clouds/' + dataset.id
}

function clearSelection(label = 'No instance selected') {
  activeGroup = 0
  lassoTree.checked = false
  lassoTree.disabled = true
  clearLasso()
  viewport.highlight(0)
  element('selected-label').textContent = label
  element('selected-count').textContent = ''
}

function openFile(file: File) {
  return loadCloud('Opening ' + file.name + '…', async () => {
    const form = new FormData()
    form.set('file', file)
    const response = await request('/api/clouds', { method: 'POST', body: form })
    return response.json()
  })
}

async function loadCloud(message: string, getDataset: () => Promise<Cloud | undefined>) {
  if (opening) return
  const start = performance.now()
  let defaultInstance: Field | undefined
  opening = true
  cancelMove()
  setLassoActive(false)
  pickRequest++
  controls()
  status(message)
  try {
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
    activeField = undefined
    activeEdits = undefined
    editedFields.clear()
    scalarColors = intensity && colors ? { field: intensity.id, source: new Uint8Array(colors) } : undefined
    editStatus()
    color.replaceChildren(new Option('Solid grey', 'grey'))
    if (dataset.hasRgb) color.add(new Option('RGB', 'rgb'))
    instanceField.replaceChildren(new Option('None', ''))
    for (const field of dataset.fields) {
      color.add(new Option(field.name, String(field.id)))
      instanceField.add(new Option(field.name, String(field.id)))
    }
    defaultInstance = dataset.fields.find(field => field.name.toLowerCase() === 'instance_id')
    instanceField.value = defaultInstance ? String(defaultInstance.id) : ''
    color.value = intensity ? String(intensity.id) : dataset.hasRgb ? 'rgb' : 'grey'
    scale.value = 'gradient'
    element('scale-control').hidden = !intensity
    element('dataset').textContent = dataset.name
    element('point-count').textContent = counts.format(dataset.pointCount) + ' points'
    element('empty').hidden = true
    clearSelection()
    status()
    requestAnimationFrame(() => performance.measure('cloud-open-to-first-view', { start, end: performance.now() }))
  } catch (error) {
    report(error)
  } finally {
    opening = false
    controls()
  }
  if (defaultInstance) await updateInstanceField()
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
  status('Loading colors…')
  try {
    const url = cloudUrl(dataset)
    const endpoint = mode === 'rgb'
      ? url + '/rgb'
      : url + '/fields/' + mode + '/colors?categorical=' + (scale.value === 'categories')
    const bytes = await buffer(endpoint, dataset.pointCount * 3)
    if (serial !== colorRequest) return
    const source = new Uint8Array(bytes)
    scalarColors = mode === 'rgb' ? undefined : { field: Number(mode), source }
    const edits = scalarColors && editedFields.get(scalarColors.field)
    viewport.setColors(edits ? edits.colors(source) : source)
    if (!opening) status()
  } catch (error) {
    if (serial === colorRequest && !opening) report(error)
  }
}

async function updateInstanceField() {
  const dataset = cloud
  if (!dataset || opening) return
  const serial = ++groupRequest
  pickRequest++
  activeField = undefined
  activeEdits = undefined
  const field = instanceField.value
  clearSelection()
  editStatus()
  if (!field) {
    status()
    return
  }
  status('Indexing instances…')
  try {
    const edited = editedFields.get(Number(field))
    const edits = edited ?? new InstanceEdits(new Uint32Array(
      await buffer(cloudUrl(dataset) + '/fields/' + field + '/groups', dataset.pointCount * 4),
    ))
    if (serial !== groupRequest) return
    activeField = Number(field)
    activeEdits = edits
    viewport.setGroups(edits.groups)
    editControls()
    if (!opening) status()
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
      if (moveSelection) editStatus('Click a point that belongs to a destination tree.')
      else clearSelection(point === undefined ? undefined : 'This point is unassigned')
      return
    }
    if (!edits.instances.has(group)) {
      const response = await request(cloudUrl(dataset) + '/fields/' + field + '/points/' + point)
      const selection: Selection = await response.json()
      if (serial !== pickRequest) return
      if (selection.group !== group || selection.label === null) throw Error('Could not resolve the tree label.')
      edits.instances.set(group, { label: selection.label, representative: point })
    }
    if (moveSelection) {
      const changed = edits.move(moveSelection, group)
      if (!changed) {
        editStatus('The selection already belongs to this tree. Choose another tree.')
        return
      }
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

