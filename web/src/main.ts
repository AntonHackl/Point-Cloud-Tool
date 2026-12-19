import './style.css'
import { renderActionBar, WEAK_TOUCH, type Action, type ActionBarModel, type Makeup, type MakeupEntry } from './action-bar'
import { buffer, cloudUrl, request } from './api'
import { decodeRanges, encodeRanges } from './area'
import { AreaHistory, movesFirst } from './area-history'
import { percent, renderAreasMenu, type AreasMenuAction } from './areas-menu'
import type { SavedArea } from './api-types/SavedArea'
import type { CameraView } from './api-types/CameraView'
import type { Coverage } from './api-types/Coverage'
import { Autosaver } from './autosave'
import { openClassEditor } from './class-editor'
import { hexColor, resolveClasses, type ClassDefinition, type ResolvedClass } from './class-schema'
import { Commands, formatChord } from './commands'
import { askConfirm, askText } from './confirm'
import {
  clampContextStrength, clampEdlStrength, clampPointSize, clampSsaoRadius, clampSsaoStrength, createDisplaySettings, stepPointSize, type DisplaySettings,
} from './display-settings'
import { farLimitAt, farSliderPosition, formatFarLimit, scrollFarLimit } from './far-limit'
import {
  centimetres, formatHeight, formatSlice, groundRangeOf, heightAt, heightButtonText, heightPosition, heightRangeOf, heightSteps, shownSlice,
  sliceLimits, topHeight, withFrom, withTo, type HeightBase, type HeightRange, type HeightSlice,
} from './height-slice'
import { EditQueue } from './edit-sync'
import { PlotTabs } from './plot-tabs'
import { Edit, revertPlan, type Commit, type FieldChange } from './history'
import { Editing, OutOfSync, type EditTool, type Moved, type View } from './editing'
import { boxOf, CONTEXT, focusVisible, groupBoxes, HIDDEN, neighbourhood, nextFocusMode, VISIBLE, type FocusMode, type Neighbour } from './focus'
import { openPalette, type PaletteItem } from './palette'
import { openShortcuts, shortcutRows } from './shortcuts'
import { formatPoints, openFolderEditor, openPlotBrowser } from './plot-browser'
import type { PlotEntry } from './api-types/PlotEntry'
import { InstanceEdits } from './instance-edits'
import { Brush, radiusAt, sliderPosition } from './brush'
import { Lasso } from './lasso'
import { operationFor, type SelectionOp } from './polygon'
import { describeMap, describeResult, DOMAINS, requestMap, requestSegment, requestStatus, Segmenter, type SegmentDomain, type SegmentObject } from './segment'
import { createStore } from './store'
import { Toasts } from './toasts'
import { compareTreeIds, loadReview, type ReviewProgress, type ReviewTree } from './tree-review'
import { parseTutorial, TutorialPanel } from './tutorial'
import type {
  Cloud, EditMode, Field, FreeLabels, LabelEntry, LabelTable, PlotList, ProjectManifest,
} from './types'
import { Viewport } from './viewport'
import type { CompactResult } from './api-types/CompactResult'
import type { SelectionContext } from './api-types/SelectionContext'
import type { StepView } from './api-types/StepView'
import { connectedPart } from './connected'
import { distinctColors } from './colors'
import { findGround, findOrphans, findOrphansPerInstance, findPartsPerInstance, findStems, findStrayParts, STRAY_GAP, type OrphanResult } from './stray-parts'
import type { GroupStems } from './stems'
import { CROWN_CUBE, type GroupCrown } from './crowns'
import { instanceClasses, ORPHAN_GAP, type GroupOrphans } from './orphans'
import type { GroupParts } from './connected'
import type { StrayParts } from './stray-parts.worker'
import { MAX_SEEDS, NO_PART, SPLIT_VOXEL } from './tree-split'
import type { SplitAnswer } from './tree-split.worker'
import { TreeSplitter } from './tree-splitter'
import { findTouching, TOUCH_REACH, type TouchingResult } from './touching'
import type { TreeSplit as TreeSplitSource } from './api-types/TreeSplit'
import { editSource, sameSelection, single, SelectionTracker, union, without, type SelectionSteps, type SourceBase, type StepDraft } from './selection-source'

const LAST_PLOT = 'point-cloud-tool:last-plot'
/** `?debug` in the URL shows the frame rate and, in the Segment tool, the prepared tiles and the click window. */
const debug = new URLSearchParams(location.search).has('debug')
const HISTORY_OPEN = 'point-cloud-tool:history-open'
/** What a Wand click takes: `all` for the whole label, else the gap in metres its connected part may bridge. */
const WAND_REACH = 'point-cloud-tool:wand-reach'
/** What the height slice measures from: `ground` or `lowest`. */
const HEIGHT_BASE = 'point-cloud-tool:height-base'
/** How often the viewer explained that a class key without a selection only shows the class; 3 or more: never again. */
const ASSIGN_HINTS = 'point-cloud-tool:assign-hints'
const NO_POINTS = new Uint32Array(0)
const LASSO_NAMES: Record<SelectionOp, string> = { replace: 'Lasso', add: 'Lasso +', subtract: 'Lasso −' }
const SEGMENT_NAMES: Record<SelectionOp, string> = { replace: 'Segment', add: 'Segment +', subtract: 'Segment −' }
const GREY: [number, number, number] = [133, 144, 153]
/** How far eye-dome lighting looks for depth edges, in CSS pixels. */
const EDL_RADIUS = 1.4

const element = <T extends HTMLElement>(id: string) => document.getElementById(id) as T
const input = element<HTMLInputElement>('file')
const open = element<HTMLButtonElement>('open')
const reset = element<HTMLButtonElement>('reset')
const color = element<HTMLSelectElement>('color')
const scale = element<HTMLSelectElement>('scale')
const instanceField = element<HTMLSelectElement>('instance-field')
const tabs = { semantic: element<HTMLButtonElement>('tab-semantic'), instances: element<HTMLButtonElement>('tab-instances') }
const classList = element('class-list')
const lassoButton = element<HTMLButtonElement>('lasso')
const finishLassoButton = element<HTMLButtonElement>('finish-lasso')
const brushButton = element<HTMLButtonElement>('brush')
const segmentButton = element<HTMLButtonElement>('segment')
const wandButton = element<HTMLButtonElement>('wand')
const wandReach = element<HTMLSelectElement>('wand-reach-select')
const segmentDomain = element<HTMLSelectElement>('segment-domain')
const brushSize = element<HTMLLabelElement>('brush-size')
const brushSizeSlider = element<HTMLInputElement>('brush-size-slider')
const brushSizeValue = element<HTMLOutputElement>('brush-size-value')
const farLimitControl = element<HTMLLabelElement>('far-limit')
const farLimitSlider = element<HTMLInputElement>('far-limit-slider')
const farLimitValue = element<HTMLOutputElement>('far-limit-value')
const focusButton = element<HTMLButtonElement>('focus-mode')
const strayPartsRow = element('stray-parts')
const strayPartsCount = element('stray-parts-count')
const selectStrayPartsButton = element<HTMLButtonElement>('select-stray-parts')
const nextStrayPartButton = element<HTMLButtonElement>('next-stray-part')
const orphanRow = element('orphan-points')
const orphanCount = element('orphan-points-count')
const selectOrphansButton = element<HTMLButtonElement>('select-orphan-points')
const stemRow = element('stem-check')
const stemText = element('stem-check-text')
const stemButton = element<HTMLButtonElement>('stem-check-action')
const stemOtherButton = element<HTMLButtonElement>('stem-check-other')
const crownRow = element('crown-check')
const crownText = element('crown-check-text')
const crownButton = element<HTMLButtonElement>('crown-check-action')
const splitTreesButton = element<HTMLButtonElement>('split-trees')
const treeSeedLabels = element('tree-seeds')
const classToggles = element('class-toggles')
const undoButton = element<HTMLButtonElement>('undo-move')
const redoButton = element<HTMLButtonElement>('redo-move')
const exportButton = element<HTMLButtonElement>('export-laz')
const saveProjectButton = element<HTMLButtonElement>('save-project')
const discardButton = element<HTMLButtonElement>('discard-edits')
const compactButton = element<HTMLButtonElement>('compact-log')
const menuButton = element<HTMLButtonElement>('menu-button')
const menu = element('menu')
const areasButton = element<HTMLButtonElement>('areas-button')
const areasMenu = element('areas-menu')
const heightButton = element<HTMLButtonElement>('height-button')
const heightPanel = element('height-panel')
const heightFrom = element<HTMLInputElement>('height-from')
const heightTo = element<HTMLInputElement>('height-to')
const heightFromValue = element<HTMLInputElement>('height-from-value')
const heightToValue = element<HTMLInputElement>('height-to-value')
const heightBaseSelect = element<HTMLSelectElement>('height-base')
const pointSizeSlider = element<HTMLInputElement>('point-size')
const pointSizeValue = element<HTMLOutputElement>('point-size-value')
const edlButton = element<HTMLButtonElement>('edl')
const edlStrengthSlider = element<HTMLInputElement>('edl-strength-slider')
const edlStrengthValue = element<HTMLOutputElement>('edl-strength-value')
const ssaoButton = element<HTMLButtonElement>('ssao')
const ssaoStrengthSlider = element<HTMLInputElement>('ssao-strength-slider')
const ssaoStrengthValue = element<HTMLOutputElement>('ssao-strength-value')
const ssaoRadiusSlider = element<HTMLInputElement>('ssao-radius-slider')
const ssaoRadiusValue = element<HTMLOutputElement>('ssao-radius-value')
const previousTreeButton = element<HTMLButtonElement>('review-previous')
const nextTreeButton = element<HTMLButtonElement>('review-next')
const markReviewedButton = element<HTMLButtonElement>('review-done')
const protectReviewedButton = element<HTMLButtonElement>('protect-reviewed')
const strayFirstButton = element<HTMLButtonElement>('review-stray-first')
const reviewList = element('review-trees')
const pivotCrosshair = element('pivot-crosshair')
const editClassesButton = element<HTMLButtonElement>('edit-classes')
const saveState = element('save-state')
const plotButton = element<HTMLButtonElement>('plot-button')
/** The plot list as last loaded, for the command search and the start plot. */
let plotList: PlotList | undefined
const actionBar = element('action-bar')
const touchBar = element('touch-bar')
const hint = element('hint')
const selectionInfo = element('selection')
const viewportContainer = element('viewport')
const hoverLabel = element('hover-label')
const tutorial = new TutorialPanel({
  section: element('tutorial'),
  segmentWorks: () => segmenter?.state.get().service !== 'off',
  restart: discardEdits,
  notify,
  completed: step => {
    if (step.id === 'history' && !drafting() && !brush.active && !segmenting()) setTool('view')
  },
})
const transactionBar = element<HTMLFormElement>('transaction-bar')
const commitMessage = element<HTMLInputElement>('commit-message')
const historyButton = element<HTMLButtonElement>('history-button')
const historyDrawer = element('history-drawer')
const historyList = element('history-list')
const counts = new Intl.NumberFormat()
const commands = new Commands()
/** Point size and shading, remembered in this browser. */
const display = createDisplaySettings()
const toasts = new Toasts(element('toasts'))
/** Stores the session (mode, field, review progress, class lists) a moment after it changes. */
const autosaver = new Autosaver(() => saveSession())
/** Stores the area on the server, so a reload or another browser brings it back. */
const areaSaver = new Autosaver(() => saveArea(), 300)
/** Stores where the camera is, once it has been still for a moment. */
const cameraSaver = new Autosaver(() => saveCamera(), 2000)
/** Sends every edit to the server as it happens. */
const editQueue = new EditQueue((message, conflict) => editRejected(message, conflict))
const plotTabs = new PlotTabs(plot => {
  if (cloud?.id === plot) {
    warn('This plot is also open in another tab or window of this browser. Edit it in only one of them: '
      + 'when both store edits, the later one is refused and its tab reloads the plot.')
  }
})
/** A field's commits and open transaction: edits become steps that back and forward move over, and a commit turns them into one entry of its history. */
function createEditing(field: number) {
  return new Editing({
    push: edit => {
      const seq = editQueue.push({ ...edit, source: edit.source ?? baseSource() })
      // The log now records sources, so the server keeps it whole.
      compactable = false
      // The server marks done areas whose labels a commit, undo, or redo changes.
      if (edit.kind === 'commit' || edit.kind === 'undo' || edit.kind === 'redo') refreshSavedAreasAfterEdits()
      return seq
    },
    flush: () => editQueue.flush(),
    fetchCommit: id => buffer(cloudUrl(cloud!) + '/commits/' + id),
    labels: field => fieldLabels.get(field),
    loadField: async field => { await loadField(cloud!, field) },
    changed: () => renderUi(),
  }, field)
}
/** The history of each field of the plot. Each keeps its own open edit while another field is edited. */
const editings = new Map<number, Editing>()
/** Stands in while no field is edited. It never sends anything: without a field there are no edits. */
const noField = createEditing(-1)
/** The history of the field being edited. */
let editing = noField
/** The commit message typed for each field's open edit, kept while another field is edited. */
const commitDrafts = new WeakMap<Editing, string>()

function editingFor(field: number) {
  let found = editings.get(field)
  if (!found) editings.set(field, found = createEditing(field))
  return found
}

type SelectionState = {
  /** The Lasso tool is on. */
  tool: boolean
  /** Corners of the polygon being drawn, 0 when none. */
  corners: number
  /** How the polygon being drawn, or the next one, changes the selection. */
  op: SelectionOp
  /** A press in the Lasso tool is being dragged into a rectangle. */
  rectangle?: boolean
  /** Selected points. */
  count: number
  /** The Brush tool is on. */
  brush: boolean
  /** Whether the next brush stroke erases (Ctrl) instead of painting. */
  erasing: boolean
  /** Brush radius in screen pixels. */
  brushRadius: number
}
/** The point selection. The UI re-renders whenever it changes. */
const selection = createStore<SelectionState>({ tool: false, corners: 0, op: 'replace', count: 0, brush: false, erasing: false, brushRadius: 0 })
const lassoTool = () => selection.get().tool
const brushTool = () => selection.get().brush
const drafting = () => selection.get().corners > 0
const selectedCount = () => selection.get().count

let cloud: Cloud | undefined
let viewport: Viewport
let lasso: Lasso
let brush: Brush
let segmenter: Segmenter | undefined
/** The Segment tool is on. */
const segmentTool = () => !!segmenter?.state.get().tool
/** The Wand is on: a click selects every point with the label of the point clicked. */
let wandOn = false
const wandTool = () => wandOn
/** The Segment tool has clicks on an object. */
const segmenting = () => !!segmenter?.active
/** The selection before the Segment tool's current object, for its step in the history. */
let segmentStart: Uint32Array | undefined
let opening = false
let downloading: 'project' | 'laz' | undefined
/** An edit waits for the server, so no other edit can start. */
let editPending = false
/** An edit or a move through the history waits for the server. */
const pending = () => editPending || editing.busy
/** The next click on an instance moves the points there and commits at once. */
let quickMove = false
/** The points waiting for a click are a whole instance (Merge), not a selection (Move). */
let moveMerges = false
/**
 * The area: the points being worked on, sorted, with a mask (1 = in scope). The rest
 * of the cloud is context: drawn faded, and out of reach of the lasso, the brush, and
 * edits. It belongs to the plot, so commits and other fields leave it be, and the
 * server keeps it for the next time the plot opens.
 */
let scope: { points: Uint32Array; mask: Uint8Array } | undefined
/** The lasso and the brush add context points to the scope. */
let extending = false
/** The lasso and the brush take points out of the area. */
let cutting = false
/** The plot's saved areas, oldest first. */
let savedAreas: SavedArea[] = []
type AreaOrigin = { id: number; points: Uint32Array }
/**
 * The saved area each area came from, with its points then, to tell whether it changed
 * since. Areas narrowed, extended, or cut from one inherit its origin, so undo and redo
 * keep the name.
 */
let areaOrigins = new WeakMap<Uint32Array, AreaOrigin>()
/** The area left last for the whole plot, which A goes back to. */
let lastArea: { points: Uint32Array; camera: CameraView } | undefined
/** How much of the plot the areas done for the edited field cover, while the Areas menu shows it. */
let coverage: { field: number; value: Coverage } | undefined
/** True while the points in no area done for the edited field are highlighted. */
let showingLeft = false
/** The points in no done area, by field and the done marks they were computed from. */
let leftPoints: { key: string; points: Promise<Uint32Array> } | undefined
/** Back and forward over changes of the area, apart from the edits. */
const areaHistory = new AreaHistory()
/**
 * The context shows, faded, around the isolation: switched on by tapping G or the
 * Context button. Holding G flips it while held; extending always shows it.
 */
let contextShown = false
let contextHeld = false
/** V is held: the selection is drawn like the other points, to see the colors under it. */
let peeking = false
/** When G went down, to tell a tap from a hold. */
let contextPressed = 0
/** Highlight the points the open edit changes. */
let showingChanges = false
/** The commit or step of the history drawer under the pointer, whose points are highlighted. */
let hoveredChange: { id: number; changes?: FieldChange[] } | undefined
let marksRequest = 0
let marksShown = ''
/** The selection when the current brush stroke began. */
let strokeStart: Uint32Array | undefined
/** The view the current brush stroke paints through, and what it could select when it began. */
let strokeView: { view: StepView; context: SelectionContext } | undefined
/** How the selection came about, step by step, for the source of the edit made with it. */
const tracker = new SelectionTracker()
/**
 * The steps that built each selection handed out by `selectionNow`, so that going back
 * to a selection, or showing hidden points again, brings back how it came about.
 */
const stepsOf = new WeakMap<Uint32Array, SelectionSteps>()
/** A random ID per page load, which groups the operations of one sitting in the edit log. */
const sourceSession = randomId()
/** The server would compact the open plot's edit log: no operation in it records a source. */
let compactable = false
/** What the history drawer last showed, so it redraws only after a change. */
let historyShown = ''
let activeField: number | undefined
/** The class or instance selected in the view, or 0. */
let activeGroup = 0
/** Whether the action bar lists what the selection is made of. */
let makeupOpen = false
/** The make-up list shows every class or instance, not only the largest few. */
let makeupAll = false
let makeupCache: { key: string; entries: MakeupEntry[] } | undefined
let mode: EditMode = 'semantic'
const modeFields = new Map<EditMode, string>()
let classCatalog: LabelEntry[] = []
/** Class lists that were configured or loaded, by field name. Only these are saved. */
const classLists = new Map<string, ClassDefinition[]>()
/** The classes of the active semantic field, by label value. */
let activeClasses = new Map<string, ResolvedClass>()
let activeEdits: InstanceEdits | undefined
const reviewByField = new Map<number, ReviewProgress>()
let reviewProgress: ReviewProgress | undefined
let reviewRows: ReviewTree[] = []
/** The labels of every field loaded since the plot opened, kept up to date by edits, undo, and redo. */
const fieldLabels = new Map<number, InstanceEdits>()
let moveSelection: Uint32Array | undefined
let colorRequest = 0
let groupRequest = 0
let pickRequest = 0
/** The pick of a click that will change the selection (Wand, or a click on a class or instance), while it runs. */
let selectionPick: Promise<unknown> | undefined
/** The last plain Wand click, while its selection stands, so a change of Takes can take it again. */
let lastWand: { edits: InstanceEdits; field: number; point: number; result: Uint32Array } | undefined

/** Tracks a pick that will change the selection, so keys pressed meanwhile wait for it. */
function trackPick<T>(pick: Promise<T>): Promise<T> {
  const tracked = pick.finally(() => {
    if (selectionPick === tracked) selectionPick = undefined
  })
  selectionPick = tracked
  return tracked
}
/** The class field paired with the edited instance field, for hiding classes in Instances mode. */
let pair: { id: number; groups: Uint32Array; labels: LabelEntry[] } | undefined
let focusMode: FocusMode = 'normal'
/** The instance in focus, as a group of the instance field. */
let focusTarget = 0
/**
 * Points hidden with H or Shift+H (1 = hidden), how many, which key hid them last,
 * and the selections H hid, which H selects again when it shows them.
 */
let hiddenPoints: { mask: Uint8Array; count: number; others: boolean; selections: Uint32Array[] } | undefined
/** Hidden class labels, by class field. */
const hiddenClasses = new Map<number, Set<string>>()
let instanceBoxes: Float32Array | undefined
/** Instances touching the selected one, nearest first. The first five get the number keys in Instances mode. */
let neighbours: Neighbour[] = []
let neighbourCache: { key: string; result: ReturnType<typeof neighbourhood> } | undefined
/** Counts edits, so cached neighbour searches know when the labels changed. */
let editRevision = 0
/** The pointer rests on the review list, so its rows keep their places (see renderReview). */
let reviewListHeld = false
/** The review list was drawn while held, and may show its new order when the pointer leaves. */
let reviewListStale = false
type StraySearch = {
  key: string
  edits: InstanceEdits
  controller: AbortController
  result?: StrayParts
  /** The stray part last selected on its own (`selectNextStrayPart`), counted largest first. */
  part?: number
  /** How many stray points can be selected now, for the selectability revision it was counted at. */
  inView?: { revision: number; points: Uint32Array }
}
let strayCache: StraySearch | undefined
/** Points with no instance that touch the focused instance, searched as its stray parts are. */
type OrphanSearch = {
  key: string
  group: number
  controller: AbortController
  result?: OrphanResult
  inView?: { revision: number; points: Uint32Array }
}
let orphanCache: OrphanSearch | undefined
/** Which classes of the paired class field are those of instance points, for the labels they were counted at. */
let instanceClassCache: { key: string; flags: Uint8Array } | undefined
/**
 * The instances that touch the selection, for Move to. The search starts a moment after the
 * selection or the labels last changed, never during a brush stroke, and is keyed on both.
 */
let touchSearch: { key: string; controller: AbortController; timer: number; result?: TouchingResult } | undefined
/** How long the selection must stay the same before the touching instances are searched. */
const TOUCH_DELAY = 250
/** The instances of the edited field that fall apart, for the review list; searched a moment after the labels change. */
/** Stray parts with fewer points than this are marked quietly in the review list. */
const STRAY_MARKED = 50
/** Fewer stray points get no mark and don't count for Stray first: a few lone points are noise. */
const STRAY_SHOWN = 10
let instanceParts: { field: string; key: string; controller: AbortController; timer: number; result?: Map<number, GroupParts> } | undefined
/** The points with no instance next to each instance, for the review list; searched as `instanceParts` is. */
let instanceOrphans: { field: string; key: string; controller: AbortController; timer: number; result?: Map<number, GroupOrphans> } | undefined
/** The instances with no stem or two and more (stems.ts), for the review list and Neighbours; searched as `instanceParts` is. */
let instanceStems: {
  field: string; key: string; controller: AbortController; timer: number
  result?: Map<number, GroupStems>; crowns?: Map<number, GroupCrown>
  /** The key the result was found for: until it is `key`, the result is from before the last edit. */
  found?: string
} | undefined
/** Every point's height above the ground, for the stem check: the same for each search of a plot. */
/** Each point's height above the ground, for the positions they were found for. */
let groundHeights: { positions: Float32Array; heights: Float32Array } | undefined
/** The search for the ground under the open plot's points, while it runs. */
let groundSearch: { positions: Float32Array; controller: AbortController } | undefined
/** The heights above the ground as the height slice uses them. */
let groundSlice: { heights: Float32Array; centimetres: Uint16Array; range: HeightRange } | undefined
/**
 * Split into trees, while it runs: the instance being split, with its points in the area
 * (sorted), the seeds clicked (indices into those points), and the preview of the latest
 * seeds once the worker has it. What it was started on ends it when it changes.
 */
type TreeSplitState = {
  edits: InstanceEdits
  field: number
  group: number
  label: string
  revision: number
  area: Uint32Array | undefined
  points: Uint32Array
  seeds: number[]
  splitter: TreeSplitter
  preview?: SplitAnswer
  /** The seeds of the preview being computed, if any. */
  computing?: number[]
}
let treeSplit: TreeSplitState | undefined
const NEIGHBOUR_KEYS = 5
/** The coloring C switches to from labels: a field ID, 'rgb', or 'grey'. */
let baseColors = 'grey'
/** What the per-point color buffer holds, so switching back needs no download. */
let loadedColors = ''
/** Whether the view should show label colors once the edited field has loaded. */
let preferLabels = true
/** How far the Lasso and Brush tools reach, in metres; undefined for the camera's far plane. */
let farLimit: number | undefined
/** Alt+scroll changed the depth limit, so releasing Alt shouldn't open the browser menu. */
let farLimitScrolled = false
/** The height slice, in metres above `heightBase`; undefined shows all heights. */
let heightSlice: HeightSlice | undefined
/** The z of the open plot's lowest and highest point. */
let heightRange: HeightRange | undefined
/** What the height slice measures from; the browser remembers it. */
let heightBase: HeightBase = readHeightBase()
/** While a height slider is dragged, the timer that brings the selection up to date once it rests. */
let heightReplay: number | undefined
/** How long a height slider rests before the selection follows it. */
const HEIGHT_SETTLE_MS = 150

try {
  // Focus the view before the selection tools claim the pointer event.
  viewportContainer.addEventListener('pointerdown', event => {
    if (!(event.target instanceof HTMLCanvasElement)) return
    viewportContainer.setAttribute('data-pointer-focus', '')
    viewportContainer.focus({ preventScroll: true })
  }, { capture: true })
  viewportContainer.addEventListener('blur', () => {
    viewportContainer.removeAttribute('data-pointer-focus')
  })
  viewport = new Viewport(viewportContainer, element('frame-rate'), (x, y, event) => {
    if (treeSplit) void treeSplitClick(x, y)
    else if (segmentTool()) void segmentClick(x, y, event)
    else if (wandTool()) void wandClick(x, y, event)
    else void selectPoint(x, y)
  })
  showGpu()
  display.subscribe(settings => showDisplay(settings))
  pointSizeSlider.addEventListener('input', () => display.set({ pointSize: clampPointSize(Number(pointSizeSlider.value)) }))
  edlButton.addEventListener('click', toggleEdl)
  edlStrengthSlider.addEventListener('input', () => display.set({ edlStrength: clampEdlStrength(Number(edlStrengthSlider.value)) }))
  ssaoButton.addEventListener('click', toggleSsao)
  for (const { button, panel } of shadingPanels()) {
    button.addEventListener('click', () => setShadingPanel(panel.hidden ? panel : undefined))
  }
  ssaoStrengthSlider.addEventListener('input', () => display.set({ ssaoStrength: clampSsaoStrength(Number(ssaoStrengthSlider.value)) }))
  ssaoRadiusSlider.addEventListener('input', () => display.set({ ssaoRadius: clampSsaoRadius(Number(ssaoRadiusSlider.value)) }))
  lasso = new Lasso(viewportContainer, {
    canStart: () => !!cloud && !opening && !pending() && !moveSelection && !treeSplit && !brushTool() && !segmentTool() && !wandTool(),
    finish: (path, op, started) => {
      const previous = selectionNow()
      const corners = path.map(({ x, y }): [number, number] => [tenth(x), tenth(y)])
      const draft: StepDraft = { kind: 'lasso', corners, mode: op, start: started, view: viewport.stepView(), context: selectionContext() }
      showLassoCount(viewport.applyLasso(path, op, notifyProtectedSkipped))
      recordSelection(previous, LASSO_NAMES[op], draft)
    },
    change: ({ tool, corners, op, rectangle }) => selection.set({ tool, corners, op, rectangle }),
    dragWhileDrafting: () => toasts.show('The view stays still while a polygon is open. Finish it (Enter or double-click) '
      + 'or cancel it (right-click) to move the view.', { kind: 'lasso-drag' }),
    rectangleTooThin: () => toasts.show('The rectangle had no width, so the selection stays as it was.', { kind: 'lasso-drag' }),
  })
  brush = new Brush(viewportContainer, {
    canStart: () => !!cloud && !opening && !pending() && !moveSelection && !treeSplit,
    begin: () => {
      strokeStart = selectionNow()
      strokeView = { view: viewport.stepView(), context: selectionContext() }
      viewport.beginStroke()
    },
    paint: (mask, op) => viewport.paintStroke(mask, op),
    end: (mask, op, stroke) => {
      showLassoCount(viewport.endStroke(mask, op, notifyProtectedSkipped))
      const draft: StepDraft = { kind: 'brush', dabs: stroke.dabs, mode: op, start: stroke.started, ...strokeView }
      // Without the selection the stroke began with, its points can't be told apart from
      // earlier steps', so the change is recorded as unexplained rather than as the brush's.
      recordSelection(strokeStart ?? NO_POINTS, op === 'subtract' ? 'Brush −' : 'Brush', strokeStart && draft)
      strokeStart = undefined
      strokeView = undefined
    },
    change: ({ tool, op, radius }) => selection.set({ brush: tool, erasing: op === 'subtract', brushRadius: radius }),
  })
  segmenter = new Segmenter({
    status: requestStatus,
    segment: (clicks, domain) => {
      if (!cloud) return Promise.reject(Error('No plot is open.'))
      return requestSegment(cloud.id, clicks, domain)
    },
    prepare: domain => {
      if (!cloud) return Promise.reject(Error('No plot is open.'))
      return requestMap(cloud.id, domain)
    },
    apply: (points, op, replace) => {
      if (!replace) segmentStart = selectionNow()
      showLassoCount(viewport.applyPoints(points, op, replace))
    },
    remove: () => showLassoCount(viewport.removeLastPoints()),
    // A finished object is one step of the selection's history.
    done: (op, object) => {
      if (segmentStart) recordSelection(segmentStart, SEGMENT_NAMES[op], snapStep(op, object))
      segmentStart = undefined
    },
    error: message => warn(message),
  })
  segmenter.state.subscribe(({ clicks, window, map, tool }) => {
    viewport.setMarkers(clicks)
    viewport.setOutlines(debug && tool ? [
      // The prepared tiles in blue, the window on the GPU in yellow.
      ...(map?.tiles ?? []).filter(tile => tile.done).map(tile => ({ ...tile, color: 0x4da3ff })),
      ...(window ? [{ ...window, color: 0xffc94d }] : []),
    ] : [])
    renderUi()
  })
  segmentDomain.replaceChildren(...DOMAINS.map(({ value, label, title }) => {
    const option = new Option(label, value)
    option.title = title
    return option
  }))
  segmentDomain.addEventListener('change', () => segmenter?.setDomain(segmentDomain.value as SegmentDomain))
  segmentButton.addEventListener('click', () => void toggleSegment())
  // Whether SNAP runs decides how the Segment button looks; a plot opened meanwhile is prepared once it does.
  void segmenter.checkService()
  selection.subscribe(() => renderUi())
  lassoButton.addEventListener('click', () => setTool(lassoTool() ? 'view' : 'lasso'))
  brushButton.addEventListener('click', () => setTool(brushTool() ? 'view' : 'brush'))
  wandButton.addEventListener('click', () => setTool(wandTool() ? 'view' : 'wand'))
  wandReach.value = readWandReach()
  wandReach.addEventListener('change', () => setWandReach(wandReach.value))
  brushSizeSlider.addEventListener('input', () => brush.setRadius(radiusAt(Number(brushSizeSlider.value) / 1000)))
  finishLassoButton.addEventListener('click', () => lasso.finish())
  farLimitSlider.addEventListener('input', () => setFarLimit(farLimitAt(Number(farLimitSlider.value), viewport.farRange())))
  heightButton.addEventListener('click', () => heightPanel.hidden ? openHeightPanel() : closeHeightPanel())
  heightFrom.addEventListener('input', () => {
    const range = sliceRange()
    if (range) setHeightSlice(withFrom(heightSlice, heightAt(Number(heightFrom.value), range), range), true)
  })
  heightTo.addEventListener('input', () => {
    const range = sliceRange()
    if (range) setHeightSlice(withTo(heightSlice, heightAt(Number(heightTo.value), range), range), true)
  })
  // Typed heights, for a band such as the stems' that is hard to hit with the sliders.
  for (const [input, end] of [[heightFromValue, 'from'], [heightToValue, 'to']] as const) {
    input.addEventListener('change', () => {
      const range = sliceRange()
      const typed = Number(input.value.replace(',', '.'))
      if (!range || input.value.trim() === '' || !Number.isFinite(typed)) return renderHeight(true)
      const height = heightAt(heightPosition(typed, range), range)
      setHeightSlice(end === 'from' ? withFrom(heightSlice, height, range) : withTo(heightSlice, height, range))
      renderHeight(true)
    })
    input.addEventListener('keydown', event => {
      if (event.key === 'Escape') {
        renderHeight(true)
        input.blur()
      }
    })
  }
  heightBaseSelect.value = heightBase
  heightBaseSelect.addEventListener('change', () => setHeightBase(heightBaseSelect.value === 'lowest' ? 'lowest' : 'ground'))
  for (const slider of [heightFrom, heightTo]) slider.addEventListener('change', settleHeightSlice)
  // Nothing may read the selection before it follows the slice.
  for (const type of ['keydown', 'pointerdown'] as const) window.addEventListener(type, settleHeightSlice, { capture: true })
  element('height-reset').addEventListener('click', () => setHeightSlice(undefined))
  viewportContainer.addEventListener('pointermove', hoverMoved)
  for (const type of ['pointerleave', 'pointerdown', 'wheel'] as const) viewportContainer.addEventListener(type, hideHover, { passive: true })
  window.addEventListener('keydown', hideHover)
  viewport.onViewChange = () => {
    hideHover()
    placeSeedLabels()
    renderFarLimit()
    if (cloud && !opening) cameraSaver.markDirty()
  }
  viewportContainer.addEventListener('wheel', farLimitWheel, { capture: true, passive: false })
  window.addEventListener('keyup', event => {
    if (event.key !== 'Alt' || !farLimitScrolled) return
    farLimitScrolled = false
    event.preventDefault()
  })
  focusButton.addEventListener('click', cycleFocus)
  selectStrayPartsButton.addEventListener('click', selectStrayParts)
  nextStrayPartButton.addEventListener('click', selectNextStrayPart)
  selectOrphansButton.addEventListener('click', selectOrphans)
  stemButton.addEventListener('click', () => fixStems(0))
  stemOtherButton.addEventListener('click', () => fixStems(1))
  crownButton.addEventListener('click', selectCrown)
  splitTreesButton.addEventListener('click', () => treeSplit ? cancelTreeSplit() : startTreeSplit())
  element('neighbour-list').addEventListener('click', event => {
    const row = (event.target as HTMLElement).closest<HTMLButtonElement>('button[data-neighbour]')
    if (!row || !activeEdits) return
    const group = Number(row.dataset.neighbour)
    // While Move to… or Merge into… waits, the list picks the destination, as a click on the instance does.
    if (moveSelection) finishMove(group, event.shiftKey)
    else if (selectedCount() > 0) moveSelectionTo(group, event.shiftKey)
    else showInstance(activeEdits, group)
  })
  element('palette-button').addEventListener('click', showPalette)
  element('show-hidden').addEventListener('click', showHiddenPoints)
  element('view-top').addEventListener('click', () => viewport.viewFrom('top'))
  element('view-side').addEventListener('click', () => viewport.viewFrom('side'))
  classToggles.addEventListener('click', event => { classVisibilityClick(event) })
  for (const button of document.querySelectorAll<HTMLButtonElement>('button[data-classes]')) {
    button.addEventListener('click', () => setAllClasses(button.dataset.classes === 'show'))
  }
  undoButton.addEventListener('click', () => changeHistory('undo'))
  redoButton.addEventListener('click', () => changeHistory('redo'))
  transactionBar.addEventListener('submit', event => {
    event.preventDefault()
    commitByUser()
  })
  element('discard-transaction').addEventListener('click', () => { void discardTransaction() })
  commitMessage.addEventListener('keydown', event => {
    if (event.key !== 'Escape') return
    event.preventDefault()
    viewportContainer.focus({ preventScroll: true })
  })
  element('extend-scope').addEventListener('click', toggleExtend)
  element('cut-scope').addEventListener('click', toggleCut)
  element('show-context').addEventListener('click', () => setContextShown(!contextShown))
  element('context-opacity').addEventListener('input', event => {
    display.set({ contextStrength: clampContextStrength(Number((event.target as HTMLInputElement).value)) })
  })
  window.addEventListener('keyup', event => {
    if (event.key.toLowerCase() === 'g' && contextHeld) releaseContext(performance.now() - contextPressed < TAP_MS)
  })
  window.addEventListener('keyup', event => {
    if (event.key.toLowerCase() === 'v' && peeking) setPeek(false)
  })
  window.addEventListener('blur', () => {
    if (contextHeld) releaseContext(false)
    if (peeking) setPeek(false)
  })
  element('show-changes').addEventListener('click', toggleShowChanges)
  historyList.addEventListener('pointerover', event => {
    const item = historyItemAt(event.target as HTMLElement)
    if (item === hoveredChange) return
    hoveredChange = item
    refreshMarks()
  })
  historyList.addEventListener('pointerleave', () => {
    hoveredChange = undefined
    refreshMarks()
  })
  element('end-scope').addEventListener('click', endIsolation)
  historyButton.addEventListener('click', () => toggleHistory())
  element('history-close').addEventListener('click', () => toggleHistory(false))
  historyList.addEventListener('click', event => {
    const action = (event.target as HTMLElement).closest<HTMLButtonElement>('button[data-commit-action]')
    if (action) {
      const commit = editing.history.commits[Number(action.dataset.index)]
      if (commit && action.dataset.commitAction === 'revert') void revertCommit(commit)
      else if (commit) void nameCommit(commit)
      return
    }
    const row = (event.target as HTMLElement).closest<HTMLButtonElement>('button[data-position]')
    if (row && !row.disabled) void jumpHistory(row.dataset.list as 'step' | 'commit', Number(row.dataset.position))
  })
  toggleHistory(readHistoryOpen())
  exportButton.addEventListener('click', () => { void downloadCloud('laz') })
  saveProjectButton.addEventListener('click', () => { void downloadCloud('project') })
  discardButton.addEventListener('click', () => { void discardEdits() })
  // The tutorial's first step: moving the view by hand.
  viewportContainer.addEventListener('wheel', () => tutorial.event('view-moved'), { passive: true })
  viewportContainer.addEventListener('pointermove', event => { if (event.buttons) tutorial.event('view-moved') })
  compactButton.addEventListener('click', () => { void compactLog() })
  open.addEventListener('click', () => input.click())
  for (const next of ['semantic', 'instances'] as const) {
    tabs[next].addEventListener('click', () => switchMode(next))
  }
  instanceField.addEventListener('change', () => {
    void updateInstanceField()
    sessionChanged()
  })
  classList.addEventListener('click', event => {
    if (classVisibilityClick(event)) return
    const row = (event.target as HTMLElement).closest<HTMLButtonElement>('button[data-group]')
    if (row) chooseClass(Number(row.dataset.group), event.shiftKey)
  })
  editClassesButton.addEventListener('click', editClasses)
  for (const bar of [actionBar, touchBar]) {
    bar.addEventListener('click', event => {
      const button = (event.target as HTMLElement).closest<HTMLButtonElement>('button[data-action]')
      if (button && !button.disabled) runAction(button.dataset.action as Action, Number(button.dataset.group), event.shiftKey)
    })
  }
  previousTreeButton.addEventListener('click', () => stepReview(-1))
  nextTreeButton.addEventListener('click', () => stepReview(1))
  markReviewedButton.addEventListener('click', markReviewed)
  protectReviewedButton.addEventListener('click', toggleProtectReviewed)
  strayFirstButton.addEventListener('click', toggleStrayFirst)
  reviewList.addEventListener('pointerenter', () => { reviewListHeld = true })
  reviewList.addEventListener('pointerleave', () => {
    reviewListHeld = false
    if (!reviewListStale) return
    reviewListStale = false
    renderReview()
  })
  reviewList.addEventListener('click', event => {
    const row = (event.target as HTMLElement).closest<HTMLButtonElement>('button[data-group]')
    if (!row || row.disabled) return
    if (moveSelection) finishMove(Number(row.dataset.group), event.shiftKey)
    else focusReviewTree(Number(row.dataset.group))
  })
  // Clicking a control keeps keyboard focus where it was, so shortcuts such as
  // Space keep working. Keyboard users still reach the controls with Tab.
  document.addEventListener('mousedown', event => {
    const target = event.target as Element
    if (target.closest('button, input[type="checkbox"]')) event.preventDefault()
    // Buttons keep the focus where it was, so after a slider a click on a review row left the arrow
    // keys with the slider (they changed the Point size instead of stepping the review). Not any more.
    const active = document.activeElement
    if (active instanceof HTMLInputElement && active.type === 'range' && active !== target) active.blur()
    if (!menu.hidden && !menu.parentElement!.contains(target)) closeMenu()
    if (openShadingPanel() && !openShadingPanel()!.parentElement!.contains(target)) setShadingPanel(undefined)
    if (!areasMenu.hidden && !areasMenu.parentElement!.contains(target)) closeAreasMenu()
    if (!heightPanel.hidden && !heightPanel.parentElement!.contains(target)) closeHeightPanel()
  })
  areasButton.addEventListener('click', () => areasMenu.hidden ? openAreasMenu() : closeAreasMenu())
  areasMenu.addEventListener('click', event => {
    const button = (event.target as Element).closest<HTMLButtonElement>('button[data-action]')
    if (!button) return
    // Done marks and highlighting are toggled in place; the other actions leave the menu.
    if (button.dataset.action !== 'done' && button.dataset.action !== 'show-left') closeAreasMenu()
    const area = savedAreas.find(entry => String(entry.id) === button.dataset.area)
    runAreaAction(button.dataset.action as AreasMenuAction, area)
  })
  menuButton.addEventListener('click', () => menu.hidden ? openMenu() : closeMenu())
  menu.addEventListener('click', event => {
    if ((event.target as Element).closest('button')) closeMenu()
  })
  registerCommands()
  window.addEventListener('keydown', event => {
    const pick = selectionPick
    if (pick && commands.matches(event)) {
      // A click is still finding its point: the key is meant for the selection that click makes,
      // not for the one before it, so it waits for the pick.
      event.preventDefault()
      void pick.catch(() => undefined).then(() => setTimeout(() => commands.handle(event, true)))
      return
    }
    commands.handle(event)
  })
  const overlays = new ResizeObserver(placeOverlays)
  for (const observed of [viewportContainer, element('view-tools'), document.querySelector<HTMLElement>('.tools')!]) {
    overlays.observe(observed)
  }
  autosaver.state.subscribe(showSaveState)
  editQueue.state.subscribe(showSaveState)
  areaSaver.state.subscribe(showSaveState)
  // In development, Vite reloads the page when a file changes; that must not ask first.
  let devReload = false
  import.meta.hot?.on('vite:beforeFullReload', () => { devReload = true })
  window.addEventListener('beforeunload', event => {
    // Label changes are on the server once sent, and so is the area once saved.
    if (devReload || (!autosaver.unsaved && !editQueue.unsaved && !areaSaver.unsaved)) return
    event.preventDefault()
    event.returnValue = ''
  })
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'hidden') return
    for (const saver of [autosaver, areaSaver, cameraSaver]) if (saver.unsaved) void saver.flush()
  })
  plotButton.addEventListener('click', showPlotBrowser)
  element('empty-choose').addEventListener('click', showPlotBrowser)
  element('open-plot').addEventListener('click', showPlotBrowser)
  element('start-tutorial-button').addEventListener('click', () => { void startTutorial() })
  element('library-folders').addEventListener('click', () => void editLibraryFolders())
  // Dropping LAS/LAZ or project files on the window uploads the first one, like Open file…;
  // a `*.labels.json` dropped with it says where its labels came from.
  window.addEventListener('dragover', event => {
    if (!event.dataTransfer?.types.includes('Files')) return
    event.preventDefault()
    event.dataTransfer.dropEffect = 'copy'
  })
  window.addEventListener('drop', event => {
    const files = [...event.dataTransfer?.files ?? []]
    if (!files.length) return
    event.preventDefault()
    if (!opening) openFiles(files)
  })
  reset.addEventListener('click', () => {
    lasso.cancelDraft()
    viewport.reset()
    // The whole plot, as when it opened: a focus on one instance ends too.
    if (focusMode !== 'normal') {
      setFocus('normal')
      renderUi()
    }
  })
  input.addEventListener('change', () => {
    const files = [...input.files ?? []]
    input.value = ''
    if (files.length) openFiles(files)
  })
  color.addEventListener('change', () => {
    const field = cloud?.fields.find(field => String(field.id) === color.value)
    if (field) scale.value = field.categorical ? 'categories' : 'gradient'
    preferLabels = color.value === 'labels'
    void updateColors()
  })
  scale.addEventListener('change', () => { void updateColors() })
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
  element('frame-rate').hidden = !debug
  const warning = element('gpu-warning')
  warning.hidden = gpu.kind !== 'software'
  warning.textContent = 'The browser draws without graphics hardware (' + gpu.name + '), so the viewer will be very slow. '
    + 'Turn on hardware acceleration in the browser settings and restart the browser.'
}

function report(error: unknown) {
  status(error instanceof Error ? error.message : 'Something went wrong.', true)
}

function notify(message: string) {
  toasts.show(message)
}

function notifyProtectedSkipped(count: number) {
  toasts.show(counts.format(count) + (count === 1 ? ' point' : ' points') + ' of reviewed instances left out',
    { kind: 'protect-reviewed' })
}

function warn(message: string) {
  toasts.show(message, { error: true })
}

/** Confirms an edit and offers to undo it. Only the latest edit keeps its Undo button. */
function confirmEdit(message: string) {
  toasts.show(message, { kind: 'edit', action: { label: 'Undo', run: () => { void changeHistory('undo', false, true) } } })
}

function openMenu() {
  menu.hidden = false
  menuButton.setAttribute('aria-expanded', 'true')
}

/** Applies the point size and shading to the view and shows them on their controls. */
function showDisplay(settings: DisplaySettings) {
  const { pointSize, edl, ssao } = settings
  viewport.setPointSize(pointSize)
  if (Number(pointSizeSlider.value) !== pointSize) pointSizeSlider.value = String(pointSize)
  pointSizeValue.value = pointSize + ' px'
  const shaded = viewport.setShading({
    edl: edl ? { strength: settings.edlStrength, radius: EDL_RADIUS } : undefined,
    ssao: ssao ? { strength: settings.ssaoStrength, radius: settings.ssaoRadius } : undefined,
  })
  if (!shaded) {
    notify('This GPU cannot draw eye-dome lighting or ambient occlusion.')
    display.set({ edl: false, ssao: false })
    return
  }
  edlButton.setAttribute('aria-pressed', String(edl))
  showSlider(edlStrengthSlider, edlStrengthValue, settings.edlStrength, settings.edlStrength.toFixed(1))
  ssaoButton.setAttribute('aria-pressed', String(ssao))
  showSlider(ssaoStrengthSlider, ssaoStrengthValue, settings.ssaoStrength, settings.ssaoStrength.toFixed(1))
  showSlider(ssaoRadiusSlider, ssaoRadiusValue, settings.ssaoRadius, settings.ssaoRadius.toFixed(1) + ' m')
  applyContext()
}

/** A press of G shorter than this switches the context on or off; a longer one only shows it while held. */
const TAP_MS = 250

/** Whether the context shows now: as switched, flipped while G is held, and always while extending. */
function contextVisible() {
  return extending || contextShown !== contextHeld
}

/** Draws the context faded as set, or not at all while it doesn't show. */
function applyContext() {
  const { contextStrength } = display.get()
  const visible = contextVisible()
  viewport.setContextStrength(visible ? contextStrength : 0)
  const slider = element<HTMLInputElement>('context-opacity')
  if (Number(slider.value) !== contextStrength) slider.value = String(contextStrength)
  element('show-context').setAttribute('aria-pressed', String(visible))
  element('context-options').hidden = !visible
}

/** Switches the context on or off, as tapping G or the Context button does. */
function setContextShown(shown: boolean) {
  contextShown = shown
  applyContext()
}

/** G went down: flips the context until it comes up. */
function pressContext() {
  contextHeld = true
  contextPressed = performance.now()
  applyContext()
}

/** V: while held, the selection shows the plain colors under it. */
function setPeek(peek: boolean) {
  peeking = peek
  viewport.setPeek(peek)
}

/** G came up: a tap keeps the flip, a hold undoes it. */
function releaseContext(tap: boolean) {
  contextHeld = false
  if (tap) contextShown = !contextShown
  applyContext()
}


/** D: highlights the points the open edit changes, or stops. */
function toggleShowChanges() {
  showingChanges = !showingChanges
  renderUi()
}

/** The commit or edit step of a row in the history drawer. */
function historyItemAt(target: HTMLElement) {
  const button = target.closest('li')?.querySelector<HTMLButtonElement>('button[data-position]')
  const position = Number(button?.dataset.position)
  if (!button || !position) return undefined
  if (button.dataset.list === 'commit') return editing.history.commits[position - 1]
  const step = editing.transaction?.steps[position - 1]
  return step?.kind === 'edit' ? step : undefined
}

/**
 * Highlights the points of the commit or step under the pointer in the history
 * drawer, or else those the open edit changes while Show is on.
 */
function refreshMarks() {
  const field = activeFieldInfo()
  const left = showingLeft && field && cloud ? pointsLeft(cloud, field) : undefined
  const key = [cloud?.id, opening, editing.revision, showingChanges, hoveredChange?.id, left && leftPoints?.key].join(':')
  if (key === marksShown) return
  marksShown = key
  const request = ++marksRequest
  const target = hoveredChange
  // Changes show even where they moved points into a hidden class; what's left keeps to what is shown.
  const changes = !!cloud && !opening && (!!target || (showingChanges && !!editing.transaction))
  void (async () => {
    let points: Uint32Array | undefined
    try {
      if (!cloud || opening) points = undefined
      else if (target) points = await editing.pointsChangedBy(target)
      else if (showingChanges && editing.transaction) points = await editing.changedPoints()
      else if (left) points = await left
    } catch {
      points = undefined
    }
    if (request !== marksRequest) return
    viewport.setMarked(points?.length ? points : undefined, changes)
  })()
}

function showSlider(slider: HTMLInputElement, output: HTMLOutputElement, value: number, text: string) {
  if (Number(slider.value) !== value) slider.value = String(value)
  output.value = text
}

/** The option panels that open from the arrows next to EDL and SSAO. */
function shadingPanels() {
  return ['edl', 'ssao'].map(id => ({ button: element<HTMLButtonElement>(id + '-options-button'), panel: element(id + '-options') }))
}

function openShadingPanel() {
  return shadingPanels().find(({ panel }) => !panel.hidden)?.panel
}

/** Opens one option panel, or closes them all. */
function setShadingPanel(open: HTMLElement | undefined) {
  for (const { button, panel } of shadingPanels()) {
    panel.hidden = panel !== open
    button.setAttribute('aria-expanded', String(panel === open))
  }
}

function toggleEdl() {
  display.set({ edl: !display.get().edl })
}

function toggleSsao() {
  display.set({ ssao: !display.get().ssao })
}

function closeMenu() {
  menu.hidden = true
  menuButton.setAttribute('aria-expanded', 'false')
}

function openAreasMenu() {
  if (!cloud || opening) return
  closeMenu()
  areasMenu.hidden = false
  areasButton.setAttribute('aria-expanded', 'true')
  renderAreasList()
  void refreshCoverage()
}

function closeAreasMenu() {
  areasMenu.hidden = true
  areasButton.setAttribute('aria-expanded', 'false')
}

/** Opens the Height panel; with `focus`, puts the keyboard on its From slider. */
function openHeightPanel(focus = false) {
  if (!cloud || opening) return
  closeMenu()
  closeAreasMenu()
  setShadingPanel(undefined)
  heightPanel.hidden = false
  heightButton.setAttribute('aria-expanded', 'true')
  if (heightBase === 'ground') findGroundHeights()
  renderHeight()
  if (focus) heightFrom.focus()
}

function closeHeightPanel() {
  heightPanel.hidden = true
  heightButton.setAttribute('aria-expanded', 'false')
}

/**
 * Sets the height slice, or shows all heights again. Points outside are hidden like
 * hidden points, and the selection keeps only the points inside; widening the slice
 * gives back the selected points that left it, as showing a class does, but never stretches
 * a lasso or stroke drawn inside it over the points it shows only now.
 */
function setHeightSlice(slice: HeightSlice | undefined, dragging = false) {
  const range = sliceRange()
  if (!cloud || (slice && !range)) return
  heightSlice = slice
  const limits = slice && range && sliceLimits(slice, range)
  const ground = heightBase === 'ground' ? groundSlice?.centimetres : undefined
  window.clearTimeout(heightReplay)
  heightReplay = undefined
  if (dragging) {
    // The view follows at once; the selection, which can take tens of milliseconds, once the slider rests.
    viewport.setHeightLimits(limits, false, ground)
    heightReplay = window.setTimeout(settleHeightSlice, HEIGHT_SETTLE_MS)
  } else {
    showLassoCount(viewport.setHeightLimits(limits, true, ground))
  }
  renderHeight()
}

/** The heights the slice can take: above the ground, or above the plot's lowest point. None while the ground is being found. */
function sliceRange() {
  return heightBase === 'ground' ? groundForSlice()?.range : heightRange
}

/** The heights above the ground under the open plot's points, once found. */
function groundForSlice() {
  const heights = groundHeights?.positions === viewport.positions ? groundHeights?.heights : undefined
  if (!heights) return
  if (groundSlice?.heights !== heights) groundSlice = { heights, centimetres: centimetres(heights), range: groundRangeOf(heights) }
  return groundSlice
}

/** Finds the ground under the open plot's points, unless it is known or being found; then applies the slice again. */
function findGroundHeights() {
  const positions = viewport.positions
  if (!positions || groundHeights?.positions === positions || groundSearch?.positions === positions) return
  groundSearch?.controller.abort()
  const controller = new AbortController()
  groundSearch = { positions, controller }
  void findGround(positions, controller.signal).then(heights => {
    if (groundSearch?.controller === controller) groundSearch = undefined
    if (viewport.positions !== positions) return
    groundHeights = { positions, heights }
    if (heightBase === 'ground') applyHeightBase()
  }).catch(error => {
    if (controller.signal.aborted) return
    if (groundSearch?.controller === controller) groundSearch = undefined
    report(error)
  })
}

/**
 * Measures the height slice from the ground or from the plot's lowest point. The slice
 * keeps its heights, now above the other base; the choice is remembered.
 */
function setHeightBase(base: HeightBase) {
  if (base === heightBase) return
  heightBase = base
  heightBaseSelect.value = base
  try {
    localStorage.setItem(HEIGHT_BASE, base)
  } catch {
    // Remembered for this page only.
  }
  if (base === 'ground') findGroundHeights()
  applyHeightBase()
}

/** Applies the slice in the current base, kept to its heights; while the ground is being found, all heights show. */
function applyHeightBase() {
  const range = sliceRange()
  if (!range) {
    if (cloud) showLassoCount(viewport.setHeightLimits(undefined))
    renderHeight()
    return
  }
  setHeightSlice(heightSlice && withFrom(heightSlice, heightSlice.from, range))
}

function readHeightBase(): HeightBase {
  try {
    return localStorage.getItem(HEIGHT_BASE) === 'lowest' ? 'lowest' : 'ground'
  } catch {
    return 'ground'
  }
}

/** Brings the selection up to date with a height slice set by dragging, if it isn't yet. */
function settleHeightSlice() {
  if (heightReplay === undefined) return
  window.clearTimeout(heightReplay)
  heightReplay = undefined
  showLassoCount(viewport.replaySelection())
}

/** Shows the height slice on the Height button and in its panel. */
function renderHeight(typedOver = false) {
  const slice = heightSlice
  const range = sliceRange()
  const text = heightButtonText(slice && range ? shownSlice(slice, range) : slice)
  if (heightButton.textContent !== text) heightButton.textContent = text
  heightButton.setAttribute('aria-pressed', String(!!slice))
  if (heightPanel.hidden) return
  heightBaseSelect.value = heightBase
  element('height-note').textContent = (heightBase === 'ground'
    ? 'Metres above the ground under each point, the lowest points around it.'
    : "Metres above the plot's lowest point.") + " Points outside are not drawn and can't be selected."
  heightFrom.disabled = heightTo.disabled = heightFromValue.disabled = heightToValue.disabled = !range
  if (!range) {
    element('height-summary').textContent = heightBase === 'ground' && cloud ? 'Finding the ground…' : ''
    return
  }
  const top = topHeight(range)
  const from = slice?.from ?? 0
  const to = slice?.to ?? top
  // The maximum first: a value past the old one would be cut to it.
  heightFrom.max = heightTo.max = String(heightSteps(range))
  for (const [input, height] of [[heightFrom, from], [heightTo, to]] as const) {
    const position = heightPosition(height, range)
    if (Number(input.value) !== position) input.value = String(position)
  }
  const shown = shownSlice({ from, to }, range)
  // A field being typed in keeps what is typed.
  for (const [input, height] of [[heightFromValue, shown.from], [heightToValue, shown.to]] as const) {
    if (typedOver || document.activeElement !== input) input.value = height.toFixed(1)
    input.max = topHeight(range).toFixed(1)
  }
  element('height-summary').textContent = slice
    ? formatSlice(shown)
    : 'All heights, ' + formatHeight(range.highest - range.lowest) + (heightBase === 'ground' ? ' above the ground' : '')
}

/** The saved area the current area came from, and whether it changed since. */
function currentOrigin() {
  const origin = scope && areaOrigins.get(scope.points)
  const area = origin && savedAreas.find(entry => entry.id === origin.id)
  return area && { area, changed: origin.points !== scope!.points }
}

function renderAreasList() {
  if (areasMenu.hidden) return
  const origin = currentOrigin()
  const field = activeFieldInfo()
  renderAreasMenu(areasMenu, {
    canSave: !!scope && !pending(),
    update: origin?.changed ? origin.area.name : undefined,
    areas: savedAreas.map(area => {
      const mark = field && area.done[field.name]
      return {
        id: area.id, name: area.name, points: area.points, current: area === origin?.area && !origin.changed,
        done: !!mark, changed: !!mark?.changed,
      }
    }),
    toggle: scope ? 'whole' : lastArea ? 'back' : undefined,
    field: field?.name,
    coverage: field && coverage?.field === field.id ? coverage.value : undefined,
    showingLeft,
  })
}

/** The done mark of a saved area for the edited field. */
function doneMark(area: SavedArea) {
  const field = activeFieldInfo()
  return field && area.done[field.name]
}

/** Fetches how much of the plot the areas done for the edited field cover. */
async function refreshCoverage() {
  const dataset = cloud
  const field = activeFieldInfo()
  if (!dataset || !field) return
  try {
    const value = await (await request(cloudUrl(dataset) + '/fields/' + field.id + '/coverage')).json() as Coverage
    if (cloud !== dataset) return
    coverage = { field: field.id, value }
    renderAreasList()
  } catch {
    // The menu shows the count of done areas without the share of points.
  }
}

/** The points in no area done for the edited field, fetched once per set of done marks. */
function pointsLeft(dataset: Cloud, field: { id: number; name: string }) {
  const marks = savedAreas.map(area => area.id + ':' + (area.done[field.name]?.at ?? '') + ':' + area.updatedAt).join(',')
  const key = dataset.id + '/' + field.id + '/' + marks
  if (leftPoints?.key !== key) {
    const points = buffer(cloudUrl(dataset) + '/fields/' + field.id + '/left')
      .then(ranges => ranges.byteLength ? decodeRanges(ranges, dataset.pointCount) : NO_POINTS)
    points.catch(() => { if (leftPoints?.points === points) leftPoints = undefined })
    leftPoints = { key, points }
  }
  return leftPoints.points
}

/**
 * Marks a saved area done for the edited field, or not done. An area whose labels
 * changed since it was marked done is confirmed as done again instead.
 */
function toggleDone(area: SavedArea) {
  const field = activeFieldInfo()
  const mark = field && area.done[field.name]
  return field ? setDone(area, !mark || mark.changed) : Promise.resolve(undefined)
}

/** Marks a saved area done for the edited field, or not; marking it done again clears its changed flag. */
async function setDone(area: SavedArea, done: boolean) {
  const dataset = cloud
  const field = activeFieldInfo()
  if (!dataset || !field) return
  try {
    const response = await request(cloudUrl(dataset) + '/areas/' + area.id + '/done/' + field.id, { method: done ? 'PUT' : 'DELETE' })
    const changed = await response.json() as SavedArea
    if (cloud !== dataset) return
    savedAreas = savedAreas.map(entry => entry.id === changed.id ? changed : entry)
    renderUi()
    await refreshCoverage()
    return changed
  } catch (error) {
    if (cloud === dataset) report(error)
  }
}

/** Shift+A: marks the current saved area done and goes to the next one that isn't. */
async function markDoneAndNext() {
  const origin = currentOrigin()
  const field = activeFieldInfo()
  if (!origin || origin.changed || !field || pending()) return
  const mark = origin.area.done[field.name]
  if ((!mark || mark.changed) && !await setDone(origin.area, true)) return
  const index = savedAreas.findIndex(area => area.id === origin.area.id)
  const next = [...savedAreas.slice(index + 1), ...savedAreas.slice(0, index)].find(area => !area.done[field.name])
  if (next) {
    await goToSavedArea(next)
    return
  }
  await refreshCoverage()
  const covered = coverage?.field === field.id ? coverage.value : undefined
  if (covered && covered.points >= covered.total) {
    notify('Every point is in an area done for ' + field.name + '. The field is finished.')
    return
  }
  const share = covered ? ' · ' + percent(covered.points, covered.total) + ' of the points' : ''
  notify('Every saved area is done for ' + field.name + share + '. Isolate what’s left (Areas) to cut the next one.')
}

/** Makes every point outside the areas done for the edited field the area. */
async function isolateLeft() {
  const dataset = cloud
  const field = activeFieldInfo()
  if (!dataset || !field || opening || pending() || drafting()) return
  try {
    const points = await pointsLeft(dataset, field)
    if (cloud !== dataset || opening || pending()) return
    if (!points.length) {
      notify('Every point is in an area done for ' + field.name + '.')
      return
    }
    enterArea(points, viewport.cameraView(), 'Isolated what’s left for ' + field.name + ' · ' + counts.format(points.length) + ' points')
    // What's left can be anywhere in the plot, often far from the chunk just done.
    const box = scopeBox()
    if (box) {
      viewport.frameBox(box.min, box.max)
      cameraSaver.markDirty()
    }
  } catch (error) {
    if (cloud === dataset) report(error)
  }
}

function toggleShowLeft() {
  showingLeft = !showingLeft && !!activeFieldInfo()
  renderUi()
}

let savedAreasRefresh: Promise<void> | undefined
/** Reloads the saved areas once the edits are stored, to show which done areas they changed. */
function refreshSavedAreasAfterEdits() {
  const dataset = cloud
  if (!dataset || !savedAreas.some(area => Object.keys(area.done).length) || savedAreasRefresh) return
  savedAreasRefresh = (async () => {
    try {
      await editQueue.flush()
      const areas = await (await request(cloudUrl(dataset) + '/areas')).json() as SavedArea[]
      if (cloud !== dataset) return
      savedAreas = areas
      renderUi()
    } catch {
      // The marks show at the next refresh or reload.
    } finally {
      savedAreasRefresh = undefined
    }
  })()
}

function runAreaAction(action: AreasMenuAction, area: SavedArea | undefined) {
  switch (action) {
    case 'save': return void saveAreaAs()
    case 'update': {
      const origin = currentOrigin()
      return void (origin && storeArea(origin.area.name, origin.area))
    }
    case 'go': return void (area && goToSavedArea(area))
    case 'rename': return void (area && renameSavedArea(area))
    case 'delete': return void (area && deleteSavedArea(area))
    case 'toggle': return toggleArea()
    case 'done': return void (area && toggleDone(area))
    case 'isolate-left': return void isolateLeft()
    case 'show-left': return toggleShowLeft()
  }
}

/** Asks for a name and saves the isolated area with the camera on the server. */
async function saveAreaAs() {
  if (!cloud || !scope) return
  const dataset = cloud
  const name = await askText('Name this area to come back to it, for example "NE corner":', 'Save', 'Area ' + (savedAreas.length + 1), 80)
  if (!name?.trim() || cloud !== dataset || !scope) return
  await storeArea(name)
}

/** Saves the current area, or replaces `replace` with it. The server copies the area it stores. */
async function storeArea(name: string, replace?: SavedArea) {
  const dataset = cloud
  const points = scope?.points
  if (!dataset || !points) return
  try {
    await areaSaver.flush()
    if (cloud !== dataset) return
    if (areaSaver.unsaved || scope?.points !== points) throw Error('The area is not stored on the server yet. Try again in a moment.')
    const response = await request(cloudUrl(dataset) + '/areas' + (replace ? '/' + replace.id : ''), {
      method: replace ? 'PUT' : 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, camera: viewport.cameraView() }),
    })
    const saved = await response.json() as SavedArea
    if (cloud !== dataset) return
    savedAreas = replace ? savedAreas.map(area => area.id === saved.id ? saved : area) : [...savedAreas, saved]
    areaOrigins.set(points, { id: saved.id, points })
    notify((replace ? 'Updated area ' : 'Saved area ') + saved.name + ' · ' + counts.format(saved.points) + ' points')
    renderUi()
  } catch (error) {
    if (cloud === dataset) report(error)
  }
}

/** Isolates a saved area and moves the camera to where it was saved. */
async function goToSavedArea(area: SavedArea) {
  const dataset = cloud
  if (!dataset || opening || pending() || drafting()) return
  try {
    const ranges = await buffer(cloudUrl(dataset) + '/areas/' + area.id)
    if (cloud !== dataset || opening || pending()) return
    const points = decodeRanges(ranges, dataset.pointCount)
    enterArea(points, area.camera, 'Went to area ' + area.name, { id: area.id, points })
  } catch (error) {
    if (cloud === dataset) report(error)
  }
}

/** Makes `points` the area, clears the selection, and moves the camera. */
function enterArea(points: Uint32Array, camera: CameraView, message: string, origin?: AreaOrigin) {
  pickRequest++
  cancelMove()
  lasso.cancelDraft()
  if (origin) areaOrigins.set(points, origin)
  // A new area, not a refinement of the current one: it keeps only an origin of its own.
  changeArea(points, message, selectionNow(), NO_POINTS, false)
  endFocusOutsideArea()
  viewport.setCameraView(camera)
  cameraSaver.markDirty()
  renderUi()
}

/**
 * Ends a focus on an instance with no point in the area, which would leave the view empty,
 * such as when A brings back an area whose points have since moved to another instance.
 */
function endFocusOutsideArea() {
  const instances = instanceSource()
  if (!scope || !instanceFocus() || !focusTarget || !instances) return
  for (const point of scope.points) if (instances[point] === focusTarget) return
  const label = activeEdits?.instances.get(focusTarget)?.label ?? focusTarget
  setFocus('normal')
  notify('Instance ' + label + ' has no points in this area, so the whole area shows.')
}

/** A: from the area to the whole plot, and back to the same area and view. */
function toggleArea() {
  if (!cloud || opening || pending() || drafting()) return
  if (scope) {
    const selected = selectionNow()
    changeArea(undefined, 'Showed the whole plot', selected, selected)
  } else if (lastArea) {
    const { points, camera } = lastArea
    enterArea(points, camera, 'Back to the area · ' + counts.format(points.length) + ' points')
  }
}

async function renameSavedArea(area: SavedArea) {
  const dataset = cloud
  if (!dataset) return
  const name = await askText('Rename the area:', 'Rename', area.name, 80)
  if (!name?.trim() || name.trim() === area.name || cloud !== dataset) return
  try {
    const response = await request(cloudUrl(dataset) + '/areas/' + area.id, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name }),
    })
    const renamed = await response.json() as SavedArea
    if (cloud !== dataset) return
    savedAreas = savedAreas.map(entry => entry.id === renamed.id ? renamed : entry)
    renderUi()
  } catch (error) {
    if (cloud === dataset) report(error)
  }
}

async function deleteSavedArea(area: SavedArea) {
  const dataset = cloud
  if (!dataset) return
  if (!await askConfirm('Delete the saved area ' + area.name + '? Its points keep their labels; only the saved cutout goes.', 'Delete', true)) return
  if (cloud !== dataset) return
  try {
    await request(cloudUrl(dataset) + '/areas/' + area.id, { method: 'DELETE' })
    if (cloud !== dataset) return
    savedAreas = savedAreas.filter(entry => entry.id !== area.id)
    renderUi()
  } catch (error) {
    if (cloud === dataset) report(error)
  }
}

/** Updates every control from the current state. */
function renderUi() {
  const busy = opening || pending()
  const loaded = !!cloud && !opening
  open.disabled = plotButton.disabled = opening
  reset.disabled = color.disabled = scale.disabled = instanceField.disabled = !loaded
  areasButton.disabled = !loaded
  if (!loaded) closeAreasMenu()
  heightButton.disabled = !loaded
  if (!loaded) closeHeightPanel()
  renderHeight()
  renderAreasList()
  renderNeighbourAction()
  tabs.semantic.disabled = !loaded || !cloud?.fields.some(isClassField)
  tabs.instances.disabled = !loaded
  pivotCrosshair.hidden = !loaded || drafting()
  lassoButton.setAttribute('aria-pressed', String(lassoTool()))
  brushButton.setAttribute('aria-pressed', String(brushTool()))
  segmentButton.setAttribute('aria-pressed', String(segmentTool()))
  wandButton.setAttribute('aria-pressed', String(wandTool()))
  const segmentState = segmenter?.state.get()
  // Without SNAP the button looks disabled, but a click still says why.
  const service = segmentState?.service
  tutorial.setSegmentWorks(service !== 'off')
  segmentButton.setAttribute('aria-disabled', String(service !== 'ready'))
  segmentButton.title = service === 'ready' || service === undefined
    ? 'Click an object to select it, computed by SNAP; more clicks add missed parts (S)'
    : service === 'starting' ? 'Segment: SNAP is starting, ready in a few seconds (S)' : (segmentState?.serviceError ?? 'Segment is off') + ' (S)'
  segmentDomain.parentElement!.hidden = !segmentTool()
  element('wand-reach').hidden = !wandTool()
  wandReach.options[0].textContent = mode === 'semantic' ? 'the whole class' : 'the whole instance'
  if (segmentState && segmentDomain.value !== segmentState.domain) segmentDomain.value = segmentState.domain
  brushSize.hidden = !brushTool()
  farLimitControl.hidden = !lassoTool() && !brushTool()
  renderFarLimit()
  const { brushRadius } = selection.get()
  if (brushTool() && brushSizeValue.value !== brushRadius + ' px') {
    brushSizeValue.value = brushRadius + ' px'
    // While the slider is dragged, keep its position, so it doesn't jump between rounded sizes.
    if (radiusAt(Number(brushSizeSlider.value) / 1000) !== brushRadius) {
      brushSizeSlider.value = String(Math.round(sliderPosition(brushRadius) * 1000))
    }
  }
  finishLassoButton.hidden = !drafting()
  finishLassoButton.disabled = selection.get().corners < 3
  const inside = !!editing.transaction
  const undoTarget = historyTarget('undo')
  const redoTarget = historyTarget('redo')
  undoButton.disabled = busy || !cloud || !undoTarget
  redoButton.disabled = busy || !cloud || !redoTarget
  const keys = (id: string) => commands.keys(id).length ? ' (' + commands.keys(id).map(key => formatChord(key)).join(' or ') + ')' : ''
  const back = (target: typeof undoTarget) => target?.kind === 'edit' && target.inside
  undoButton.title = (undoTarget ? (back(undoTarget) ? 'Back: ' : 'Undo: ') + undoTarget.message : inside ? 'Back' : 'Undo') + keys('undo')
  redoButton.title = (redoTarget ? (back(redoTarget) ? 'Forward: ' : 'Redo: ') + redoTarget.message : inside ? 'Forward' : 'Redo') + keys('redo')
  renderTransaction()
  renderScope()
  refreshMarks()
  renderHistory()
  exportButton.disabled = saveProjectButton.disabled = discardButton.disabled = busy || !!downloading || !cloud
  compactButton.disabled = busy || !!downloading || !cloud || !compactable
  compactButton.title = cloud && !compactable
    ? 'This plot\'s edit log records how each edit was made, for evaluating annotation errors. Compacting would drop undone and discarded edits, so it is off.'
    : ''
  saveProjectButton.textContent = downloading === 'project' ? 'Saving project…' : 'Save project'
  exportButton.textContent = downloading === 'laz' ? 'Exporting LAZ…' : 'Export LAZ'
  lassoButton.disabled = brushButton.disabled = segmentButton.disabled = wandButton.disabled = busy || !cloud
  focusButton.disabled = busy || !activeEdits
  focusButton.setAttribute('aria-pressed', String(focusMode !== 'normal'))
  element('focus-label').textContent = { normal: 'Focus', neighbours: 'Neighbours', isolated: 'Isolated' }[focusMode]
  focusButton.hidden = mode !== 'instances'
  renderStrayParts()
  renderOrphans()
  renderStemCheck()
  renderCrownCheck()
  renderSuggestionKey()
  renderTreeSplit()
  // While a move waits for its destination, the other instances keep their colors, so the target can be told apart.
  viewport.setDimOthers(!moveSelection)
  // The make-up list opens for one selection at a time, so it doesn't cover the view for the next one.
  if (!selectedCount()) makeupOpen = makeupAll = false
  editClassesButton.disabled = busy || !activeEdits
  renderNoInstanceField()
  reviewControls()
  renderActionBar(actionBar, actionModel(), touchBar)
  renderHint()
}

function actionModel(): ActionBarModel {
  const edits = activeEdits
  if (!edits || opening || pending()) return { kind: 'hidden' }
  if (treeSplit) return treeSplitModel(treeSplit)
  if (moveSelection) return { kind: 'move', count: moveSelection.length }
  if (selectedCount() > 0) {
    if (mode === 'semantic') {
      const classes = classCatalog.map(({ group, label }) => {
        const entry = activeClasses.get(label)
        return { group, name: entry?.name ?? 'Class ' + label, color: entry?.color ?? GREY, key: entry?.key }
      })
      return { kind: 'classes', count: selectedCount(), classes, area: !!scope, makeup: makeupModel(), escLeavesTool: escLeavesTool() }
    }
    const makeup = makeupModel()
    // The instance in focus is not its own neighbour, so the bar offers it separately: lassoing a
    // branch that a neighbour took and moving it back is the commonest fix.
    const focusInstance = activeGroup ? edits.instances.get(activeGroup) : undefined
    const allFocus = makeup?.entries.length === 1 && makeup.entries[0].group === activeGroup
    return {
      kind: 'instances', count: selectedCount(), labels: !!activeFieldInfo()?.treeEdits, area: !!scope, makeup,
      escLeavesTool: escLeavesTool(),
      focus: focusInstance && !allFocus
        ? { group: activeGroup, label: focusInstance.label, color: focusInstance.color as [number, number, number], key: '0' }
        : undefined,
      neighbours: neighbours.slice(0, NEIGHBOUR_KEYS).map(({ group }, index) => ({
        group,
        label: edits.instances.get(group)?.label ?? '?',
        color: (edits.instances.get(group)?.color ?? GREY) as [number, number, number],
        key: String(index + 1),
      })),
      touching: touchingSelection()?.touches.flatMap(({ group, touching }) => {
        const instance = edits.instances.get(group)
        if (!instance) return []
        const neighbour = neighbours.slice(0, NEIGHBOUR_KEYS).findIndex(entry => entry.group === group)
        return [{
          group, label: instance.label, color: (instance.color ?? GREY) as [number, number, number],
          touching, of: selectedCount(), reach: TOUCH_REACH, about: touchSearch?.result?.sampled,
          key: neighbour < 0 ? undefined : String(neighbour + 1), suggested: group === selectionTarget(),
        }]
      }),
    }
  }
  if (mode === 'instances' && activeGroup) {
    const label = edits.instances.get(activeGroup)?.label
    if (label !== undefined) return { kind: 'instance', label, count: groupCount(edits, activeGroup), splitTrees: canSplitTrees() }
  }
  return { kind: 'hidden' }
}

/**
 * The instances that touch the selection, once the search for the current selection and labels
 * is done; until then none. Starts the search when either changed.
 */
function touchingSelection() {
  const edits = activeEdits
  const positions = viewport.positions
  if (mode !== 'instances' || !edits || !positions || !cloud || activeField === undefined || !selectedCount()) {
    stopTouchSearch()
    return undefined
  }
  const key = [cloud.id, activeField, viewport.selectionRevision, editRevision].join(':')
  if (touchSearch?.key === key) return touchSearch.result
  stopTouchSearch()
  const controller = new AbortController()
  const search = { key, controller, timer: 0, result: undefined as TouchingResult | undefined }
  const start = () => {
    if (controller.signal.aborted) return
    // A stroke still changes the selection: wait for it to end.
    if (brush.active || drafting()) {
      search.timer = window.setTimeout(start, TOUCH_DELAY)
      return
    }
    void findTouching(positions, edits.groups, viewport.lassoSelection(), controller.signal).then(result => {
      if (controller.signal.aborted || touchSearch !== search) return
      search.result = result
      renderActionBar(actionBar, actionModel(), touchBar)
    }).catch(error => {
      if (!controller.signal.aborted) report(error)
    })
  }
  search.timer = window.setTimeout(start, TOUCH_DELAY)
  touchSearch = search
  return undefined
}

function stopTouchSearch() {
  if (!touchSearch) return
  touchSearch.controller.abort()
  window.clearTimeout(touchSearch.timer)
  touchSearch = undefined
}

/** What the selection is made of, for the action bar. */
function makeupModel(): Makeup | undefined {
  const entries = selectionMakeup()
  if (!entries.length) return undefined
  // In Instances mode, points of other instances than the one in focus are worth a warning:
  // a lasso through the depth of the view easily takes some of the trees behind it.
  const focus = mode === 'instances' && activeGroup ? entries.find(entry => entry.group === activeGroup) : undefined
  const missing = mode === 'instances' && activeGroup && !focus && activeEdits?.instances.has(activeGroup) ? labelName(activeGroup) : undefined
  return { entries, noun: mode === 'semantic' ? 'classes' : 'instances', focus, open: makeupOpen, all: makeupAll, missing }
}

/** The selected points per class or instance, most first. */
function selectionMakeup(): MakeupEntry[] {
  const edits = activeEdits
  if (!edits || !selectedCount()) return []
  const key = [viewport.selectionRevision, editing.revision, activeField, mode, activeClasses.size].join(':')
  if (makeupCache?.key === key) return makeupCache.entries
  const entries = [...viewport.countSelected(edits.groups)].map(([group, count]): MakeupEntry => {
    const label = edits.instances.get(group)?.label
    const semantic = mode === 'semantic'
    return {
      group, count, name: labelName(group), unassigned: label === undefined,
      color: (label === undefined ? GREY : semantic ? activeClasses.get(label)?.color ?? GREY : edits.instances.get(group)?.color ?? GREY) as [number, number, number],
    }
  }).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, undefined, { numeric: true }))
  makeupCache = { key, entries }
  return entries
}

/** The name of a class or instance of the edited field, for messages. */
function labelName(group: number) {
  const label = activeEdits?.instances.get(group)?.label
  if (label === undefined) return mode === 'semantic' ? 'no class' : 'unassigned'
  return mode === 'semantic' ? className(label) : 'Instance ' + label
}

/** Keeps only the selected points of one class or instance (`keep`), or takes them out. */
function narrowSelection(group: number, keep: boolean) {
  const edits = activeEdits
  const field = activeField
  if (!edits || field === undefined || !selectedCount() || opening || pending() || drafting()) return
  const start = Date.now()
  const previous = selectionNow()
  const next = previous.filter(point => (edits.groups[point] === group) === keep)
  showLassoCount(viewport.setSelection(next))
  const label = edits.instances.get(group)?.label
  const name = labelName(group)
  recordSelection(previous, (keep ? 'Kept only ' : 'Removed ') + name, keep || label === undefined
    ? { kind: 'other', reason: (keep ? 'kept only ' : 'removed ') + name, mode: keep ? 'replace' : 'subtract', start }
    : { kind: 'instance', field, label: String(label), mode: 'subtract', start })
  renderUi()
}

/**
 * Keeps the overlays of the view apart: the action bar sits above the hint line,
 * however many lines it wraps to, the tools on the left wrap before they reach
 * the view tools on the right, and the bars in the middle sit below the view tools
 * and right of the tools when those reach as low.
 */
function placeOverlays() {
  const viewTools = element('view-tools')
  const tools = document.querySelector<HTMLElement>('.tools')!
  viewportContainer.style.setProperty('--hint-height', hint.offsetHeight + 'px')
  // The view tools wrap within a wide box, so their width is how far their groups reach to the left.
  const groups = [...viewTools.children] as HTMLElement[]
  const reach = viewTools.offsetWidth - Math.min(...groups.map(group => group.offsetLeft))
  viewportContainer.style.setProperty('--view-tools-width', reach + 'px')
  const viewToolsBottom = viewTools.offsetTop + viewTools.offsetHeight
  viewportContainer.style.setProperty('--view-tools-bottom', viewToolsBottom + 'px')
  // The bars in the middle start below the view tools, so they only make room for tools reaching lower.
  const toolsBelow = tools.offsetTop + tools.offsetHeight > viewToolsBottom
  viewportContainer.style.setProperty('--tools-right', toolsBelow ? tools.offsetLeft + tools.offsetWidth + 'px' : '0px')
}

/** One line at the bottom of the view with what the mouse and keys do right now. */
function renderHint() {
  const parts: [string, string][] = []
  let title = ''
  if (!cloud || opening) {
    hint.replaceChildren()
    return
  }
  if (treeSplit) {
    title = 'Split into trees · instance ' + treeSplit.label
    parts.push(['Click', treeSplit.seeds.length ? 'the next stem' : 'a stem of each tree'], ['Click a seed / Backspace', 'remove it'])
    if (treeSplit.seeds.length >= 2) parts.push(['Enter', 'apply'])
    parts.push(['Esc', 'cancel'], ['Drag / middle-drag', 'rotate'], ['Right-drag', 'pan'], ['Scroll', 'zoom'])
  } else if (moveSelection) {
    title = moveMerges ? 'Merge' : 'Move'
    parts.push(['Click', 'the destination instance'], ['1 – ' + NEIGHBOUR_KEYS + ' / list', 'a neighbour or listed instance'], ['Esc', 'cancel'])
  } else if (selection.get().rectangle) {
    const { op } = selection.get()
    title = op === 'add' ? 'Rectangle +' : op === 'subtract' ? 'Rectangle −' : 'Rectangle'
    parts.push(['Release', op === 'add' ? 'add what it covers' : op === 'subtract' ? 'remove what it covers' : 'select what it covers'],
      ['Right-click / Esc', 'cancel'])
  } else if (drafting()) {
    const { op } = selection.get()
    title = op === 'add' ? 'Lasso +' : op === 'subtract' ? 'Lasso −' : 'Lasso'
    parts.push(['Click', 'add a corner'], ['Double-click / Enter', 'finish'], ['Click 1st corner', 'close'],
      ['Backspace', 'remove corner'], ['Right-click / Esc', 'cancel'])
  } else if (segmentTool()) {
    const { op, busy, info, clicks, map } = segmenter!.state.get()
    title = clicks.length && op === 'add' ? 'Segment +' : clicks.length && op === 'subtract' ? 'Segment −' : 'Segment'
    const progress = describeMap(map)
    if (progress) title += ' · ' + progress
    if (busy) title += ' · working…'
    else if (info && clicks.length) title += ' · ' + describeResult(info, value => counts.format(value))
    if (clicks.length) {
      parts.push(['Click', 'add to this object'], ['Enter', 'next object'], ['Backspace', 'undo click'], ['Esc', 'take back'])
    } else {
      parts.push(['Click', 'an object'], ['Shift / Ctrl+click', 'add / remove an object'])
    }
    parts.push(['Drag / middle-drag', 'rotate'], ['Right-drag', 'pan'], ['Scroll', 'zoom'], ['S', 'back to view'])
  } else if (wandTool()) {
    const gap = wandGap()
    title = gap === undefined ? 'Wand' : 'Wand · connected, gap ' + gap + ' m'
    const what = mode === 'semantic' ? 'class' : 'instance'
    parts.push(['Click', gap === undefined ? 'select its ' + what : 'select the connected part of its ' + what], ['Shift / Ctrl+click', 'add / remove ' + (gap === undefined ? (mode === 'semantic' ? 'a class' : 'an instance') : 'a connected part')], ['Drag / middle-drag', 'rotate'], ['Right-drag', 'pan'],
      ['Scroll', 'zoom'], ['W', 'back to view'])
  } else if (brushTool()) {
    title = selection.get().erasing ? 'Brush −' : 'Brush'
    parts.push(['Drag', 'paint into the selection'], ['Ctrl+drag', 'erase'], ['Shift+scroll', 'size'], ['Alt+scroll', 'depth'], ['Right-drag', 'pan'],
      ['Middle-drag', 'rotate'], ['Scroll', 'zoom'], ['Esc', 'clear'], ['B', 'back to view'])
  } else if (lassoTool()) {
    title = 'Lasso'
    parts.push(['Click', 'start a polygon'], ['Drag', 'rectangle'], ['Shift', 'add'], ['Ctrl', 'remove'], ['Alt+scroll', 'depth'], ['Right-drag', 'pan'],
      ['Middle-drag', 'rotate'], ['Scroll', 'zoom'], ['X / Esc', 'back to view'])
  } else {
    title = 'View'
    parts.push(['Drag / middle-drag', 'rotate'], ['Right-drag', 'pan'], ['Scroll', 'zoom'], ['Click', 'select'], ['X', 'lasso'], ['B', 'brush'], ['S', 'segment'],
      ['Shift / Ctrl+click', 'lasso add / remove'], ['H', 'hide, again to show'], ['Shift+H', scope ? 'isolate / end' : 'isolate'], ...(scope ? [['G', 'tap / hold: context'], ['R', 'cut from area'], ['A', 'whole plot'], ...(currentOrigin() && !currentOrigin()!.changed ? [['Shift+A', 'done, next area']] : [])] as [string, string][] : lastArea ? [['A', 'back to the area']] as [string, string][] : []), ['I', 'focus'], ['F', 'frame'], ['C', 'colors'], ['Ctrl+K', 'all commands'], ['?', 'keys'])
    if (!markReviewedButton.disabled) parts.push(['Space', reviewRows.some(row => row.group === activeGroup) ? 'done, next' : 'start review'])
  }
  if (selectedCount() > 0 && !moveSelection && !drafting()) parts.push(['Hold V', 'colors under the selection'])
  if (extending && !moveSelection) {
    title = 'Extend · ' + title
    parts.unshift(['Lasso / brush faded points', 'add them to the area'], ['E / Esc', 'stop extending'])
  } else if (cutting && !moveSelection) {
    title = 'Cut · ' + title
    parts.unshift(['Lasso / brush', scope ? 'cut points out of the area' : 'cut points away; the rest becomes the area'], ['R / Esc', 'stop cutting'])
  }
  const heading = document.createElement('b')
  heading.textContent = title
  requestAnimationFrame(placeOverlays)
  hint.dataset.mode = moveSelection || treeSplit ? 'move' : lassoTool() || brushTool() || segmentTool() || wandTool() || drafting() ? 'lasso' : 'view'
  hint.replaceChildren(heading, ...parts.map(([keys, meaning]) => {
    const item = document.createElement('span')
    const key = document.createElement('kbd')
    key.textContent = keys
    item.append(key, ' ' + meaning)
    return item
  }))
}

/** Runs a button of the action bar. With Shift, an edit is committed at once. */
function runAction(action: Action, group: number, quick = false) {
  switch (action) {
    case 'assign': return assignClass(group, quick)
    case 'move': return startMove(quick)
    case 'merge': return startMerge(quick)
    case 'split': return void applyTreeEdit('split', quick)
    case 'unassign': return void applyTreeEdit('unassign', quick)
    case 'clear': return clearSelectionStep()
    case 'hide': return hideSelection(false)
    case 'hide-others': return hideSelection(true)
    case 'isolate': return toggleIsolation()
    case 'cut': return cutCommand()
    case 'cancel-move': return cancelMove()
    case 'split-trees': return startTreeSplit()
    case 'apply-trees': return void applyTreeSplit()
    case 'cancel-trees': return cancelTreeSplit()
    case 'neighbour': return moveSelectionTo(group, quick)
    case 'makeup':
      makeupOpen = !makeupOpen
      return renderUi()
    case 'makeup-more':
      makeupAll = true
      return renderUi()
    case 'keep-only': return narrowSelection(group, true)
    case 'drop': return narrowSelection(group, false)
  }
}

function isClassField(field: Field) {
  return /(^|[^a-z])(?:class(?:ification)?|semantic)(?:[^a-z]|$)|^classification/i.test(field.name)
}

function switchMode(next: EditMode) {
  if (next === mode || opening) return
  modeFields.set(mode, instanceField.value)
  configureMode(next)
  void updateInstanceField()
  sessionChanged()
}

function configureMode(next: EditMode, selected?: string) {
  mode = next
  const semantic = mode === 'semantic'
  tabs.semantic.setAttribute('aria-selected', String(semantic))
  tabs.instances.setAttribute('aria-selected', String(!semantic))
  element('semantic-classes').hidden = !semantic
  element('instance-review').hidden = semantic
  const fields = fieldsFor(mode)
  instanceField.replaceChildren(new Option(semantic ? 'No class field' : 'No instance field', ''))
  for (const field of fields) instanceField.add(new Option(field.name, String(field.id)))
  const preferred = preferredField(mode)
  const value = selected ?? modeFields.get(mode) ?? (preferred ? String(preferred.id) : '')
  instanceField.value = value === '' || fields.some(field => String(field.id) === value) ? value : ''
  renderUi()
}

function fieldsFor(target: EditMode) {
  return cloud?.fields.filter(field => isClassField(field) === (target === 'semantic')) ?? []
}

function preferredField(target: EditMode) {
  const fields = fieldsFor(target)
  return fields.find(field => field.name.toLowerCase() === (target === 'semantic' ? 'classification' : 'instance_id'))
    ?? (target === 'semantic' ? fields[0] : fields.find(field => /instance/i.test(field.name)))
}

/** The field of the other mode, as last chosen there or the preferred one. */
function pairFieldId() {
  const other: EditMode = mode === 'semantic' ? 'instances' : 'semantic'
  const remembered = modeFields.get(other)
  if (remembered !== undefined) return remembered === '' ? undefined : Number(remembered)
  return preferredField(other)?.id
}

function classSource() {
  if (mode === 'semantic') return activeEdits && activeField !== undefined
    ? { field: activeField, groups: activeEdits.groups, labels: classCatalog } : undefined
  return pair
    ? { field: pair.id, groups: pair.groups, labels: pair.labels } : undefined
}

function instanceSource() {
  return mode === 'instances' ? activeEdits?.groups : undefined
}

const instanceFocus = () => focusMode === 'neighbours' || focusMode === 'isolated'

function hiddenSet() {
  const source = classSource()
  if (!source) return undefined
  let hidden = hiddenClasses.get(source.field)
  if (!hidden) hiddenClasses.set(source.field, hidden = new Set())
  return hidden
}

function computeInstanceBoxes() {
  const groups = instanceSource()
  const positions = viewport.positions
  if (!groups || !positions) {
    instanceBoxes = undefined
    return
  }
  let highest = 0
  for (const group of groups) if (group > highest) highest = group
  instanceBoxes = groupBoxes(groups, positions, highest + 1)
}

/** Recomputes which points are visible from the hidden classes, the hidden points, and the focus. */
function updateVisibility() {
  const hidden = hiddenSet()
  const classes = classSource()
  const instances = instanceSource()
  const focusing = instanceFocus() && focusTarget > 0 && !!instances && !!instanceBoxes
  const manual = hiddenPoints
  renderHiddenChip()
  if (!cloud || (!hidden?.size && !focusing && !manual && !scope)) {
    showLassoCount(viewport.setVisibility())
    renderUi()
    return
  }
  const states = new Uint8Array(cloud.pointCount).fill(VISIBLE)
  if (classes && hidden?.size) {
    const hiddenGroups = new Uint8Array(classes.labels.reduce((highest, entry) => Math.max(highest, entry.group), 0) + 1)
    for (const { group, label } of classes.labels) if (hidden.has(label)) hiddenGroups[group] = 1
    for (let point = 0; point < states.length; point++) {
      if (hiddenGroups[classes.groups[point]]) states[point] = HIDDEN
    }
  }
  if (manual) {
    for (let point = 0; point < states.length; point++) if (manual.mask[point]) states[point] = HIDDEN
  }
  if (focusing) {
    const box = boxOf(instanceBoxes!, focusTarget)
    const xyz = viewport.positions!
    const touching = box && focusMode === 'neighbours' ? neighbourhoodOf(focusTarget) : undefined
    // Points with no instance that likely belong to the instance (renderOrphans) show with it,
    // whatever their distance, so a stem section left unassigned shows whole.
    const orphans = orphanCache?.group === focusTarget ? orphanCache.result?.points : undefined
    const kept = orphans?.length ? new Uint8Array(states.length) : undefined
    if (kept) for (const point of orphans!) kept[point] = 1
    for (let point = 0; point < states.length; point++) {
      if (states[point] === HIDDEN || kept?.[point]) continue
      const visible = focusVisible(focusMode, instances![point], focusTarget, touching?.shown, () => !!touching?.touches(point))
      if (!visible) states[point] = HIDDEN
    }
  }
  if (scope) {
    const { mask } = scope
    for (let point = 0; point < states.length; point++) if (states[point] === VISIBLE && !mask[point]) states[point] = CONTEXT
  }
  showLassoCount(viewport.setVisibility(states))
  renderUi()
}

/**
 * H hides the selected points; Shift+H (`others`) hides everything except them and
 * keeps the selection. Pressed again, they show the hidden points: H when nothing is
 * selected, Shift+H when it hid the points last.
 */
function toggleHidden(others: boolean) {
  if (!hiddenPoints || (others ? !hiddenPoints.others : selectedCount() > 0)) {
    hideSelection(others)
    return
  }
  const { selections } = hiddenPoints
  showHiddenPoints()
  // H selects the points it hid again; Shift+H kept its selection all along.
  if (!others && selections.length) {
    segmenter?.finish()
    const previous = selectionNow()
    showLassoCount(viewport.setSelection(mergePoints(selections)))
    tracker.restore(selections.flatMap(hidden => stepsOf.get(hidden) ?? []), viewport.lassoSelection())
    recordSelection(previous, 'Showed the hidden points')
  }
}

/** The points of several sorted lists, sorted and without repeats. */
function mergePoints(lists: readonly Uint32Array[]) {
  if (lists.length === 1) return lists[0]
  const all = new Uint32Array(lists.reduce((sum, list) => sum + list.length, 0))
  let offset = 0
  for (const list of lists) {
    all.set(list, offset)
    offset += list.length
  }
  all.sort()
  let count = 0
  for (let index = 0; index < all.length; index++) if (!count || all[index] !== all[count - 1]) all[count++] = all[index]
  return all.slice(0, count)
}

function hideSelection(others: boolean) {
  if (!cloud || opening || !selectedCount()) return
  const selected = selectionNow()
  const mask = hiddenPoints?.mask ?? new Uint8Array(cloud.pointCount)
  if (others) {
    const keep = new Uint8Array(cloud.pointCount)
    for (const point of selected) keep[point] = 1
    for (let point = 0; point < mask.length; point++) if (!keep[point]) mask[point] = 1
  } else {
    for (const point of selected) mask[point] = 1
  }
  let count = 0
  for (const value of mask) count += value
  const selections = [...hiddenPoints?.selections ?? [], ...others ? [] : [selected]]
  hiddenPoints = { mask, count, others, selections }
  if (!others) clearLasso()
  updateVisibility()
}

function showHiddenPoints() {
  if (!hiddenPoints) return
  hiddenPoints = undefined
  updateVisibility()
}

/** The chip at the top of the view while points are hidden with H or Shift+H. */
function renderHiddenChip() {
  const chip = element('hidden-chip')
  chip.hidden = !hiddenPoints
  if (hiddenPoints) element('hidden-text').textContent = counts.format(hiddenPoints.count) + ' points hidden'
}

function setFocus(next: FocusMode, target = focusTarget) {
  focusMode = target ? next : 'normal'
  focusTarget = focusMode === 'normal' ? 0 : target
  updateVisibility()
}

/** The neighbour search around an instance, cached until the next edit. */
function neighbourhoodOf(group: number) {
  const groups = instanceSource()
  const positions = viewport.positions
  if (!groups || !positions || !group) return
  if (!instanceBoxes) computeInstanceBoxes()
  const box = boxOf(instanceBoxes!, group)
  if (!box) return
  const key = group + ':' + editRevision
  if (neighbourCache?.key !== key) {
    neighbourCache = { key, result: neighbourhood(groups, positions, group, box, instanceBoxes!.length / 6) }
  }
  return neighbourCache.result
}

/** Lists the neighbours of the selected instance in Instances mode. */
function updateNeighbours() {
  neighbours = mode === 'instances' && activeGroup ? neighbourhoodOf(activeGroup)?.neighbours ?? [] : []
  renderNeighbours()
}

function renderNeighbours() {
  const section = element('neighbour-section')
  const edits = activeEdits
  section.hidden = mode !== 'instances' || !activeGroup || !edits
  if (section.hidden || !edits) return
  const list = element('neighbour-list')
  list.replaceChildren(...neighbours.map(({ group, distance }, index) => {
    const item = document.createElement('li')
    const button = document.createElement('button')
    const name = document.createElement('span')
    const swatch = document.createElement('span')
    const detail = document.createElement('span')
    const label = edits.instances.get(group)?.label ?? '?'
    button.type = 'button'
    button.dataset.neighbour = String(group)
    button.dataset.label = String(label)
    swatch.className = 'class-swatch'
    swatch.style.backgroundColor = hexColor((edits.instances.get(group)?.color ?? GREY) as [number, number, number])
    name.className = 'class-name'
    name.append(swatch, ellipsis('Instance ' + label))
    detail.className = 'muted class-detail'
    detail.append(distance < 0.05 ? 'touching' : distance.toFixed(1) + ' m')
    if (index < NEIGHBOUR_KEYS) {
      const key = document.createElement('kbd')
      key.textContent = String(index + 1)
      key.setAttribute('aria-hidden', 'true')
      detail.append(key)
      button.setAttribute('aria-keyshortcuts', String(index + 1))
    }
    button.append(name, detail)
    item.append(button)
    return item
  }))
  renderNeighbourAction()
}

/**
 * A click on a Neighbours row moves the selection when there is one and shows the instance
 * otherwise, so the heading and the rows' tooltips say which it will do. Updates in place.
 */
function renderNeighbourAction() {
  const section = element('neighbour-section')
  if (section.hidden) return
  const list = element('neighbour-list')
  const selected = moveSelection ? 0 : selectedCount()
  const action = moveSelection ? (moveMerges ? 'click: merge into' : 'click: move to') : selected ? 'click: move selection' : ''
  element('neighbour-count').textContent = !neighbours.length ? 'none within 1 m' : action || 'within 1 m'
  list.classList.toggle('moves', !!action)
  for (const button of list.querySelectorAll<HTMLButtonElement>('button[data-neighbour]')) {
    const label = button.dataset.label
    button.title = moveSelection
      ? (moveMerges ? 'Merge the instance into instance ' : 'Move the points to instance ') + label + ' (Shift+click also commits)'
      : selected ? 'Move the ' + counts.format(selected) + ' selected points to instance ' + label + ' (Shift+click also commits)'
        : 'Show instance ' + label + '; with a selection, a click moves it there'
  }
}

function canSelectStrayParts() {
  return !!strayCache?.result?.count && !opening && !pending() && !drafting() && !brush.active
    && !moveSelection && !extending && !cutting
}

/**
 * Search only for the focused instance, and restart when its labels change. The parts are
 * those of the whole instance, as in the review list, whatever is hidden or outside the
 * height slice; the row says how many of their points are in view when not all are.
 */
function renderStrayParts() {
  const edits = activeEdits
  const group = activeGroup
  const positions = viewport.positions
  if (mode !== 'instances' || opening || !group || !edits || !positions) {
    strayCache?.controller.abort()
    strayCache = undefined
    strayPartsRow.hidden = true
    return
  }
  const key = group + ':' + editRevision
  if (strayCache?.key !== key || strayCache.edits !== edits) {
    strayCache?.controller.abort()
    const cache: StraySearch = { key, edits, controller: new AbortController() }
    strayCache = cache
    const { signal } = cache.controller
    void findStrayParts(positions, edits.groups, group, () => true, signal).then(result => {
      if (signal.aborted) return
      cache.result = result
      renderStrayParts()
    }).catch(error => {
      if (!signal.aborted) report(error)
    })
  }
  const result = strayCache.result
  strayPartsRow.hidden = !result?.count
  selectStrayPartsButton.disabled = !canSelectStrayParts()
  // With several parts, a button takes them one at a time and names the part it takes next.
  nextStrayPartButton.hidden = !result || result.count < 2
  nextStrayPartButton.disabled = !canSelectStrayParts()
  if (result && result.count >= 2) {
    const next = nextStrayPart(strayCache)
    const size = result.starts[next + 1] - result.starts[next]
    nextStrayPartButton.textContent = 'Part ' + (next + 1) + ' of ' + counts.format(result.count) + ' ›'
    nextStrayPartButton.title = 'Select stray part ' + (next + 1) + ' alone (' + counts.format(size) + (size === 1 ? ' point' : ' points')
      + ', the parts go largest first) and frame it with its surroundings, so the row above the bar names the instances it touches'
  }
  if (result?.count) {
    const inView = strayPointsInView().length
    strayPartsCount.textContent = counts.format(result.count) + (result.count === 1 ? ' stray part' : ' stray parts')
      + ' · ' + counts.format(result.points.length) + (result.points.length === 1 ? ' point' : ' points')
      + (inView < result.points.length ? ' · ' + counts.format(inView) + ' in view' : '')
  }
}

/** The stray points of the focused instance that can be selected now: not hidden, in the slice and the area. */
function strayPointsInView() {
  const cache = strayCache
  if (!cache?.result) return new Uint32Array(0)
  const revision = viewport.selectabilityRevision
  if (cache.inView?.revision !== revision) {
    const points = cache.result.points.filter(point => viewport.canSelect(point))
    cache.inView = { revision, points }
  }
  return cache.inView.points
}

function selectStrayParts() {
  const result = strayCache?.result
  const label = activeEdits?.instances.get(activeGroup)?.label
  if (!result || label === undefined || !canSelectStrayParts()) return
  pickRequest++
  segmenter?.finish()
  const previous = selectionNow()
  const points = strayPointsInView()
  const hidden = result.points.length - points.length
  if (!points.length) {
    notify('None of the ' + counts.format(result.points.length) + ' stray points is in view: they are hidden, '
      + 'outside the height slice or outside the area.')
    return
  }
  const draft: StepDraft = {
    kind: 'other', reason: 'stray parts of instance ' + label + ' (' + STRAY_GAP + ' m gap)',
    mode: 'replace', start: Date.now(),
  }
  showLassoCount(viewport.setSelection(points))
  recordSelection(previous, 'Selected stray parts', draft)
  if (hidden) notify('Selected the ' + counts.format(points.length) + ' stray points in view; ' + counts.format(hidden)
    + ' more are hidden, outside the height slice or outside the area.')
}

/** The stray part `selectNextStrayPart` takes next: the first, or the one after the last it took. */
function nextStrayPart(cache: StraySearch | undefined) {
  const count = cache?.result?.count ?? 0
  return cache?.part === undefined || !count ? 0 : (cache.part + 1) % count
}

/** Half the side of the smallest box a stray part is framed in, so its surroundings show too. */
const STRAY_FRAME = 4

/**
 * Selects one stray part, the next one largest first, and frames it with its surroundings: a
 * stray part may be the instance's own stem section below a gap or a piece of another tree, and
 * the row above the bar then names the instances that part alone touches.
 */
function selectNextStrayPart() {
  const cache = strayCache
  const result = cache?.result
  const label = activeEdits?.instances.get(activeGroup)?.label
  if (!cache || !result?.count || label === undefined || !canSelectStrayParts()) return
  const part = nextStrayPart(cache)
  cache.part = part
  const all = result.parts.subarray(result.starts[part], result.starts[part + 1])
  const points = all.filter(point => viewport.canSelect(point))
  const name = 'stray part ' + (part + 1) + ' of ' + counts.format(result.count)
  if (!points.length) {
    notify('The ' + counts.format(all.length) + ' points of ' + name + ' are hidden, outside the height slice or outside the area.')
    renderStrayParts()
    return
  }
  pickRequest++
  segmenter?.finish()
  const previous = selectionNow()
  const draft: StepDraft = {
    kind: 'other', reason: name + ' of instance ' + label + ' (' + STRAY_GAP + ' m gap)',
    mode: 'replace', start: Date.now(),
  }
  showLassoCount(viewport.setSelection(points))
  recordSelection(previous, 'Selected ' + name, draft)
  const box = viewport.selectionBox()
  if (box) {
    const min = [0, 1, 2].map(axis => Math.min(box.min[axis], (box.min[axis] + box.max[axis]) / 2 - STRAY_FRAME))
    const max = [0, 1, 2].map(axis => Math.max(box.max[axis], (box.min[axis] + box.max[axis]) / 2 + STRAY_FRAME))
    frameInSlice({ min, max })
  }
  renderStrayParts()
  if (points.length < all.length) notify('Selected the ' + counts.format(points.length) + ' points of ' + name + ' in view; '
    + counts.format(all.length - points.length) + ' more are hidden, outside the height slice or outside the area.')
}

/**
 * T takes the fix the checks suggest, a step at a time, so a flagged instance is fixed with a key
 * or two and Space: a stem check's Split at the stems or Merge into; otherwise it selects the crown
 * piece, the points with no instance, or the next stray part (with 50 points or more), and the
 * next T moves the selection to the instance named for it: the crown check's, the instance in
 * focus for points with no instance, or the instance the selection touches most. It leaves the
 * guesses to you: a top that may belong to either of two trees, or a selection that touches its
 * first instance with few of its points.
 */
type Suggestion = { run: () => void; button?: HTMLButtonElement } | { reason: string }

/** Where T moves a selection that a check's Select made, for as long as the selection stays the same. */
let suggestedTarget: { revision: number; group: number } | undefined

/** The instance T moves the selection to, if any. */
function selectionTarget() {
  const edits = activeEdits
  const count = selectedCount()
  if (mode !== 'instances' || !edits || !count) return
  const named = suggestedTarget?.revision === viewport.selectionRevision ? suggestedTarget.group : undefined
  if (named !== undefined) return edits.instances.get(named)?.label === undefined ? undefined : named
  const first = touchSearch?.result?.touches[0]
  return first && first.touching >= count * WEAK_TOUCH ? first.group : undefined
}

function suggestion(): Suggestion | undefined {
  const edits = activeEdits
  if (mode !== 'instances' || !edits || opening) return
  if (treeSplit) return { reason: 'Enter applies the split, Esc cancels it.' }
  if (pending() || drafting() || moveSelection || brush.active) return
  const count = selectedCount()
  if (count) {
    const target = selectionTarget()
    if (target !== undefined) return { run: () => moveSelectionTo(target) }
    const touches = touchSearch?.result?.touches
    if (!touches) return { reason: 'Still finding the instances the selection touches.' }
    if (!touches.length) return { reason: 'The selection touches no other instance, so T suggests no move: it may be where it belongs.' }
    const first = edits.instances.get(touches[0].group)?.label
    return { reason: 'Only ' + counts.format(touches[0].touching) + ' of the ' + counts.format(count) + ' selected points touch instance '
      + first + ', so T leaves the move to you: look, then click where they belong.' }
  }
  const label = edits.instances.get(activeGroup)?.label
  if (!activeGroup || label === undefined) return { reason: 'T fixes the instance in focus: pick one first, or press Space to start the review.' }
  const checking = instanceStems?.found !== instanceStems?.key
  const stems = focusedStems()
  if (stems && checking) return { reason: 'The checks run again after the edit; T works once they are done.' }
  if (stems && stems.stems >= 2 && canSplitTrees()) return { run: () => fixStems(0), button: stemButton }
  if (stems && !stems.stems && !stems.grounded) {
    if (stems.below !== undefined && edits.instances.get(stems.below) && canMergeBelow()) return { run: () => fixStems(0), button: stemButton }
    const maybe = stems.maybe?.map(group => edits.instances.get(group)?.label)
    if (maybe?.length === 2) return { reason: 'This top may belong to instance ' + maybe[0] + ' or ' + maybe[1] + ': look at both, then click Merge into the right one.' }
  }
  const crown = focusedCrown()
  if (crown && !checking && canSelectCrown()) {
    return { run: selectCrown, button: crownButton }
  }
  if (!orphanRow.hidden && canSelectOrphans()) return { run: selectOrphans, button: selectOrphansButton }
  const stray = strayCache?.result
  if (stray && stray.points.length >= STRAY_MARKED && canSelectStrayParts()) {
    return { run: selectNextStrayPart, button: stray.count >= 2 ? nextStrayPartButton : selectStrayPartsButton }
  }
  return { reason: 'Nothing to fix is suggested for instance ' + label
    + (stray?.points.length ? ': its ' + counts.format(stray.points.length) + ' stray points are few, often its own' : '')
    + '. Space marks it reviewed.' }
}

function takeSuggestion() {
  const next = suggestion()
  if (!next) return
  if ('reason' in next) return notify(next.reason)
  next.run()
}

/** Shows T on the Neighbours button that T would press. */
function renderSuggestionKey() {
  for (const button of [stemButton, crownButton, selectOrphansButton, nextStrayPartButton, selectStrayPartsButton]) {
    button.querySelector('.suggest-key')?.remove()
  }
  const next = suggestion()
  const button = next && 'run' in next ? next.button : undefined
  if (!button || button.hidden || button.disabled) return
  const hint = document.createElement('kbd')
  hint.className = 'suggest-key'
  hint.textContent = 'T'
  hint.setAttribute('aria-hidden', 'true')
  button.append(hint)
}

function canSelectOrphans() {
  return !!orphanCache?.result?.points.length && !opening && !pending() && !drafting() && !brush.active
    && !moveSelection && !extending && !cutting
}

/**
 * Points with no instance whose class is one of the instances' own classes (orphans.ts),
 * connected to the focused instance: a stem section the model left unassigned looks like
 * ground in Instances mode, so the row names it. Searched for the focused instance, and
 * again when any labels change, since a class edit can make orphans too.
 */
function renderOrphans() {
  const edits = activeEdits
  const group = activeGroup
  const positions = viewport.positions
  const classes = pair
  if (mode !== 'instances' || opening || !group || !edits || !positions || !classes
    || edits.instances.get(group)?.label === undefined) {
    orphanCache?.controller.abort()
    orphanCache = undefined
    orphanRow.hidden = true
    return
  }
  const key = group + ':' + editRevision + ':' + activeField + ':' + classes.id
  if (orphanCache?.key !== key) {
    orphanCache?.controller.abort()
    const cache: OrphanSearch = { key, group, controller: new AbortController() }
    orphanCache = cache
    const { signal } = cache.controller
    const unassigned = unassignedGroups(edits)
    void findOrphans(positions, edits.groups, group, unassigned, classes.groups, instanceClassFlags(edits, classes.groups, unassigned), signal).then(result => {
      if (signal.aborted) return
      cache.result = result
      // The focus shows them, so they can be seen and selected.
      if (result.points.length && instanceFocus() && focusTarget === group) updateVisibility()
      else renderOrphans()
    }).catch(error => {
      if (!signal.aborted) report(error)
    })
  }
  const result = orphanCache.result
  const count = result?.points.length ?? 0
  orphanRow.hidden = !count
  selectOrphansButton.disabled = !canSelectOrphans()
  if (!result || !count) return
  const inView = orphansInView().length
  const names = joinNames(result.classes.map(pairClassName))
  orphanCount.textContent = 'No instance: ' + counts.format(count) + (count === 1 ? ' point' : ' points') + ' of ' + names
    + (inView < count ? ' · ' + counts.format(inView) + ' in view' : '')
  orphanRow.title = 'Points of ' + names + ' that belong to no instance touch this one (' + ORPHAN_GAP
    + ' m cubes). Most of these classes\' points belong to an instance, so these likely belong to this one.'
}

/** The classes of instance points in the paired class field (orphans.ts), counted once per labels. */
function instanceClassFlags(edits: InstanceEdits, classGroups: Uint32Array, unassigned: Uint8Array) {
  const key = editRevision + ':' + activeField + ':' + pair?.id
  if (instanceClassCache?.key !== key) instanceClassCache = { key, flags: instanceClasses(classGroups, edits.groups, unassigned) }
  return instanceClassCache.flags
}

/**
 * The points with no instance next to every instance, once the search for the current labels
 * is done, as the review list marks them. Starts a moment after the labels last changed.
 */
function updateInstanceOrphans() {
  const edits = activeEdits
  const positions = viewport.positions
  const classes = pair
  if (mode !== 'instances' || !edits || !positions || activeField === undefined || !cloud || !classes) return
  const field = cloud.id + ':' + activeField + ':' + classes.id
  const key = field + ':' + editRevision
  if (instanceOrphans?.key === key) return instanceOrphans.result
  const previous = instanceOrphans
  previous?.controller.abort()
  window.clearTimeout(previous?.timer)
  const controller = new AbortController()
  const timer = window.setTimeout(() => {
    const unassigned = unassignedGroups(edits)
    const flags = instanceClassFlags(edits, classes.groups, unassigned)
    const orphan = new Uint8Array(edits.groups.length)
    for (let point = 0; point < orphan.length; point++) {
      if (flags[classes.groups[point]] && (unassigned[edits.groups[point]] ?? 1)) orphan[point] = 1
    }
    void findOrphansPerInstance(positions, edits.groups, orphan, unassigned, controller.signal).then(result => {
      if (controller.signal.aborted || instanceOrphans?.controller !== controller) return
      instanceOrphans.result = new Map(result.map(entry => [entry.group, entry]))
      renderReview()
    }).catch(error => {
      if (!controller.signal.aborted) report(error)
    })
  }, 800)
  // Until the new search is done, the last result stays, so the markers don't flicker after each edit.
  instanceOrphans = { field, key, controller, timer, result: previous?.field === field ? previous.result : undefined }
  return instanceOrphans.result
}

/**
 * The instances with no stem near the ground, or two and more (stems.ts), once the search for
 * the current labels is done. It runs over the whole plot a moment after the labels last
 * changed, for the review list and for the instance in focus.
 */
function updateInstanceStems() {
  const edits = activeEdits
  const positions = viewport.positions
  if (mode !== 'instances' || !edits || !positions || activeField === undefined || !cloud) return
  const plot = cloud.id
  const field = plot + ':' + activeField
  const key = field + ':' + editRevision
  if (instanceStems?.key === key) return instanceStems.result
  const previous = instanceStems
  previous?.controller.abort()
  window.clearTimeout(previous?.timer)
  const controller = new AbortController()
  const timer = window.setTimeout(() => {
    const heights = groundHeights?.positions === positions ? groundHeights.heights : undefined
    void findStems(positions, heights, edits.groups, unassignedGroups(edits), controller.signal).then(result => {
      if (viewport.positions === positions && groundHeights?.positions !== positions) groundHeights = { positions, heights: result.heights }
      if (controller.signal.aborted || instanceStems?.controller !== controller) return
      instanceStems.result = new Map(result.stems.map(entry => [entry.group, entry]))
      instanceStems.crowns = new Map(result.crowns.map(entry => [entry.group, entry]))
      instanceStems.found = key
      if (activeEdits === edits) separateColors(edits, result.touching)
      renderReview()
      renderStemCheck()
      renderCrownCheck()
    }).catch(error => {
      if (!controller.signal.aborted) report(error)
    })
  }, 800)
  // Until the new search is done, the last result stays, so the markers don't flicker after each edit.
  const same = previous?.field === field
  instanceStems = { field, key, controller, timer, result: same ? previous.result : undefined, crowns: same ? previous.crowns : undefined }
  return instanceStems.result
}

/**
 * While the stem and crown checks run again after an edit, their rows in Neighbours still show
 * what they found before it: they say so, and their buttons wait, as the edit may have fixed it.
 */
function markChecking(row: HTMLElement, text: HTMLElement, buttons: readonly HTMLButtonElement[]) {
  const checking = !row.hidden && instanceStems?.found !== instanceStems?.key
  row.dataset.checking = String(checking)
  if (!checking) return
  text.textContent += ' · checking again after the edit…'
  for (const button of buttons) button.disabled = true
}

/**
 * Gives a new color to each instance that looks like an instance it touches (colors.ts), so the
 * border between them shows: most instances keep the color of their label, and those that change
 * keep the new one while the plot is open.
 */
function separateColors(edits: InstanceEdits, touching: Uint32Array) {
  const colors = new Map<number, readonly number[]>()
  for (const [group, instance] of edits.instances) if (instance.color) colors.set(group, instance.color)
  const changed = distinctColors(colors, touching)
  if (!changed.size) return
  for (const [group, color] of changed) edits.instances.get(group)!.color = color
  refreshLabelColors()
  // The swatches in Neighbours and in the selection's make-up show the new colors too.
  makeupCache = undefined
  renderNeighbours()
  renderUi()
}

/** The instances with a crown piece in another tree's space (crowns.ts), from the same search as the stems. */
function updateInstanceCrowns() {
  updateInstanceStems()
  return instanceStems?.crowns
}

/**
 * The crown piece of a group, unless most of its points have left the group since the search,
 * so the marks go as soon as the piece is moved rather than when the next search ends.
 */
function crownOf(crowns: Map<number, GroupCrown> | undefined, group: number) {
  const found = crowns?.get(group)
  const groups = activeEdits?.groups
  if (!found || !groups) return
  let left = 0
  for (const point of found.points) if (groups[point] === group) left++
  return left * 2 > found.points.length ? found : undefined
}

/** The crown piece of the instance in focus in another tree's space, if any. */
function focusedCrown() {
  const edits = activeEdits
  const group = activeGroup
  if (mode !== 'instances' || opening || !edits || !group || edits.instances.get(group)?.label === undefined) return
  return crownOf(updateInstanceCrowns(), group)
}

/** The points of the crown piece still in the instance in focus that can be selected now. */
function crownPointsInView(found: GroupCrown) {
  const groups = activeEdits?.groups
  if (!groups) return new Uint32Array(0)
  return Uint32Array.from(found.points.filter(point => groups[point] === found.group && viewport.canSelect(point)))
}

function canSelectCrown() {
  return !!focusedCrown() && !pending() && !drafting() && !brush.active && !moveSelection && !extending && !cutting && !treeSplit
}

/**
 * Neighbours names the instance in whose space a piece of the focused instance's crown stands,
 * and offers to select that piece: the check finds most of it but not all, and at times a
 * branch of the instance's own, so the row asks to look before moving it.
 */
function renderCrownCheck() {
  renderCrownRow()
  markChecking(crownRow, crownText, [crownButton])
}

function renderCrownRow() {
  const found = focusedCrown()
  const edits = activeEdits
  const to = found && edits?.instances.get(found.to)?.label
  crownRow.hidden = !found || to === undefined
  if (!found || to === undefined) return
  crownText.textContent = counts.format(found.points.length) + ' crown points stand nearer the stem of instance ' + to
    + ': they may belong to it'
  crownRow.title = 'A piece of the crown, ' + counts.format(found.cubes) + ' cubes of ' + CROWN_CUBE + ' m, lies nearer instance '
    + to + '\'s stem than its own, for trees of their heights. Select it, check it, then Move to… (M) ' + to + '.'
  crownButton.disabled = !canSelectCrown()
}

function selectCrown() {
  const found = focusedCrown()
  const edits = activeEdits
  const to = found && edits?.instances.get(found.to)?.label
  const label = edits?.instances.get(activeGroup)?.label
  if (!found || !edits || to === undefined || label === undefined || !canSelectCrown()) return
  pickRequest++
  segmenter?.finish()
  const previous = selectionNow()
  const left = found.points.filter(point => edits.groups[point] === found.group).length
  if (!left) {
    notify('These crown points no longer belong to instance ' + label + '.')
    return
  }
  const shown = showPair(found.group, found.to, found.stem, found.toStem, previous)
  const points = crownPointsInView(found)
  const hidden = left - points.length
  if (!points.length) {
    notify('None of the ' + counts.format(left) + ' crown points is in view: they are hidden, outside the height slice or outside the area.')
    return
  }
  const draft: StepDraft = {
    kind: 'other', reason: 'crown points of instance ' + label + ' nearer the stem of instance ' + to,
    mode: 'replace', start: Date.now(),
  }
  showLassoCount(viewport.setSelection(points))
  recordSelection(previous, 'Selected crown points', draft)
  suggestedTarget = { revision: viewport.selectionRevision, group: found.to }
  notify('Selected ' + counts.format(points.length) + ' crown points'
    + (hidden ? ' in view; ' + counts.format(hidden) + ' more are hidden, outside the height slice or outside the area' : '')
    + '. Check them, then press T or Move to… (M) instance ' + to + '.'
    + (shown ? ' Instances ' + label + ' and ' + to + ' are shown alone, side by side; A shows the whole plot.' : ''))
}

/**
 * Shows two instances alone, side by side, to check what goes from one to the other: an area of
 * their points (A shows the whole plot again, Ctrl+Z too) and the camera looking across the line
 * between their stems, so neither stands behind the other. Whether the area changed.
 */
function showPair(group: number, other: number, stem: readonly number[], otherStem: readonly number[], selection: Uint32Array) {
  const edits = activeEdits
  if (!edits || !cloud) return false
  let count = 0
  for (const value of edits.groups) if (value === group || value === other) count++
  const points = new Uint32Array(count)
  count = 0
  for (let point = 0; point < edits.groups.length; point++) {
    if (edits.groups[point] === group || edits.groups[point] === other) points[count++] = point
  }
  const label = edits.instances.get(group)?.label, otherLabel = edits.instances.get(other)?.label
  const changed = !scope || !sameSelection(points, scope.points)
  if (changed) {
    changeArea(points, 'Isolated instances ' + label + ' and ' + otherLabel + ' · ' + counts.format(points.length) + ' points',
      selection, selection, false)
  }
  // Both must show: Neighbours focus hides the other instance when it doesn't touch this one,
  // and inside their area the two are all there is anyway.
  if (instanceFocus()) setFocus(neighbourhoodOf(group)?.shown?.[other] === 1 ? 'neighbours' : 'normal', group)
  if (!instanceBoxes) computeInstanceBoxes()
  const a = boxOf(instanceBoxes!, group), b = boxOf(instanceBoxes!, other)
  if (a && b) {
    viewport.frameAcross(a.min.map((value, axis) => Math.min(value, b.min[axis])), a.max.map((value, axis) => Math.max(value, b.max[axis])), stem, otherStem)
  }
  return changed
}

/** The stem check of the instance in focus, when its stems look wrong. */
function focusedStems() {
  const edits = activeEdits
  const group = activeGroup
  if (mode !== 'instances' || opening || !edits || !group || edits.instances.get(group)?.label === undefined) return
  return updateInstanceStems()?.get(group)
}

function canMergeBelow() {
  return mode === 'instances' && !!activeEdits && !!activeGroup && !opening && !pending() && !brush.active && !treeSplit
    && !moveSelection && !drafting()
}

/**
 * Neighbours names an instance with two stems near the ground, and offers Split into trees with
 * a seed on each; or one with no stem, and the instance whose stem stands below it, to merge into.
 */
function renderStemCheck() {
  renderStemRow()
  markChecking(stemRow, stemText, [stemButton, stemOtherButton])
}

function renderStemRow() {
  const found = focusedStems()
  const edits = activeEdits
  stemRow.hidden = !found
  stemOtherButton.hidden = true
  if (!found || !edits) return
  if (found.stems >= 2) {
    stemText.textContent = found.stems + ' stems near the ground: this may be ' + found.stems + ' trees'
    stemRow.title = 'Columns of points rise from 0.5 to 3 m above the ground in ' + found.stems + ' places apart. '
      + 'Split at the stems starts Split into trees with a seed on each.'
    stemButton.textContent = 'Split at the stems…'
    stemButton.hidden = false
    stemButton.disabled = !canSplitTrees()
    return
  }
  const below = found.below === undefined ? undefined : edits.instances.get(found.below)?.label
  const maybe = (found.maybe ?? []).map(group => edits.instances.get(group)?.label)
  stemRow.title = 'No column of points rises from 0.5 to 3 m above the ground: this may be the top of a tree whose stem '
    + 'belongs to another instance, or a tree whose stem has no instance.'
  if (found.grounded) {
    stemText.textContent = 'No stem near the ground, though its points reach down to it: a section of its stem may be in another instance or in none'
    stemRow.title = 'No column of points rises from 0.5 to 3 m above the ground, but the instance reaches the ground, so it is '
      + 'not the top of another tree. Look for its stem section among the neighbours or the points with no instance.'
    stemButton.hidden = true
  } else if (below !== undefined) {
    stemText.textContent = 'No stem near the ground; below it stands the stem of instance ' + below
    stemButton.textContent = 'Merge into ' + below
    stemButton.title = mergeTitle(below)
    stemButton.hidden = false
    stemButton.disabled = !canMergeBelow()
  } else if (maybe.length === 2 && maybe.every(label => label !== undefined)) {
    // The nearest stem and the instance it touches most differ; the nearest stem is right more often.
    stemText.textContent = 'No stem near the ground; this may be the top of instance ' + maybe[0] + ' (nearest stem) or '
      + maybe[1] + ' (touches it most)'
    stemRow.title += ' The stem nearest its middle and the instance touching its lowest points differ: look at both before you merge.'
    for (const [button, label] of [[stemButton, maybe[0]], [stemOtherButton, maybe[1]]] as const) {
      button.textContent = 'Merge into ' + label
      button.title = mergeTitle(label!)
      button.hidden = false
      button.disabled = !canMergeBelow()
    }
  } else {
    stemText.textContent = 'No stem near the ground' + (found.below !== undefined ? '; the stem below has no instance' : '')
    stemButton.hidden = true
  }
}

function mergeTitle(label: string) {
  return 'Move all points of this instance to instance ' + label + ', if this is the top of that tree (Undo takes it back)'
}

/**
 * The buttons of the stem check: Split into trees seeded on the stems, or the merge into the
 * instance below (`choice` picks one of the two it may be the top of).
 */
function fixStems(choice: 0 | 1) {
  const found = focusedStems()
  if (!found) return
  if (found.stems >= 2) {
    // The instance alone, from the side where its two stems stand apart.
    if (focusMode !== 'isolated') setFocus('isolated', activeGroup)
    startTreeSplit(found.points)
    lookAcrossStems(activeGroup, found.points)
    return
  }
  const target = found.below ?? found.maybe?.[choice]
  if (target === undefined || !activeEdits?.instances.get(target) || !canMergeBelow()) return
  startMerge()
  if (!moveSelection) return
  finishMove(target)
  // The tree it went into may stand mostly out of view, below the top that was in focus.
  if (activeGroup === target) frameInstance(target)
}

/** Frames an instance looking across the line between the two stem points furthest apart. */
function lookAcrossStems(group: number, stems: readonly number[]) {
  const xyz = viewport.positions
  if (!xyz || stems.length < 2) return
  if (!instanceBoxes) computeInstanceBoxes()
  const box = boxOf(instanceBoxes!, group)
  if (!box) return
  let pair = [stems[0], stems[1]]
  let furthest = -1
  for (const a of stems) for (const b of stems) {
    const distance = Math.hypot(xyz[a * 3] - xyz[b * 3], xyz[a * 3 + 1] - xyz[b * 3 + 1])
    if (distance > furthest) [furthest, pair] = [distance, [a, b]]
  }
  viewport.frameAcross(box.min, box.max, [xyz[pair[0] * 3], xyz[pair[0] * 3 + 1]], [xyz[pair[1] * 3], xyz[pair[1] * 3 + 1]])
}

/** Flags per group of the edited field: 1 for the groups that hold no instance. */
function unassignedGroups(edits: InstanceEdits) {
  let highest = 0
  for (const group of edits.instances.keys()) highest = Math.max(highest, group)
  const flags = new Uint8Array(highest + 1).fill(1)
  for (const [group, entry] of edits.instances) if (entry.label !== undefined) flags[group] = 0
  return flags
}

/** The name of a class of the paired class field, by its group. */
function pairClassName(group: number) {
  const field = pair && cloud?.fields.find(entry => entry.id === pair!.id)
  const label = pair?.labels.find(entry => entry.group === group)?.label
  if (!field || !pair || label === undefined) return 'no class'
  return resolveClasses(field.name, pair.labels.map(({ label, color }) => ({ label, color })), classLists.get(field.name), cloud?.classNames[field.name])
    .find(entry => entry.value === label)?.name ?? 'class ' + label
}

/** "a", "a and b", "a, b and c". */
function joinNames(names: string[]) {
  return names.length < 2 ? names.join('') : names.slice(0, -1).join(', ') + ' and ' + names[names.length - 1]
}

/** The orphan points of the focused instance that can be selected now. */
function orphansInView() {
  const cache = orphanCache
  if (!cache?.result) return new Uint32Array(0)
  const revision = viewport.selectabilityRevision
  if (cache.inView?.revision !== revision) {
    cache.inView = { revision, points: cache.result.points.filter(point => viewport.canSelect(point)) }
  }
  return cache.inView.points
}

function selectOrphans() {
  const result = orphanCache?.result
  const label = activeEdits?.instances.get(activeGroup)?.label
  if (!result || label === undefined || !canSelectOrphans()) return
  pickRequest++
  segmenter?.finish()
  const previous = selectionNow()
  const points = orphansInView()
  const hidden = result.points.length - points.length
  if (!points.length) {
    notify('None of the ' + counts.format(result.points.length) + ' points with no instance is in view: they are hidden, '
      + 'outside the height slice or outside the area.')
    return
  }
  const draft: StepDraft = {
    kind: 'other', reason: 'points with no instance touching instance ' + label + ' (' + ORPHAN_GAP + ' m gap)',
    mode: 'replace', start: Date.now(),
  }
  showLassoCount(viewport.setSelection(points))
  recordSelection(previous, 'Selected points with no instance', draft)
  suggestedTarget = { revision: viewport.selectionRevision, group: activeGroup }
  notify('Selected ' + counts.format(points.length) + ' points with no instance'
    + (hidden ? ' in view; ' + counts.format(hidden) + ' more are hidden, outside the height slice or outside the area' : '')
    + '. T moves them to instance ' + label + ', and Move to… (M) offers it first.')
}

/** Moves the selected points to an instance, as with Move to… and a click on it. */
function moveSelectionTo(group: number, quick = false) {
  const edits = activeEdits
  const field = activeField
  if (!edits || field === undefined || mode !== 'instances' || opening || pending() || !selectedCount()) return
  const selection = selectionNow()
  const edit = new Edit()
  const changed = edit.assign(field, edits, selection, group)
  if (!changed) {
    notify('These points already belong to instance ' + edits.instances.get(group)!.label + '.')
    return
  }
  recordEdit(edit, selection, counts.format(changed) + ' points → ' + groupName(edits, group), 'move', quick)
}

/** I, in Instances mode: the selected instance with its neighbours, then alone, then everything. */
function cycleFocus() {
  if (!activeEdits || opening || !cloud) return
  if (mode !== 'instances') {
    notify('Focus works on instances. To keep only a region, lasso it and press Shift+H.')
    return
  }
  const target = focusMode === 'normal' ? activeGroup : focusTarget
  if (!target) {
    notify('Click an instance first.')
    return
  }
  if (!instanceBoxes) computeInstanceBoxes()
  setFocus(nextFocusMode(focusMode), target)
}

/** F: frames the selection, else the instance in focus or the selected class or instance. */
function frameView() {
  tutorial.event('framed')
  const box = viewport.selectionBox() ?? scopeBox()
  if (box) return frameInSlice(box)
  const focused = focusTarget && instanceBoxes ? boxOf(instanceBoxes, focusTarget) : undefined
  if (focused) return frameInSlice(focused)
  if (activeGroup) return frameInstance(activeGroup)
  viewport.reset()
}

/** Frames an instance, or with a height slice, the part of it the slice shows. */
function frameInstance(group: number) {
  if (!heightSlice) return viewport.focusTree(group)
  if (!instanceBoxes) computeInstanceBoxes()
  const box = instanceBoxes && boxOf(instanceBoxes, group)
  if (box) frameInSlice(box)
  else viewport.focusTree(group)
}

/** Frames a box, cut to the height slice if one is set, so F shows what the slice shows. */
function frameInSlice(box: { min: readonly number[]; max: readonly number[] }) {
  const range = sliceRange()
  const limits = heightSlice && range && sliceLimits(heightSlice, range)
  if (!limits) return viewport.frameBox(box.min, box.max)
  const [min, max] = heightBase === 'ground' ? groundSliceSpan(box, limits) : [Math.max(box.min[2], limits.min), Math.min(box.max[2], limits.max)]
  if (min > max) return viewport.frameBox(box.min, box.max)
  viewport.frameBox([box.min[0], box.min[1], min], [box.max[0], box.max[1], max])
}

/** The lowest and highest z of the points in a box that a slice measured from the ground keeps. */
function groundSliceSpan(box: { min: readonly number[]; max: readonly number[] }, limits: { min: number; max: number }) {
  const xyz = viewport.positions
  const heights = groundSlice?.heights
  let min = Infinity
  let max = -Infinity
  if (!xyz || !heights) return [min, max]
  for (let point = 0; point < heights.length; point++) {
    const height = heights[point]
    if (height < limits.min || height > limits.max) continue
    const x = xyz[point * 3], y = xyz[point * 3 + 1], z = xyz[point * 3 + 2]
    if (x < box.min[0] || x > box.max[0] || y < box.min[1] || y > box.max[1] || z < box.min[2] || z > box.max[2]) continue
    if (z < min) min = z
    if (z > max) max = z
  }
  return [min, max]
}

/** The box around the scope, if part of the cloud is isolated. */
function scopeBox() {
  const xyz = viewport.positions
  if (!scope || !xyz || !scope.points.length) return
  const min = [Infinity, Infinity, Infinity]
  const max = [-Infinity, -Infinity, -Infinity]
  for (const point of scope.points) {
    for (let axis = 0; axis < 3; axis++) {
      const value = xyz[point * 3 + axis]
      if (value < min[axis]) min[axis] = value
      if (value > max[axis]) max[axis] = value
    }
  }
  return { min, max }
}

/** Handles the eye and Only buttons of a class row. Ctrl+click on an eye works like Only. */
function classVisibilityClick(event: MouseEvent) {
  const target = event.target as HTMLElement
  const eye = target.closest<HTMLButtonElement>('button[data-eye]')
  if (eye) toggleClass(eye.dataset.eye!, event.ctrlKey || event.metaKey)
  const only = target.closest<HTMLButtonElement>('button[data-only]')
  if (only) toggleClass(only.dataset.only!, true)
  return !!(eye || only)
}

/** Shows or hides every class of the class field. */
function setAllClasses(show: boolean) {
  const hidden = hiddenSet()
  const classes = classSource()
  if (!hidden || !classes) return
  hidden.clear()
  if (!show) for (const entry of classes.labels) hidden.add(entry.label)
  if (mode === 'semantic' && activeEdits) renderClasses(activeEdits)
  renderClassToggles()
  updateVisibility()
}

/** Hides or shows a class. With `only`, shows only this class, or everything again. */
function toggleClass(label: string, only: boolean) {
  const hidden = hiddenSet()
  const classes = classSource()
  if (!hidden || !classes) return
  if (only) {
    const others = classes.labels.filter(entry => entry.label !== label)
    const alone = !hidden.has(label) && others.every(entry => hidden.has(entry.label))
    hidden.clear()
    if (!alone) for (const entry of others) hidden.add(entry.label)
  } else if (hidden.has(label)) {
    hidden.delete(label)
  } else {
    hidden.add(label)
  }
  if (mode === 'semantic' && activeEdits) renderClasses(activeEdits)
  renderClassToggles()
  updateVisibility()
}

/** Text that ends in "…" when the row is too narrow. */
function ellipsis(text: string) {
  const span = document.createElement('span')
  span.className = 'ellipsis'
  span.textContent = text
  span.title = text
  return span
}

/** A button that shows only this class. It appears when the row is hovered or focused. */
function onlyButton(label: string, name: string) {
  const only = document.createElement('button')
  only.type = 'button'
  only.className = 'only'
  only.dataset.only = label
  only.textContent = 'Only'
  only.setAttribute('aria-label', 'Show only ' + name)
  only.title = 'Show only this class. Click again to show all.'
  return only
}

function eyeButton(label: string, name: string, hidden: boolean) {
  const eye = document.createElement('button')
  eye.type = 'button'
  eye.className = 'eye'
  eye.dataset.eye = label
  eye.setAttribute('aria-pressed', String(hidden))
  eye.setAttribute('aria-label', (hidden ? 'Show ' : 'Hide ') + name)
  eye.title = (hidden ? 'Show' : 'Hide') + ' this class'

  eye.innerHTML = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M1.5 8S4 3.5 8 3.5 14.5 8 14.5 8 12 12.5 8 12.5 1.5 8 1.5 8z"/><circle cx="8" cy="8" r="2"/>'
    + (hidden ? '<path d="M2.5 13.5 13.5 2.5"/>' : '') + '</svg>'
  return eye
}

/** In Instances mode, the classes of the paired class field with show/hide toggles. */
function renderClassToggles() {
  const section = element('visible-classes')
  const field = mode === 'instances' && pair ? cloud?.fields.find(entry => entry.id === pair!.id) : undefined
  section.hidden = !field
  if (!field || !pair) return
  const hidden = hiddenSet()
  const classes = resolveClasses(field.name, pair.labels.map(({ label, color }) => ({ label, color })), classLists.get(field.name), cloud?.classNames[field.name])
    .filter(entry => entry.present)
  element('visible-classes-field').textContent = field.name
  classToggles.replaceChildren(...classes.map(entry => {
    const item = document.createElement('li')
    const name = document.createElement('span')
    const swatch = document.createElement('span')
    swatch.className = 'class-swatch'
    swatch.style.backgroundColor = hexColor(entry.color)
    name.className = 'class-name'
    name.append(swatch, ellipsis(entry.name))
    const isHidden = !!hidden?.has(entry.value)
    if (isHidden) item.dataset.hidden = 'true'
    item.className = 'class-row'
    item.append(eyeButton(entry.value, entry.name, isHidden), name, onlyButton(entry.value, entry.name))
    return item
  }))
}

function activeFieldInfo() {
  return cloud?.fields.find(field => field.id === activeField)
}

function className(label: string) {
  return activeClasses.get(label)?.name ?? 'Class ' + label
}

function groupName(edits: InstanceEdits, group: number) {
  const label = edits.instances.get(group)?.label ?? ''
  return mode === 'semantic' ? className(label) : 'instance ' + label
}

function groupCount(edits: InstanceEdits, group: number) {
  return reviewRows.find(row => row.group === group)?.pointCount ?? edits.count(group)
}

function resolveActiveClasses() {
  const field = activeFieldInfo()
  activeClasses = new Map(field ? resolveClasses(
    field.name, classCatalog.map(({ label, color }) => ({ label, color })), classLists.get(field.name), cloud?.classNames[field.name],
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
    button.setAttribute('aria-current', String(group === activeGroup))
    if (entry?.key) button.setAttribute('aria-keyshortcuts', entry.key)
    button.title = 'Value ' + label + '. With a selection, assigns this class; otherwise shows it.'
    swatch.className = 'class-swatch'
    swatch.style.backgroundColor = hexColor(entry?.color ?? GREY)
    swatch.setAttribute('aria-hidden', 'true')
    text.className = 'class-name'
    text.append(swatch, ellipsis(className(label)))
    detail.className = 'muted class-detail'
    detail.append(counts.format(totals[group]))
    if (entry?.key) {
      const key = document.createElement('kbd')
      key.textContent = entry.key
      key.setAttribute('aria-hidden', 'true')
      detail.append(key)
    }
    button.append(text, detail)
    const isHidden = !!hiddenSet()?.has(label)
    if (isHidden) item.dataset.hidden = 'true'
    item.className = 'class-row'
    button.classList.add('row-main')
    item.append(eyeButton(label, className(label), isHidden), button, onlyButton(label, className(label)))
    items.append(item)
  }
  classList.replaceChildren(items)
}

/** Assigns the class to the lassoed points, or selects the class in the view without a lasso. */
function chooseClass(group: number, quick = false) {
  if (!activeEdits || opening || brush.active || !classCatalog.some(entry => entry.group === group)) return
  if (selectedCount() > 0) assignClass(group, quick)
  else {
    showInstance(activeEdits, group)
    explainAssigning(group)
  }
}

/**
 * Newcomers expect a class key to give the class they clicked in the view a new class, but
 * without a selection the key only shows its class. The first few times, this says so.
 */
function explainAssigning(group: number) {
  const label = activeEdits?.instances.get(group)?.label
  if (label === undefined || assignHints() >= 3) return
  storeAssignHints(assignHints() + 1)
  toasts.show('Nothing is selected, so this only shows ' + className(label) + '. To give points this class, select them first '
    + 'with the Lasso (X), Brush (B) or Wand (W), then press its key.', { kind: 'assign-hint', duration: 9000 })
}

function assignHints() {
  try {
    return Number(localStorage.getItem(ASSIGN_HINTS)) || 0
  } catch {
    return 3
  }
}

function storeAssignHints(count: number) {
  try {
    localStorage.setItem(ASSIGN_HINTS, String(count))
  } catch {
    // Without storage the hint shows again in the next session, which is harmless.
  }
}

/** How long the pointer rests on a point before its class or instance shows next to it, in ms. */
const HOVER_DELAY = 350
let hoverTimer: number | undefined
let hoverRequest = 0

/** Not while brushing, segmenting or drawing a polygon, where the label would be in the way. */
const hoverAllowed = () => !!cloud && !opening && !brushTool() && !segmentTool() && !drafting()

/** Hides the label under the pointer, and waits for the pointer to rest on the view again. */
function hoverMoved(event: PointerEvent) {
  hideHover()
  if (event.buttons || event.pointerType === 'touch' || !(event.target instanceof HTMLCanvasElement) || !hoverAllowed()) return
  const { clientX: x, clientY: y } = event
  hoverTimer = window.setTimeout(() => void showHover(x, y), HOVER_DELAY)
}

function hideHover() {
  window.clearTimeout(hoverTimer)
  hoverTimer = undefined
  hoverRequest++
  hoverLabel.hidden = true
}

/** Names the class (Semantic mode) or instance of the point under the resting pointer. */
async function showHover(x: number, y: number) {
  const edits = activeEdits
  const request = ++hoverRequest
  if (!edits || !hoverAllowed()) return
  // While a move waits for its destination, name the instance a click there would take.
  const moving = !!moveSelection
  const point = moving
    ? await viewport.pickNear(x, y, CLICK_RADIUS, candidate => edits.groups[candidate] !== 0)
    : await viewport.pickNear(x, y, 6)
  if (request !== hoverRequest || point === undefined || edits !== activeEdits || moving !== !!moveSelection) return
  const group = edits.groups[point]
  const label = edits.instances.get(group)?.label
  const entry = label === undefined || mode !== 'semantic' ? undefined : activeClasses.get(label)
  const text = !group || label === undefined ? (mode === 'semantic' ? 'No class' : 'No instance')
    : mode === 'semantic' ? entry?.name ?? 'Class ' + label : 'Instance ' + label
  const color = (group ? (mode === 'semantic' ? entry?.color : edits.instances.get(group)?.color) : undefined) ?? GREY
  const swatch = document.createElement('span')
  swatch.className = 'class-swatch'
  swatch.style.backgroundColor = hexColor(color as [number, number, number])
  hoverLabel.replaceChildren(...(moving && group ? ['→ '] : []), swatch, text)
  if (entry?.key) {
    const key = document.createElement('kbd')
    key.textContent = entry.key
    hoverLabel.append(key)
  }
  hoverLabel.hidden = false
  // Below right of the pointer, or on its other side near the edges of the window.
  const left = x + 14 + hoverLabel.offsetWidth > innerWidth ? x - 10 - hoverLabel.offsetWidth : x + 14
  const top = y + 18 + hoverLabel.offsetHeight > innerHeight ? y - 10 - hoverLabel.offsetHeight : y + 18
  hoverLabel.style.left = left + 'px'
  hoverLabel.style.top = top + 'px'
}

/** Sends each group's color to the GPU: class colors in Semantic mode, label colors otherwise. */
function refreshLabelColors() {
  const edits = activeEdits
  if (!edits) return
  let highest = 0
  for (const group of edits.instances.keys()) highest = Math.max(highest, group)
  const table = new Uint8Array((highest + 1) * 4)
  for (let group = 0; group <= highest; group++) {
    const label = edits.instances.get(group)?.label
    const rgb = group === 0 || label === undefined ? GREY
      : (mode === 'semantic' ? activeClasses.get(label)?.color : edits.instances.get(group)?.color) ?? GREY
    table.set([rgb[0], rgb[1], rgb[2], 255], group * 4)
  }
  viewport.setLabelColors(table)
  viewport.showLabels(showsLabels())
}

/** True when the chosen coloring is the edited field's labels. */
function showsLabels() {
  if (!activeEdits) return false
  if (color.value === 'labels') return true
  return color.value === String(activeField) && scale.value === 'categories'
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
  refreshLabelColors()
  if (activeGroup) showInstance(activeEdits, activeGroup)
  renderUi()
  sessionChanged()
}

/** In Instances mode without an instance field, says what the mode needs instead of an empty review queue. */
function renderNoInstanceField() {
  const note = element('no-instance-field')
  const missing = !!cloud && !opening && mode === 'instances' && instanceField.value === ''
  note.hidden = !missing
  element('review-queue').hidden = missing
  if (!missing) return
  const candidates = fieldsFor('instances').filter(field => /inst|tree|obj|seg|cluster|label|pred/i.test(field.name))
  note.textContent = 'Instances mode edits a field that gives each point the ID of its object, such as instance_id or treeID. '
    + (candidates.length
      ? 'Choose it in the list at the top: this plot has ' + candidates.map(field => field.name).join(', ') + '.'
      : 'This plot seems to have none, so there is nothing to edit here; Semantic mode edits its classes.')
}

function reviewControls() {
  const busy = opening || pending() || !!moveSelection
  const index = reviewRows.findIndex(row => row.group === activeGroup)
  previousTreeButton.disabled = busy || !reviewProgress || index <= 0
  nextTreeButton.disabled = busy || !reviewProgress || index >= reviewRows.length - 1
  // Without a selected instance, Space starts with the next one to review.
  markReviewedButton.disabled = busy || !reviewProgress || (index < 0 && !nextToReview())
  protectReviewedButton.disabled = !canToggleProtectReviewed()
  protectReviewedButton.setAttribute('aria-pressed', String(display.get().protectReviewed))
}

function toggleStrayFirst() {
  display.set({ strayFirst: !display.get().strayFirst })
  renderReview()
}

function canToggleProtectReviewed() {
  return mode === 'instances' && !!reviewProgress && !opening && !pending() && !moveSelection && !drafting() && !brush?.active
}

function toggleProtectReviewed() {
  if (!canToggleProtectReviewed()) return
  display.set({ protectReviewed: !display.get().protectReviewed })
  syncReviewProtection()
  reviewControls()
  renderStrayParts()
  renderOrphans()
}

/** Maps reviewed labels in this field to a compact mask of the groups the viewer draws. */
function syncReviewProtection() {
  const reviewed = mode === 'instances' && display.get().protectReviewed ? reviewProgress?.reviewed : undefined
  let mask: Uint8Array | undefined
  if (reviewed?.size) {
    const groups = reviewRows.filter(row => row.group !== activeGroup && reviewed.has(row.label))
    if (groups.length) {
      mask = new Uint8Array(groups.reduce((last, row) => Math.max(last, row.group), 0) + 1)
      for (const { group } of groups) mask[group] = 1
    }
  }
  const count = viewport.setProtectedGroups(mask, reviewed ? activeGroup : 0)
  if (count !== selectedCount()) showLassoCount(count)
}

function resetReview() {
  reviewProgress = undefined
  reviewRows = []
  reviewList.replaceChildren()
  element('review-status').textContent = ''
  element('review-progress').hidden = true
  syncReviewProtection()
}

/**
 * Opens the review queue of the instance field. It shows the whole cloud and selects nothing:
 * Space, Skip, or a row in the list starts with an instance.
 */
function openReview(saved?: ReviewProgress) {
  const field = activeField
  const edits = activeEdits
  if (!cloud || field === undefined || !edits) return
  reviewProgress = saved ?? reviewByField.get(field) ?? { reviewed: new Set() }
  reviewByField.set(field, reviewProgress)
  updateReviewRows(edits)
  renderReview()
}

/** The instance review goes to next: where it stopped, else the first not reviewed yet. */
function nextToReview() {
  const progress = reviewProgress
  if (!progress) return
  const unfinished = (tree: ReviewTree) => !progress.reviewed.has(tree.label)
  return reviewRows.find(row => row.label === progress.current && unfinished(row)) ?? reviewRows.find(unfinished)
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
  syncReviewProtection()
  const progress = reviewProgress
  if (!progress) {
    renderUi()
    return
  }
  const focused = (document.activeElement as HTMLElement)?.closest<HTMLButtonElement>('button[data-group]')?.dataset.group
  const items = document.createDocumentFragment()
  let selected: HTMLButtonElement | undefined
  let reviewed = 0
  const parts = updateInstanceParts()
  const orphans = updateInstanceOrphans()
  const stems = updateInstanceStems()
  const crowns = updateInstanceCrowns()
  const strayFirst = display.get().strayFirst
  strayFirstButton.setAttribute('aria-pressed', String(strayFirst))
  // Sorted in place, so Space, Back and Skip follow the order shown.
  // Points that belong elsewhere, and points with no instance that likely belong here.
  const stray = (tree: ReviewTree) => {
    const count = parts?.get(tree.group)?.stray ?? 0
    const missing = orphans?.get(tree.group)?.points ?? 0
    // Two trees in one, or a top without its stem: the whole instance needs fixing.
    const whole = stems?.has(tree.group) ? tree.pointCount : 0
    const crown = crownOf(crowns, tree.group)?.points.length ?? 0
    return (count >= STRAY_SHOWN ? count : 0) + (missing >= STRAY_SHOWN ? missing : 0) + whole + crown
  }
  const order = strayFirst ? (a: ReviewTree, b: ReviewTree) => stray(b) - stray(a) || compareTreeIds(a, b) : compareTreeIds
  reviewRows.sort(order)
  if (reviewListHeld) {
    // The marks change a moment after each edit, and Stray first would move the rows under the
    // pointer, so a click would take another instance than it aimed at: while the pointer rests
    // on the list, rows keep their places (new ones go last), and the new order shows when it leaves.
    const shown = new Map<number, number>()
    reviewList.querySelectorAll<HTMLButtonElement>('button[data-group]').forEach((row, index) => shown.set(Number(row.dataset.group), index))
    const place = (tree: ReviewTree) => shown.get(tree.group) ?? Infinity
    reviewRows.sort((a, b) => place(a) - place(b) || order(a, b))
    reviewListStale = true
  }
  for (const tree of reviewRows) {
    const item = document.createElement('li')
    const button = document.createElement('button')
    const label = document.createElement('span')
    const detail = document.createElement('span')
    const done = progress.reviewed.has(tree.label)
    const found = parts?.get(tree.group)
    const split = found && found.stray >= STRAY_SHOWN ? found : undefined
    const loose = orphans?.get(tree.group)
    const missing = loose && loose.points >= STRAY_SHOWN ? loose : undefined
    const stemCheck = stems?.get(tree.group)
    const crown = crownOf(crowns, tree.group)
    const crownTo = crown && activeEdits?.instances.get(crown.to)?.label
    if (done) reviewed++
    button.type = 'button'
    button.dataset.group = String(tree.group)
    button.dataset.label = tree.label
    button.setAttribute('aria-current', String(tree.group === activeGroup))
    button.setAttribute('aria-label', 'Instance ' + tree.label + ', ' + counts.format(tree.pointCount) + ' points, '
      + (split ? counts.format(split.stray) + (split.stray === 1 ? ' stray point, ' : ' stray points, ') : '')
      + (missing ? counts.format(missing.points) + ' points with no instance next to it, ' : '')
      + (stemCheck ? (stemCheck.stems ? stemCheck.stems + ' stems near the ground, ' : 'no stem near the ground, ') : '')
      + (crownTo !== undefined ? 'part of the crown may belong to instance ' + crownTo + ', ' : '')
      + (done ? 'reviewed' : 'not reviewed'))
    if (tree.group === activeGroup) selected = button
    const name = document.createElement('span')
    name.className = 'review-name'
    name.textContent = (done ? '✓ ' : '') + 'Instance ' + tree.label
    label.append(name)
    detail.className = 'muted'
    detail.textContent = counts.format(tree.pointCount)
    if (split) {
      const marker = document.createElement('span')
      marker.className = 'review-parts'
      // A few lone points are common; a chunk of another tree is what needs fixing.
      if (split.stray < STRAY_MARKED) marker.dataset.minor = 'true'
      marker.textContent = counts.format(split.stray) + ' stray'
      marker.title = (split.parts - 1) + (split.parts === 2 ? ' stray part' : ' stray parts') + ', '
        + counts.format(split.stray) + (split.stray === 1 ? ' point' : ' points') + ' outside the largest connected part ('
        + STRAY_GAP + ' m cubes). ' + (split.stray < STRAY_MARKED
        ? 'Grey: fewer than ' + STRAY_MARKED + ' points, often a few lone points of the tree itself.'
        : 'Orange: ' + STRAY_MARKED + ' points or more, which may be a piece of another tree, or the tree\u2019s own stem below a gap.')
        + ' Select the instance, then Select stray parts or take the parts one at a time.'
      label.append(marker)
    }
    if (missing) {
      const marker = document.createElement('span')
      marker.className = 'review-parts'
      marker.dataset.kind = 'missing'
      if (missing.points < STRAY_MARKED) marker.dataset.minor = 'true'
      marker.textContent = '+' + counts.format(missing.points)
      marker.title = counts.format(missing.points) + (missing.points === 1 ? ' point' : ' points') + ' of stem, branches or another class of instance points have no instance and likely belong to this one: they continue it, or touch it most ('
        + (missing.parts === 1 ? '1 part' : missing.parts + ' parts') + ').' + (missing.points < STRAY_MARKED ? ' Grey: fewer than ' + STRAY_MARKED + ' points.' : '')
        + ' Select the instance, then Select under No instance in Neighbours.'
      label.append(marker)
    }
    if (stemCheck) {
      const marker = document.createElement('span')
      marker.className = 'review-parts'
      marker.dataset.kind = 'stems'
      marker.textContent = stemCheck.stems ? stemCheck.stems + ' stems' : 'no stem'
      marker.title = stemCheck.stems
        ? stemCheck.stems + ' stems near the ground (0.5 to 3 m): this may be ' + stemCheck.stems + ' trees. Select the instance, then Split at the stems in Neighbours.'
        : 'No stem near the ground (0.5 to 3 m): this may be the top of a tree whose stem is in another instance, or a tree whose stem has no instance. Select the instance to see what stands below.'
      label.append(marker)
    }
    if (crown && crownTo !== undefined) {
      const marker = document.createElement('span')
      marker.className = 'review-parts'
      marker.dataset.kind = 'crown'
      marker.textContent = 'part of ' + crownTo + '?'
      marker.title = counts.format(crown.points.length) + ' crown points stand nearer the stem of instance ' + crownTo
        + ' than their own: they may belong to it. Select the instance, then Select in Neighbours.'
      label.append(marker)
    }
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
  const total = reviewRows.length
  const current = reviewRows.find(row => row.group === activeGroup)
  element('review-status').textContent = counts.format(total - reviewed) + ' to go'
  element('review-current').textContent = current
    ? 'Instance ' + current.label + ' · ' + counts.format(current.pointCount) + ' points'
    : reviewed === total ? 'All instances reviewed ✓' : 'Press Space to start, or pick an instance from the list.'
  element('review-done-label').textContent = current ? 'Done → next' : 'Start'
  element('review-progress').hidden = false
  element('review-progress-text').textContent = counts.format(reviewed) + ' / ' + counts.format(total) + ' reviewed'
  element('review-progress-bar').style.width = (total ? reviewed / total * 100 : 0) + '%'
  renderUi()
}

/**
 * The parts of every instance that falls apart, once the search for the current labels is done.
 * Starts the search a moment after the labels last changed, so a run of edits searches once.
 */
function updateInstanceParts() {
  const edits = activeEdits
  const positions = viewport.positions
  if (mode !== 'instances' || !edits || !positions || activeField === undefined || !cloud) return
  const field = cloud.id + ':' + activeField
  const key = field + ':' + editRevision
  if (instanceParts?.key === key) return instanceParts.result
  const previous = instanceParts
  previous?.controller.abort()
  window.clearTimeout(previous?.timer)
  const controller = new AbortController()
  const timer = window.setTimeout(() => {
    void findPartsPerInstance(positions, edits.groups, controller.signal).then(result => {
      if (controller.signal.aborted || instanceParts?.controller !== controller) return
      instanceParts.result = new Map(result.map(entry => [entry.group, entry]))
      renderReview()
    }).catch(error => {
      if (!controller.signal.aborted) report(error)
    })
  }, 800)
  // Until the new search is done, the last result stays, so the markers don't flicker after each edit.
  instanceParts = { field, key, controller, timer, result: previous?.field === field ? previous.result : undefined }
  return instanceParts.result
}

function focusReviewTree(group: number) {
  const edits = activeEdits
  if (!edits || opening || pending() || moveSelection) return
  pickRequest++
  setTool('view')
  clearLasso()
  // An instance outside the isolated area would be reviewed unseen: end the isolation
  // instead, as A or Ctrl+Z bring it back.
  const area = scope
  if (area && !edits.groups.some((value, point) => value === group && area.mask[point] === 1)) {
    const label = edits.instances.get(group)?.label ?? group
    changeArea(undefined, 'Ended the isolation: instance ' + label + ' is outside it', NO_POINTS, NO_POINTS)
    notify('Ended the isolation to show instance ' + label + ', which is outside it. A or Ctrl+Z brings it back.')
  }
  frameInstance(group)
  showInstance(edits, group)
  if (!instanceBoxes) computeInstanceBoxes()
  setFocus(focusMode === 'isolated' ? 'isolated' : 'neighbours', group)
}

function stepReview(direction: -1 | 1) {
  const index = reviewRows.findIndex(row => row.group === activeGroup)
  const tree = reviewRows[index + direction]
  if (tree) reviewStep(tree.group)
}

/**
 * Goes to the next instance of the review and, if the panel was scrolled past Neighbours (down to
 * Classes, say), brings it back into view, so the new instance's marks and buttons show. A click
 * on a review row doesn't scroll, so the list stays under the pointer.
 */
function reviewStep(group: number) {
  focusReviewTree(group)
  requestAnimationFrame(() => {
    const section = element('neighbour-section')
    if (!section.hidden && activeGroup === group) section.scrollIntoView({ block: 'nearest' })
  })
}

function markReviewed() {
  const progress = reviewProgress
  const index = reviewRows.findIndex(row => row.group === activeGroup)
  if (!progress || markReviewedButton.disabled) return
  if (index < 0) {
    const next = nextToReview()
    if (next) reviewStep(next.group)
    return
  }
  progress.reviewed.add(reviewRows[index].label)
  sessionChanged()
  const unfinished = (tree: ReviewTree) => !progress.reviewed.has(tree.label)
  const next = reviewRows.find((tree, i) => i > index && unfinished(tree)) ?? reviewRows.find(unfinished)
  if (next) reviewStep(next.group)
  else {
    progress.current = undefined
    renderReview()
    notify('All instances are reviewed.')
  }
  tutorial.update()
}

/**
 * Adds an edit as a step of the open transaction, which it opens if needed: sends
 * it to the server, updates the view, flashes the changed points, and offers Undo.
 * A quick edit commits the transaction at once.
 */
function recordEdit(edit: Edit, points: Uint32Array, message: string, tool: EditTool, quick: boolean, steps?: SelectionSteps, trees?: TreeSplitSource) {
  const origin = editSource(baseSource(), tool, points, steps ?? stepsOf.get(points) ?? [], selectionContext())
  if (trees) origin.source.trees = trees
  editing.edit(edit, message, tool, currentView(), { selection: NO_POINTS }, origin)
  pickRequest++
  clearLasso()
  afterChanges(edit.changes)
  viewport.flash(points)
  if (quick) void commitTransaction()
  else confirmEdit(message)
}

/**
 * Adds a change of the selection as a step, so back brings the earlier selection
 * back. Selecting opens a transaction; clearing the selection only adds to an open one.
 * `draft` describes the tool's step, for the source of the edit made with the selection.
 */
function recordSelection(previous: Uint32Array, action: string, draft?: StepDraft) {
  if (!cloud || opening) return
  const current = viewport.lassoSelection()
  stepsOf.set(current, draft ? tracker.record(previous, current, draft) : tracker.explain(current))
  if (sameSelection(previous, current)) return
  const before = scope?.points
  if (extending && before) {
    // While extending, what the lasso or the brush picks up joins the area.
    const extended = mergePoints([before, current])
    if (extended.length !== before.length) {
      changeArea(extended, 'Extended the area · ' + counts.format(extended.length - before.length) + ' points', previous, current)
      return
    }
  }
  if (cutting && current.length) {
    // While cutting, what the lasso or the brush picks up leaves the area at once.
    cutFromArea(current, previous)
    return
  }
  if (!current.length && !editing.transaction) return
  editing.select({ selection: current }, { selection: previous },
    current.length ? action + ' · ' + counts.format(current.length) + ' selected' : action)
  renderUi()
}

/** The selection, as a step records it. */
function currentView(): View {
  return { selection: selectionNow() }
}

/** The selection now. It remembers the steps that built it, for the edit made with it. */
function selectionNow() {
  const selection = viewport.lassoSelection()
  stepsOf.set(selection, tracker.explain(selection))
  return selection
}

/**
 * After a history put `selection` back: the steps that built it, then an `other`
 * step for any difference to what the view selects now.
 */
function restoreSteps(selection: Uint32Array) {
  const now = viewport.lassoSelection()
  stepsOf.set(now, tracker.restore(stepsOf.get(selection) ?? [], now))
}

/** What the lasso and the brush can select now, for a selection step or an edit. */
function selectionContext(): SelectionContext {
  const context: SelectionContext = { selectable: viewport.selectableCount() }
  const far = viewport.activeFarLimit()
  if (far !== undefined) context.farLimit = far
  if (heightSlice) context.height = { min: heightSlice.from, max: heightSlice.to, ...(heightBase === 'ground' ? { ground: true } : {}) }
  if (hiddenPoints) context.hidden = { points: hiddenPoints.count, key: hiddenPoints.others ? 'Shift+H' : 'H' }
  const classes = classSource()
  const hidden = classes && hiddenClasses.get(classes.field)
  if (classes && hidden?.size) context.hiddenClasses = [{ field: classes.field, labels: [...hidden].sort() }]
  const focused = focusMode !== 'normal' && focusTarget > 0 && instanceSource() && activeField !== undefined
    ? activeEdits?.instances.get(focusTarget) : undefined
  if (focused && focusMode !== 'normal') context.focus = { mode: focusMode, field: activeField!, label: String(focused.label) }
  if (scope) {
    const name = currentOrigin()?.area.name
    context.area = { points: scope.points.length, ...(name !== undefined ? { name } : {}), extending }
  }
  return context
}

/** A finished Segment object as a selection step. */
function snapStep(op: SelectionOp, { clicks, domain, info, started }: SegmentObject): StepDraft {
  const positions = viewport.positions
  const xyz = (point: number): [number, number, number] =>
    positions ? [positions[point * 3], positions[point * 3 + 1], positions[point * 3 + 2]] : [NaN, NaN, NaN]
  return {
    kind: 'snap', mode: op, start: started, domain,
    clicks: clicks.map(point => ({ point, xyz: xyz(point) })),
    ...info ? { score: info.score } : {},
    ...info?.model ? { model: info.model } : {},
    view: viewport.stepView(),
    context: selectionContext(),
  }
}

/** What every operation's source carries: format version, time and session. */
function baseSource(): SourceBase {
  return { v: 1, at: Date.now(), session: sourceSession }
}

/** Rounds to a tenth, for screen positions in CSS pixels. */
function tenth(value: number) {
  return Math.round(value * 10) / 10
}

/** A random UUID. `crypto.randomUUID` needs a secure context, which a plain-HTTP address on the network isn't. */
function randomId() {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('')
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-')
}

/** Sets the area; undefined puts the whole cloud back in it. The server stores it. */
function setScope(points: Uint32Array | undefined) {
  if (points === scope?.points) return
  cancelMove()
  if (cloud && !opening) areaSaver.markDirty()
  segmenter?.finish()
  // Polygons drawn inside the old scope must not reach further in the new one.
  viewport.freezeSelection()
  if (points && cloud) {
    const mask = new Uint8Array(cloud.pointCount)
    for (const point of points) mask[point] = 1
    scope = { points, mask }
  } else {
    scope = undefined
    cutting = false
    if (extending) {
      extending = false
      showLassoCount(viewport.setContextSelectable(false))
    }
    // The next isolation starts with only the isolated points.
    contextShown = false
    contextHeld = false
    applyContext()
  }
  updateVisibility()
}

/**
 * Shift+H: with a selection, works on it alone (or narrows the scope to it); the rest
 * fades into context. With nothing selected, or the scope selected, ends the isolation.
 * A class or instance clicked in the view is only looked at: the Wand (W) selects it.
 */
function toggleIsolation() {
  if (!cloud || opening || pending() || drafting()) return
  const selected = selectionNow()
  const before = scope?.points
  if (selected.length && !(before && sameSelection(selected, before))) {
    changeArea(selected, (before ? 'Narrowed the area' : 'Isolated') + ' · ' + counts.format(selected.length) + ' points', selected, selected)
  } else if (!selected.length && !before && isolatesInstance()) {
    // An instance shown without a selection: its bar offers Isolate for the instance itself.
    const points = instancePoints(activeEdits!, activeGroup)
    changeArea(points, 'Isolated instance ' + activeEdits!.instances.get(activeGroup)!.label + ' · ' + counts.format(points.length) + ' points', selected, selected)
  } else if (before) {
    endIsolation()
  }
}

/** Whether Isolate takes the instance shown, as nothing is selected and no area is isolated. */
function isolatesInstance() {
  return mode === 'instances' && !!activeGroup && !!activeEdits?.instances.has(activeGroup) && !selectedCount() && !scope
}

/** Every point of an instance, in ascending order. */
function instancePoints(edits: InstanceEdits, group: number) {
  const points = new Uint32Array(edits.count(group))
  let count = 0
  for (let point = 0; point < edits.groups.length; point++) if (edits.groups[point] === group) points[count++] = point
  return points.subarray(0, count)
}

/** Ctrl+A: selects every point that can be selected, the points in the area that aren't hidden. */
function selectAll() {
  if (!cloud || opening || pending() || drafting() || moveSelection) return
  segmenter?.finish()
  const draft: StepDraft = { kind: 'other', reason: 'select all', mode: 'replace', start: Date.now(), context: selectionContext() }
  const previous = selectionNow()
  // Only what can be selected now, so showing more points later doesn't add them.
  showLassoCount(viewport.setSelection(viewport.selectablePoints()))
  recordSelection(previous, 'Selected all', draft)
  renderUi()
}

/** Shows the whole cloud again; Ctrl+Z brings the area back. */
function endIsolation() {
  if (!scope || pending()) return
  const selected = selectionNow()
  changeArea(undefined, 'Ended the isolation', selected, selected)
}

/**
 * Sets the area as a change of the area history, which Ctrl+Z takes back, with the
 * selection before and after it. Changing the area opens no edit. `refines` says the
 * new area comes from the current one, so it keeps its saved area's name.
 */
function changeArea(points: Uint32Array | undefined, message: string, selectionBefore: Uint32Array, selectionAfter: Uint32Array, refines = true) {
  const before = scope?.points
  // A goes back to the area left for the whole plot, with its view.
  if (before && !points) lastArea = { points: before, camera: viewport.cameraView() }
  const origin = before && areaOrigins.get(before)
  if (refines && points && origin && !areaOrigins.has(points)) areaOrigins.set(points, origin)
  setScope(points)
  showLassoCount(viewport.setSelection(selectionAfter))
  restoreSteps(selectionAfter)
  areaHistory.record({ message, before, after: points, selection: { before: selectionBefore, after: selectionAfter } })
  renderUi()
}

/**
 * Takes points out of the area; they fade into the context. Without an area, the
 * rest of the cloud becomes the area. The area can't become empty.
 */
function cutFromArea(points: Uint32Array, selectionBefore: Uint32Array) {
  if (!cloud || !points.length) return
  const before = scope?.points
  const rest = before ? withoutPoints(before, points) : allPointsExcept(cloud.pointCount, points)
  const removed = (before?.length ?? cloud.pointCount) - rest.length
  if (!removed) return
  if (!rest.length) {
    warn(before ? 'That would cut every point out of the area. To show the whole cloud, press End.' : 'That would cut away every point.')
    return
  }
  changeArea(rest, 'Cut ' + counts.format(removed) + ' points ' + (before ? 'from the area' : 'away · ' + counts.format(rest.length) + ' points left'), selectionBefore, NO_POINTS)
}

/** The points 0 to `count` - 1 that are not in `taken` (sorted). */
function allPointsExcept(count: number, taken: Uint32Array) {
  const rest = new Uint32Array(count - taken.length)
  let length = 0
  let next = 0
  for (let point = 0; point < count; point++) {
    if (next < taken.length && taken[next] === point) { next++; continue }
    rest[length++] = point
  }
  return rest.subarray(0, length)
}

/** R: with a selection, cuts it out of the area (or away from the cloud); without one, switches cutting on or off. */
function cutCommand() {
  if (!cloud || opening || pending() || drafting()) return
  const selected = selectionNow()
  if (selected.length && !cutting) cutFromArea(selected, selected)
  else toggleCut()
}

/** While cutting, every lasso polygon or brush stroke takes its points out of the area. */
function toggleCut() {
  if (!cloud && !cutting) return
  segmenter?.finish()
  cutting = !cutting
  if (cutting && extending) toggleExtend()
  if (cutting && !lassoTool() && !brushTool()) setTool('lasso')
  renderUi()
}

/** The points of `all` that are not in `taken`; both sorted. */
function withoutPoints(all: Uint32Array, taken: Uint32Array) {
  const rest = new Uint32Array(all.length)
  let count = 0
  let next = 0
  for (const point of all) {
    while (next < taken.length && taken[next] < point) next++
    if (next < taken.length && taken[next] === point) continue
    rest[count++] = point
  }
  return rest.slice(0, count)
}

/** E: while isolated, lets the lasso and the brush pick up context points to add them to the area. */
function toggleExtend() {
  if (!scope && !extending) return
  segmenter?.finish()
  extending = !extending
  if (extending) cutting = false
  // Faded points must be seen to be picked up; when extending ends, the context shows as before.
  applyContext()
  showLassoCount(viewport.setContextSelectable(extending))
  if (extending && !lassoTool() && !brushTool()) setTool('lasso')
  renderUi()
}

/** The chip at the top of the view while part of the cloud is isolated. */
function renderScope() {
  const chip = element('scope-chip')
  chip.hidden = !scope || !cloud || opening
  if (!scope || chip.hidden) return
  const origin = currentOrigin()
  const mark = origin && !origin.changed ? doneMark(origin.area) : undefined
  const named = origin ? origin.area.name + (origin.changed ? ' (changed) · ' : mark ? (mark.changed ? ' · done, labels changed since · ' : ' · done · ') : ' · ') : ''
  element('scope-text').textContent = named + counts.format(scope.points.length) + ' points isolated'
    + (extending ? ' · lasso or brush faded points to add them' : cutting ? ' · lasso or brush points to cut them out' : '')
  element('extend-scope').setAttribute('aria-pressed', String(extending))
  element('cut-scope').setAttribute('aria-pressed', String(cutting))
}

/** Clears the selection on request, as a step of the open transaction. */
function clearSelectionStep() {
  const previous = selectionNow()
  clearLasso()
  recordSelection(previous, 'Cleared the selection')
}

/**
 * A commit drops the commits that could be redone, checkpoints among them: asks
 * first when committing the open edits of `targets` would drop one.
 */
async function confirmDroppedCheckpoints(targets: readonly Editing[]) {
  const dropped = targets.flatMap(target => target.droppedCheckpoints.map(commit => {
    const field = target === editing ? undefined : cloud?.fields.find(field => field.id === target.field)?.name
    return '“' + commit.name + '”' + (field ? ' (' + field + ')' : '')
  }))
  if (!dropped.length) return true
  return askConfirm('Committing drops the commits you undid, including the checkpoint'
    + (dropped.length > 1 ? 's ' : ' ') + dropped.join(', ') + '.', 'Commit', true)
}

/**
 * Commits the open transaction with the message typed in its bar, or one made from its steps.
 * `confirmed` when the caller already asked about dropped checkpoints.
 */
async function commitTransaction(confirmed = false) {
  const dataset = cloud
  const target = editing
  const open = target.transaction
  if (!dataset || opening || !open || pending()) return false
  if (!confirmed) {
    const sure = await confirmDroppedCheckpoints([editing])
    if (!sure || cloud !== dataset || editing.transaction !== open || pending()) return false
  }
  // A commit with label changes drops the commits that could be redone; say so afterwards.
  const undone = target.changesLabels ? target.history.commits.length - target.history.head : 0
  const dropped = undone ? ' · the ' + (undone === 1 ? 'commit' : counts.format(undone) + ' commits') + ' you undid can’t be redone now' : ''
  try {
    const result = await target.commit(commitMessage.value)
    if (!result || cloud !== dataset) return false
    if (editing !== target) {
      commitDrafts.delete(target)
      if (result.commit) notify('Committed: ' + result.commit.message + dropped)
      tutorial.update()
      return true
    }
    commitMessage.value = ''
    pickRequest++
    clearLasso()
    // The edit is done, so the tool goes too: the next click looks at the result.
    setTool('view')
    toasts.clear('edit')
    if (result.commit) confirmEdit('Committed: ' + result.commit.message + dropped)
    tutorial.update()
    renderUi()
    return true
  } catch (error) {
    editingFailed(dataset, error, 'commit the edit')
    return false
  }
}

/**
 * Takes back an applied commit with a new commit: its points go back to their labels
 * before it, except points a later edit changed again, which keep their newer labels.
 */
async function revertCommit(commit: Commit) {
  const dataset = cloud
  const index = editing.history.commits.indexOf(commit)
  if (!dataset || opening || index < 0 || index >= editing.history.head || editing.transaction || pending() || drafting()) return
  const target = editing
  let changes: FieldChange[][] | undefined
  try {
    // The commit's changes, and those of later commits, whose points keep their labels.
    changes = await target.changesSince(commit)
  } catch (error) {
    editingFailed(dataset, error, 'revert the commit')
    return
  }
  const labels = fieldLabels.get(target.field)
  if (!changes || !labels || cloud !== dataset || editing !== target) return
  const plan = revertPlan(changes[0], labels.groups, changes.slice(1))
  const what = '“' + (commit.name ?? commit.message) + '”'
  if (!plan.reverted) {
    warn('Nothing to revert: later edits changed every point of ' + what + ' again.')
    return
  }
  if (plan.kept && !await askConfirm('Revert ' + what + '? ' + counts.format(plan.reverted) + ' points go back to their labels before it. '
    + counts.format(plan.kept) + ' points that later edits changed again keep their newer labels.', 'Revert')) return
  if (cloud !== dataset || editing !== target || editing.transaction || pending() || editing.history.commits[index] !== commit) return
  const edit = new Edit()
  for (const [group, points] of plan.byGroup) edit.assign(target.field, labels, points, group)
  const points = mergePoints([...plan.byGroup.values()])
  recordEdit(edit, points, 'Reverted ' + what, 'revert', true, single({ kind: 'commit', commit: commit.id, mode: 'replace', start: Date.now() }, points))
}

/** Names a commit as a checkpoint, renames it, or removes its name. */
async function nameCommit(commit: Commit) {
  const target = editing
  const name = await askText(commit.name ? 'Rename the checkpoint, or clear the name to remove it:' : 'Name this commit as a checkpoint:',
    commit.name ? 'Rename' : 'Name', commit.name ?? '')
  if (name === undefined || editing !== target || !target.history.commits.includes(commit) || name.trim() === (commit.name ?? '')) return
  target.name(commit, name)
  renderUi()
}

/** Rewrites the plot's edit log without what no longer matters, then reopens the plot. */
async function compactLog() {
  const dataset = cloud
  if (!dataset || opening) return
  const open = [...editings.values()].some(entry => entry.transaction)
  const sure = await askConfirm('Compact the edit log of ' + dataset.name + '? Every commit, checkpoint, and open edit stays. '
    + 'What was discarded, or undone and replaced, leaves the log, so the plot opens faster. The current log is kept as a backup next to it.'
    + (open ? ' Open edits lose their selection and isolation steps, as on a reload.' : ''), 'Compact')
  if (!sure || cloud !== dataset) return
  try {
    if (!await editQueue.flush()) {
      warn('Edits are not stored on the server yet. Try again in a moment.')
      return
    }
    const result: CompactResult = await (await request(cloudUrl(dataset) + '/compact', { method: 'POST' })).json()
    await openPlot(dataset.id, 'Compacted the edit log: ' + formatBytes(result.before) + ' → ' + formatBytes(result.after) + '.', false)
  } catch (error) {
    report(error)
  }
}

function formatBytes(bytes: number) {
  const units = ['bytes', 'KB', 'MB', 'GB']
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit++
  }
  return (unit ? value.toFixed(1) : String(value)) + ' ' + units[unit]
}

/** Takes back every step of the open transaction, after asking if it changed labels. */
async function discardTransaction() {
  const dataset = cloud
  const open = editing.transaction
  if (!dataset || opening || !open || pending()) return
  if (editing.changesLabels && !await askConfirm('Discard the open edit? Its changes to the labels are taken back.', 'Discard', true)) return
  if (cloud !== dataset || editing.transaction !== open || pending()) return
  try {
    const moved = await editing.discard()
    if (!moved || cloud !== dataset) return
    commitMessage.value = ''
    toasts.clear('edit')
    showMove(moved)
  } catch (error) {
    editingFailed(dataset, error, 'discard the edit')
  }
}

/** Reloads the plot when the viewer and the server disagree; otherwise warns. */
function editingFailed(dataset: Cloud, error: unknown, action: string) {
  if (cloud !== dataset) return
  if (error instanceof OutOfSync) void openPlot(dataset.id, error.message + ' The plot was reloaded from the server.')
  else warn(error instanceof Error ? error.message : 'Could not ' + action + '.')
}

/**
 * Switches to a field's history. Its open edit comes back with the selection it had;
 * without one, the selection is cleared. The area stays.
 */
function useEditing(next: Editing) {
  if (next === editing) return
  segmenter?.finish()
  toasts.clear('edit')
  commitDrafts.set(editing, commitMessage.value)
  editing = next
  commitMessage.value = commitDrafts.get(next) ?? ''
  hoveredChange = undefined
  const view = next.view
  showLassoCount(view?.selection.length ? viewport.setSelection(view.selection) : viewport.clearLasso())
  restoreSteps(view?.selection ?? NO_POINTS)
  renderUi()
}

/**
 * Before a download: open edits' changes are in the file either way, so offer to
 * commit them first. Returns false to stop.
 */
async function settleTransaction(what: string) {
  const open = [...editings.values()].filter(other => other.transaction && other.changesLabels)
  if (!open.length) return true
  const text = open.length === 1 ? 'The open edit is' : open.length + ' fields have open edits that are'
  if (!await askConfirm(text + ' not committed yet. Commit before ' + what + '?', 'Commit')) return false
  // Every field's commit may drop checkpoints, not only the one in view.
  if (!await confirmDroppedCheckpoints(open)) return false
  for (const other of open) {
    if (other === editing) {
      if (!await commitTransaction(true)) return false
    } else {
      try {
        if (!await other.commit(commitDrafts.get(other))) return false
        commitDrafts.delete(other)
        tutorial.update()
      } catch (error) {
        editingFailed(cloud!, error, 'commit')
        return false
      }
    }
  }
  renderUi()
  return true
}

function assignClass(group: number, quick = false) {
  const edits = activeEdits
  const field = activeField
  if (mode !== 'semantic' || !edits || field === undefined || opening || pending() || !selectedCount()) return
  const selection = selectionNow()
  const edit = new Edit()
  const changed = edit.assign(field, edits, selection, group)
  const name = className(edits.instances.get(group)!.label)
  if (!changed) {
    notify('The selected points are already ' + name + '.')
    return
  }
  recordEdit(edit, selection, counts.format(changed) + ' points → ' + name, 'class', quick)
  // Points given a hidden class vanish from the view, which looks as if they were deleted.
  const label = edits.instances.get(group)!.label
  if (hiddenSet()?.has(label)) {
    toasts.show('The points disappeared because ' + name + ' is hidden.', {
      kind: 'hidden-class', duration: 9000, action: { label: 'Show ' + name, run: () => { if (hiddenSet()?.has(label)) toggleClass(label, false) } },
    })
  }
  // Whoever assigned a class knows how; the hint about class keys without a selection isn't needed.
  if (assignHints() < 3) {
    storeAssignHints(3)
    toasts.clear('assign-hint')
  }
}

async function applyTreeEdit(operation: 'split' | 'unassign', quick = false) {
  const dataset = cloud
  const field = activeField
  const edits = activeEdits
  if (!dataset || field === undefined || !edits || pending() || mode !== 'instances') return
  if (!activeFieldInfo()?.treeEdits) {
    warn('New instances and Unassign need an integer LAS Extra Bytes field.')
    return
  }
  const selection = selectionNow()
  if (!selection.length) return
  setTool('view')
  pickRequest++
  editPending = true
  renderUi()
  try {
    // The server picks a free label from the labels it knows, so earlier edits must arrive first.
    if (!await editQueue.flush()) throw Error('Earlier edits are not stored on the server yet. Try again in a moment.')
    const response = await request(cloudUrl(dataset) + '/fields/' + field + '/free-label')
    const labels: FreeLabels = await response.json()
    if (cloud !== dataset || activeEdits !== edits || opening) return
    editPending = false
    const edit = new Edit()
    if (operation === 'split') {
      if (labels.next === null) throw Error('This field has no free instance IDs.')
      const split = edit.split(field, edits, selection, labels.next)
      if (!split.count) return
      activeGroup = split.group
      recordEdit(edit, selection, counts.format(split.count) + ' points → new instance ' + labels.next, 'split', quick)
    } else {
      if (labels.unassigned === null) throw Error('This field has no free value for unassigned points.')
      const changed = edit.assign(field, edits, selection, 0)
      if (!changed) {
        notify('The selection is already unassigned.')
        return
      }
      recordEdit(edit, selection, counts.format(changed) + ' points unassigned', 'unassign', quick)
    }
  } catch (error) {
    if (cloud === dataset && activeEdits === edits) warn(error instanceof Error ? error.message : 'Could not edit instance assignments.')
  } finally {
    editPending = false
    renderUi()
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

/** Schedules a session save after a change to review progress, classes, or the editing setup. */
function sessionChanged() {
  if (cloud && !opening) autosaver.markDirty()
}

async function saveArea() {
  const dataset = cloud
  if (!dataset) return undefined
  const points = scope?.points
  await request(cloudUrl(dataset) + '/area', points
    ? { method: 'PUT', headers: { 'Content-Type': 'application/octet-stream' }, body: encodeRanges(points) }
    : { method: 'DELETE' })
  return Date.now()
}

async function saveCamera() {
  const dataset = cloud
  if (!dataset) return undefined
  await request(cloudUrl(dataset) + '/camera', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(viewport.cameraView()),
  })
  return Date.now()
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
  const savers = [autosaver.state.get(), areaSaver.state.get()]
  const failedSave = savers.find(state => state.status === 'error')
  // An error without retrying is a refused edit; the plot reloads from the server.
  const failed = edits.error !== undefined || !!failedSave
  const saving = edits.pending > 0 || savers.some(state => state.status === 'pending' || state.status === 'saving')
  const saved = edits.savedAt !== undefined || savers.some(state => state.status === 'saved')
  const state = failed ? 'error' : saving ? 'saving' : saved ? 'saved' : 'idle'
  saveState.dataset.state = state
  saveState.textContent = { error: '⚠ Not saved', saving: 'Saving…', saved: '✓ Saved', idle: '' }[state]
  saveState.title = failed ? (edits.error !== undefined ? edits.error + (edits.retrying ? ' Retrying…' : '')
    : (failedSave?.error ?? '') + ' Retrying…')
    : saved && !saving ? 'All changes are stored on the server.' : ''
}

/**
 * The server refused an edit, so its labels and the viewer's differ. Reload them from the server.
 * A conflict means another tab or window stored edits since this one loaded the plot.
 */
function editRejected(message: string, conflict: boolean) {
  const dataset = cloud
  if (!dataset) return
  void openPlot(dataset.id, conflict
    ? 'This plot was changed in another tab or window, so your latest edits were not saved. '
      + 'The plot was reloaded with the stored edits: make your edits again, and edit the plot in only one tab or window.'
    : 'An edit was not saved (' + message + '). The plot was reloaded from the server.')
}

async function downloadCloud(kind: 'project' | 'laz') {
  const dataset = cloud
  if (!dataset || downloading || pending()) return
  const project = kind === 'project'
  if (!await settleTransaction(project ? 'saving the project' : 'exporting')) return
  if (cloud !== dataset || downloading) return
  downloading = kind
  renderUi()
  try {
    if (!await editQueue.flush()) throw Error('Some edits are not stored on the server yet. Try again in a moment.')
    // The project takes review progress and class lists from the server's copy of the session.
    if (!await autosaver.flush() && project) {
      throw Error('Review progress and class lists are not stored on the server ('
        + (autosaver.state.get().error ?? 'the save failed') + '), so the project would miss recent changes. '
        + 'The viewer keeps trying; save the project again in a moment.')
    }
    if (cloud !== dataset) return
    const response = await request(cloudUrl(dataset) + (project ? '/project.pctproject' : '/export.laz'))
    const file = await response.blob()
    const download = document.createElement('a')
    const stem = dataset.name.replace(/\.(?:las|laz|pctproject)$/i, '')
    download.download = stem + (project ? '.pctproject' : '_edited.laz')
    download.href = URL.createObjectURL(file)
    download.click()
    setTimeout(() => URL.revokeObjectURL(download.href), 30_000)
    if (cloud === dataset) notify('Downloaded ' + download.download + '.')
    if (!project) tutorial.event('exported')
  } catch (error) {
    if (cloud === dataset) warn(error instanceof Error ? error.message : 'Could not download the file.')
  } finally {
    downloading = undefined
    renderUi()
  }
}

async function discardEdits() {
  const dataset = cloud
  if (!dataset || opening) return false
  const sure = await askConfirm('Discard all edits to ' + dataset.name
    + '? The points go back to their labels in the original file. Review progress and class lists stay.', 'Discard all edits', true)
  if (!sure || cloud !== dataset) return false
  try {
    await editQueue.flush()
    await request(cloudUrl(dataset) + '/edits', { method: 'DELETE' })
    await openPlot(dataset.id, 'All edits were discarded.', false)
    return true
  } catch (error) {
    report(error)
    return false
  }
}

/** Waits for a click on the destination instance of the lassoed points. */
function startMove(quick = false) {
  const selected = selectionNow()
  if (!activeEdits || !selected.length || mode !== 'instances' || treeSplit) return
  setTool('view')
  pickRequest++
  moveSelection = selected
  moveMerges = false
  quickMove = quick
  renderUi()
}

/** Waits for a click on the instance that takes over every point of the selected instance. */
function startMerge(quick = false) {
  const edits = activeEdits
  if (!edits || !activeGroup || mode !== 'instances' || treeSplit) return
  const label = edits.instances.get(activeGroup)!.label
  if (display.get().protectReviewed && reviewProgress?.reviewed.has(label)) {
    notify('Instance ' + label + ' is reviewed. Turn off Protect reviewed to merge it.')
    return
  }
  const points = new Uint32Array(edits.count(activeGroup))
  let count = 0
  // Only the part of the instance in scope moves; context can't be edited.
  const inScope = scope?.mask
  for (let point = 0; point < edits.groups.length; point++) {
    if (edits.groups[point] === activeGroup && (!inScope || inScope[point])) points[count++] = point
  }
  if (!count) return
  setTool('view')
  pickRequest++
  moveSelection = points.subarray(0, count)
  moveMerges = true
  stepsOf.set(moveSelection, single({ kind: 'instance', field: activeField!, label, mode: 'replace', start: Date.now() }, moveSelection))
  quickMove = quick
  renderUi()
}

/**
 * Ends Move to… or Merge into… with `group` as the destination, picked by a click on it, a
 * neighbour key or a click in the Neighbours or review list. `quick` also commits.
 */
function finishMove(group: number, quick = false) {
  const edits = activeEdits
  const field = activeField
  const selection = moveSelection
  if (!edits || field === undefined || !selection || opening || pending() || !edits.instances.has(group)) return
  const edit = new Edit()
  const changed = edit.assign(field, edits, selection, group)
  if (!changed) {
    notify('These points already belong to instance ' + edits.instances.get(group)!.label + '. Pick another instance.')
    return
  }
  quick ||= quickMove
  moveSelection = undefined
  quickMove = false
  pickRequest++
  // A merge empties the instance in focus, so focus goes to where its points went. A move
  // keeps the focus, as the number keys do, so the instance being fixed stays in view.
  if (moveMerges || !activeGroup) activeGroup = group
  recordEdit(edit, selection, counts.format(changed) + ' points → ' + groupName(edits, group), moveMerges ? 'merge' : 'move', quick)
}

/** The colors of the trees in the preview of Split into trees, by seed. */
const TREE_COLORS: [number, number, number][] = [
  [77, 163, 255], [255, 138, 61], [124, 240, 160], [242, 95, 178], [255, 211, 77], [166, 139, 255], [63, 214, 208], [200, 230, 77],
]
const treeColor = (seed: number) => TREE_COLORS[seed % TREE_COLORS.length]

function canSplitTrees() {
  return mode === 'instances' && !!activeEdits && !!activeGroup && !opening && !pending() && !brush.active && !treeSplit
    && !moveSelection && !drafting() && !!activeFieldInfo()?.treeEdits && !!activeEdits.instances.get(activeGroup)
}

function canApplyTreeSplit() {
  return !!treeSplit && treeSplit.seeds.length >= 2 && !!treeSplit.preview && !treeSplit.computing && !pending()
}

/**
 * Starts Split into trees on the instance in focus: each click on one of its points places
 * a seed, and from two seeds on the view previews which tree each point goes to. Only the
 * instance's points in the area take part, hidden ones and those outside the height slice
 * included, so no part of the instance stays behind unseen.
 */
function startTreeSplit(stems: readonly number[] = []) {
  const edits = activeEdits
  const field = activeField
  const group = activeGroup
  if (!canSplitTrees() || !edits || field === undefined) {
    if (mode === 'instances' && activeEdits && activeGroup && !activeFieldInfo()?.treeEdits) warn('Split into trees needs an integer LAS Extra Bytes field.')
    return
  }
  const label = String(edits.instances.get(group)!.label)
  if (display.get().protectReviewed && reviewProgress?.reviewed.has(label)) {
    notify('Instance ' + label + ' is reviewed. Turn off Protect reviewed to split it.')
    return
  }
  const positions = viewport.positions
  if (!positions) return
  const inScope = scope?.mask
  const points = new Uint32Array(edits.count(group))
  let count = 0
  for (let point = 0; point < edits.groups.length; point++) {
    if (edits.groups[point] === group && (!inScope || inScope[point])) points[count++] = point
  }
  if (count < 2) return void notify('Instance ' + label + ' has too few points in the area to split.')
  const instance = points.slice(0, count)
  const xyz = new Float32Array(count * 3)
  for (let index = 0; index < count; index++) xyz.set(positions.subarray(instance[index] * 3, instance[index] * 3 + 3), index * 3)
  setTool('view')
  if (selectedCount() > 0) clearSelectionStep()
  pickRequest++
  const state: TreeSplitState = {
    edits, field, group, label, revision: editRevision, area: scope?.points, points: instance, seeds: [],
    splitter: new TreeSplitter(xyz, answer => treeSplitAnswered(state, answer), message => {
      if (treeSplit !== state) return
      cancelTreeSplit()
      warn(message)
    }),
  }
  treeSplit = state
  // A split takes at most MAX_SEEDS seeds, and the stems outside the area get none.
  for (const point of stems) {
    const index = indexOf(instance, point)
    if (index >= 0 && !state.seeds.includes(index) && state.seeds.length < MAX_SEEDS) state.seeds.push(index)
  }
  const seeded = state.seeds.length
  const left = stems.length - seeded
  const unseeded = !left ? '' : ' ' + left + (left === 1 ? ' stem' : ' stems') + (seeded === MAX_SEEDS
    ? ' got none, as a split takes at most ' + MAX_SEEDS + ' seeds.'
    : (left === 1 ? ' is' : ' are') + ' outside the area.')
  if (seeded >= 2) {
    toasts.show('A seed is on each of the ' + seeded + ' stems found; the colors show where each point would go.' + unseeded
      + ' Click a seed to remove it, a stem to add one; Enter applies.', { kind: 'split-trees', duration: 9000 })
    seedsChanged(state)
    return
  }
  if (seeded === 1) {
    toasts.show('A seed is on the one stem found in the area.' + unseeded + ' Click a point on the stem of each other tree; '
      + 'from two seeds on, the colors show where each point goes; Enter applies.', { kind: 'split-trees', duration: 9000 })
    seedsChanged(state)
    return
  }
  toasts.show('Click a point on the stem of each tree in instance ' + label + ', first the one that keeps its ID. '
    + 'From two seeds on, the colors show where each point goes; Enter applies.', { kind: 'split-trees', duration: 9000 })
  renderUi()
}

/** Ends Split into trees without changing anything. */
function cancelTreeSplit() {
  const state = treeSplit
  if (!state) return
  treeSplit = undefined
  state.splitter.dispose()
  pickRequest++
  toasts.clear('split-trees')
  viewport.showParts()
  viewport.setMarkers([])
  treeSeedLabels.replaceChildren()
  renderUi()
}

/**
 * Ends the split when what it was started on changes: the instance, its labels, the field,
 * or which of its points are in the area. Isolating the instance, or ending an isolation
 * around all of it, keeps the split going.
 */
function renderTreeSplit() {
  const state = treeSplit
  splitTreesButton.disabled = !state && !canSplitTrees()
  splitTreesButton.setAttribute('aria-pressed', String(!!state))
  if (!state) return
  if (state.edits !== activeEdits || state.group !== activeGroup || state.field !== activeField || mode !== 'instances' || opening
    || state.revision !== editRevision) {
    cancelTreeSplit()
    notify('Split into trees ended: the instance or its labels changed.')
  } else if (state.area !== scope?.points) {
    if (sameSplitPoints(state)) {
      state.area = scope?.points
      return
    }
    cancelTreeSplit()
    notify('Split into trees ended: the area now holds other points of the instance.')
  }
}

/** Whether the area holds the same points of the instance as when the split started. */
function sameSplitPoints(state: TreeSplitState) {
  const inScope = scope?.mask
  let count = 0
  for (let point = 0; point < state.edits.groups.length; point++) {
    if (state.edits.groups[point] === state.group && (!inScope || inScope[point])) count++
  }
  return count === state.points.length && (!inScope || state.points.every(point => inScope[point] === 1))
}

/** A click while splitting: on a seed removes it, on a point of the instance adds a seed there. */
async function treeSplitClick(x: number, y: number) {
  const state = treeSplit
  if (!state || pending()) return
  const near = seedAt(state, x, y)
  if (near !== undefined) return removeSeed(near)
  if (state.seeds.length >= MAX_SEEDS) return void notify('A split takes at most ' + MAX_SEEDS + ' seeds.')
  const request = ++pickRequest
  const point = await trackPick(viewport.pickNear(x, y, CLICK_RADIUS, candidate => state.edits.groups[candidate] === state.group))
  if (treeSplit !== state || request !== pickRequest) return
  if (point === undefined) return void notify('No point there. Click a point of instance ' + state.label + ', on the stem of a tree.')
  const group = state.edits.groups[point]
  if (group !== state.group) {
    const other = state.edits.instances.get(group)?.label
    return void notify('That point is ' + (other === undefined ? 'unassigned' : 'of instance ' + other)
      + '. Seeds go on points of instance ' + state.label + ', the one being split.')
  }
  const index = indexOf(state.points, point)
  if (index < 0) return void notify('That point is outside the area, so the split leaves it out.')
  if (state.seeds.includes(index)) return
  state.seeds.push(index)
  seedsChanged(state)
}

/** The seed drawn within a few pixels of (x, y), in client pixels, if any; the last placed wins. */
function seedAt(state: TreeSplitState, x: number, y: number) {
  const rect = viewportContainer.getBoundingClientRect()
  for (let seed = state.seeds.length - 1; seed >= 0; seed--) {
    const at = viewport.screenPoint(state.points[state.seeds[seed]])
    if (at && Math.hypot(at[0] + rect.left - x, at[1] + rect.top - y) <= 9) return seed
  }
  return undefined
}

/** Removes a seed, the last one by default. */
function removeSeed(seed?: number) {
  const state = treeSplit
  if (!state || !state.seeds.length) return
  state.seeds.splice(seed ?? state.seeds.length - 1, 1)
  seedsChanged(state)
}

function seedsChanged(state: TreeSplitState) {
  viewport.setMarkers(state.seeds.map(seed => state.points[seed]))
  if (state.seeds.length >= 2) {
    state.computing = [...state.seeds]
    state.splitter.split(state.computing, SPLIT_VOXEL)
  } else {
    state.computing = undefined
    state.splitter.cancel()
    state.preview = undefined
    viewport.showParts()
  }
  renderSeedLabels(state)
  renderUi()
}

function treeSplitAnswered(state: TreeSplitState, answer: SplitAnswer) {
  if (treeSplit !== state || !state.computing) return
  state.computing = undefined
  state.preview = answer
  const colors = new Uint8Array(state.seeds.length * 3)
  state.seeds.forEach((_, seed) => colors.set(treeColor(seed), seed * 3))
  viewport.showParts(state.points, answer.parts, colors)
  renderSeedLabels(state)
  renderUi()
}

/** Numbers the seeds in the view, in their trees' colors. */
function renderSeedLabels(state: TreeSplitState) {
  treeSeedLabels.replaceChildren(...state.seeds.map((_, seed) => {
    const label = document.createElement('span')
    label.className = 'tree-seed'
    label.textContent = String(seed + 1)
    label.style.borderColor = hexColor(treeColor(seed))
    return label
  }))
  placeSeedLabels()
}

function placeSeedLabels() {
  const state = treeSplit
  if (!state || !treeSeedLabels.children.length) return
  state.seeds.forEach((seed, index) => {
    const label = treeSeedLabels.children[index] as HTMLElement | undefined
    const at = viewport.screenPoint(state.points[seed])
    if (!label) return
    label.hidden = !at
    if (at) label.style.transform = 'translate(' + Math.round(at[0] + 8) + 'px, ' + Math.round(at[1] - 22) + 'px)'
  })
}

/** The action bar while splitting: the trees with their point counts, and Apply. */
function treeSplitModel(state: TreeSplitState): ActionBarModel {
  const preview = state.preview && !state.computing ? state.preview : undefined
  return {
    kind: 'trees',
    label: state.label,
    seeds: state.seeds.length,
    trees: state.seeds.map((_, seed) => ({ color: treeColor(seed), count: preview?.counts[seed] })),
    unreached: preview?.unreached ?? 0,
    working: !!state.computing,
    canApply: canApplyTreeSplit(),
  }
}

/**
 * Applies the split as one edit: the first seed's tree keeps the instance, every other tree
 * gets a new instance with a free ID from the server. Focus stays on the instance.
 */
async function applyTreeSplit() {
  const state = treeSplit
  const dataset = cloud
  if (!state || !dataset || !canApplyTreeSplit()) return
  const preview = state.preview!
  const seeds = [...state.seeds]
  // The points of each tree, sorted as the instance's points are.
  const trees = seeds.map((_, seed) => new Uint32Array(preview.counts[seed]))
  const filled = seeds.map(() => 0)
  for (let index = 0; index < state.points.length; index++) {
    const part = preview.parts[index]
    if (part !== NO_PART) trees[part][filled[part]++] = state.points[index]
  }
  const others = trees.map((points, seed) => ({ points, seed })).filter(({ points, seed }) => seed > 0 && points.length)
  if (!others.length) return void notify('Every point goes to tree 1, so there is nothing to split off. Move the seeds apart.')
  editPending = true
  renderUi()
  try {
    // The server picks free labels from the labels it knows, so earlier edits must arrive first.
    if (!await editQueue.flush()) throw Error('Earlier edits are not stored on the server yet. Try again in a moment.')
    const response = await request(cloudUrl(dataset) + '/fields/' + state.field + '/free-label?count=' + others.length)
    const free: FreeLabels = await response.json()
    if (treeSplit !== state || cloud !== dataset || activeEdits !== state.edits || opening) return
    const labels = free.several ?? (free.next === null ? [] : [free.next])
    if (labels.length < others.length) throw Error('This field has too few free instance IDs for ' + others.length + ' new instances.')
    editPending = false
    // End the preview first: the edit changes the groups it drew over.
    const { points, label, field, edits } = state
    cancelTreeSplit()
    const edit = new Edit()
    const treeLabels = seeds.map(() => label)
    others.forEach(({ points: part, seed }, index) => {
      edit.split(field, edits, part, labels[index])
      treeLabels[seed] = labels[index]
    })
    const positions = viewport.positions!
    const source: TreeSplitSource = {
      seeds: seeds.map((seed, index) => {
        const point = points[seed]
        return {
          point, label: treeLabels[index], points: preview.counts[index],
          xyz: [0, 1, 2].map(axis => Math.round(positions[point * 3 + axis] * 1000) / 1000) as [number, number, number],
        }
      }),
      voxel: SPLIT_VOXEL,
      unreached: preview.unreached,
    }
    const steps = single({ kind: 'instance', field, label, mode: 'replace', start: Date.now() }, points)
    const moved = others.reduce((sum, { points: part }) => sum + part.length, 0)
    recordEdit(edit, points, 'Split instance ' + label + ' into ' + (others.length + 1) + ' trees: ' + counts.format(moved)
      + ' points → ' + others.map((_, index) => labels[index]).join(', '), 'split', false, steps, source)
  } catch (error) {
    if (cloud === dataset) warn(error instanceof Error ? error.message : 'Could not split the instance.')
  } finally {
    editPending = false
    renderUi()
  }
}

/** The index of `value` in sorted `values`, or -1. */
function indexOf(values: Uint32Array, value: number) {
  let low = 0
  let high = values.length - 1
  while (low <= high) {
    const middle = (low + high) >> 1
    if (values[middle] < value) low = middle + 1
    else if (values[middle] > value) high = middle - 1
    else return middle
  }
  return -1
}

function cancelMove() {
  if (!moveSelection) return
  moveSelection = undefined
  quickMove = false
  pickRequest++
  renderUi()
}

/**
 * Updates everything that depends on labels after an edit, undo, or redo, which
 * may have changed fields other than the active one. Instances whose points
 * changed go back to the unfinished review queue.
 */
function afterChanges(changes: readonly FieldChange[]) {
  for (const change of changes) {
    const progress = reviewByField.get(change.field)
    const labels = fieldLabels.get(change.field)
    if (!progress || !labels) continue
    for (const group of change.affected) {
      if (!group) continue
      const label = labels.instances.get(group)?.label
      if (label === undefined) progress.reviewed.clear()
      else progress.reviewed.delete(label)
    }
  }
  const edits = activeEdits
  if (edits && changes.some(change => change.field === activeField)) {
    if (reviewProgress) updateReviewRows(edits)
    if (mode === 'semantic') renderClasses(edits)
    viewport.setGroups(edits.groups)
    syncReviewProtection()
    refreshLabelColors()
    if (mode === 'instances' && instanceBoxes) computeInstanceBoxes()
  }
  editRevision++
  tutorial.update()
  if (focusMode !== 'normal' || hiddenSet()?.size) updateVisibility()
  if (edits && activeGroup) showInstance(edits, activeGroup)
  else renderReview()
  renderUi()
  sessionChanged()
}

/**
 * Ctrl+Z and Ctrl+Y. Inside a transaction they move back and forward over its steps
 * and stop at its first step; otherwise they undo or redo whole commits. Changes
 * made before the plot was opened come from the server first.
 */
async function changeHistory(direction: 'undo' | 'redo', quiet = false, editsOnly = false) {
  const dataset = cloud
  if (!dataset || opening || pending()) return
  segmenter?.finish()
  if (!editsOnly && historyTarget(direction)?.kind === 'area') {
    moveArea(direction)
    return
  }
  const inside = !!editing.transaction
  try {
    const moved = inside
      ? await (direction === 'undo' ? editing.back() : editing.forward())
      : await editing.undo(direction)
    if (!moved || cloud !== dataset) return
    toasts.clear('edit')
    showMove(moved)
    if (!inside && !quiet) notify((direction === 'undo' ? 'Undone: ' : 'Redone: ') + moved.message)
    if (!inside) tutorial.event(direction)
  } catch (error) {
    editingFailed(dataset, error, direction + ' the edit')
  }
}

/**
 * What Ctrl+Z or Ctrl+Y moves over: a step or commit of the field's edits, or a change
 * of the area, whichever was made last (undo) or first (redo).
 */
function historyTarget(direction: 'undo' | 'redo') {
  const inside = !!editing.transaction
  const edit = direction === 'undo' ? inside ? editing.backTarget : editing.undoTarget : inside ? editing.forwardTarget : editing.redoTarget
  const area = direction === 'undo' ? areaHistory.backTarget : areaHistory.forwardTarget
  if (area && movesFirst(direction, area, edit)) return { kind: 'area' as const, message: area.message }
  return edit && { kind: 'edit' as const, message: edit.message, inside }
}

/** Takes back or makes again a change of the area, with its selection. */
function moveArea(direction: 'undo' | 'redo') {
  const change = direction === 'undo' ? areaHistory.back() : areaHistory.forward()
  if (!change) return
  pickRequest++
  cancelMove()
  lasso.cancelDraft()
  const next = direction === 'undo' ? change.before : change.after
  if (scope && !next) lastArea = { points: scope.points, camera: viewport.cameraView() }
  setScope(next)
  const selection = direction === 'undo' ? change.selection.before : change.selection.after
  showLassoCount(viewport.setSelection(selection))
  restoreSteps(selection)
  notify((direction === 'undo' ? 'Undone: ' : 'Redone: ') + change.message)
  endFocusOutsideArea()
  renderUi()
}

/** Shows the labels and the selection after a move through the history. */
function showMove(moved: Moved) {
  pickRequest++
  cancelMove()
  lasso.cancelDraft()
  // Labels first: updating them can drop an instance that lost its points, which clears the selection.
  if (moved.changes.length) afterChanges(moved.changes)
  if (moved.view) {
    showLassoCount(viewport.setSelection(moved.view.selection))
  } else {
    showLassoCount(viewport.clearLasso())
  }
  restoreSteps(moved.view?.selection ?? NO_POINTS)
  renderUi()
}

function showInstance(edits: InstanceEdits, group: number) {
  const count = groupCount(edits, group)
  if (!count) {
    clearSelection()
    return
  }
  const instance = edits.instances.get(group)!
  activeGroup = group
  viewport.highlight(group)
  selectionInfo.textContent = (mode === 'semantic' ? className(instance.label) : 'Instance ' + instance.label)
    + ' · ' + counts.format(count) + ' points'
  if (mode === 'semantic') {
    for (const button of classList.querySelectorAll<HTMLButtonElement>('button[data-group]')) {
      button.setAttribute('aria-current', String(Number(button.dataset.group) === group))
    }
  }
  if (mode === 'instances' && instanceFocus() && group !== focusTarget) setFocus(focusMode, group)
  if (mode === 'instances') {
    updateNeighbours()
  }
  if (reviewProgress) {
    if (reviewProgress.current !== instance.label) sessionChanged()
    reviewProgress.current = instance.label
    renderReview()
  }
  renderUi()
}

/** Switches between the view and the Lasso, Brush, Segment and Wand tools. The selection stays either way. */
function setTool(tool: 'view' | 'lasso' | 'brush' | 'segment' | 'wand') {
  const current = lassoTool() ? 'lasso' : brushTool() ? 'brush' : segmentTool() ? 'segment' : wandTool() ? 'wand' : 'view'
  if (tool === current) return
  if (tool !== 'view') {
    cancelMove()
    cancelTreeSplit()
    pickRequest++
  }
  wandOn = tool === 'wand'
  lasso.setTool(tool === 'lasso')
  brush.setTool(tool === 'brush')
  segmenter?.setTool(tool === 'segment')
  // The Segment tool and the Wand click like the view: the left button still rotates.
  viewport.setLassoTool(tool === 'lasso' || tool === 'brush')
  renderUi()
}

/**
 * A click with the Wand: selects every point with the label of the point clicked, the
 * class in Semantic mode or the instance in Instances mode. Shift adds it to the
 * selection, Ctrl takes it out. Like the lasso it keeps to what can be selected: the
 * points in the area that aren't hidden.
 */
async function wandClick(x: number, y: number, event: PointerEvent) {
  const edits = activeEdits
  const field = activeField
  if (!cloud || opening || pending()) return
  if (!edits || field === undefined) return void notify('Choose a field to edit first: the Wand selects by its labels.')
  const op = operationFor(event)
  const serial = ++pickRequest
  const start = Date.now()
  try {
    // Picked like a click in the view, so a click between the points of a tree still takes the tree.
    const point = await trackPick(viewport.pickNear(x, y, CLICK_RADIUS, candidate => edits.groups[candidate] !== 0))
    if (serial !== pickRequest || !wandTool() || edits !== activeEdits) return
    const what = mode === 'semantic' ? 'class' : 'instance'
    if (point === undefined) return void notify('Click on a point.')
    const group = edits.groups[point]
    const label = group ? edits.instances.get(group)?.label : undefined
    if (label === undefined) return void notify('This point has no ' + what + '.')
    if (viewport.isProtected(point)) return void notify('Instance ' + label + ' is reviewed and was left out of the selection.')
    const previous = selectionNow()
    lastWand = applyWand(edits, field, point, op, previous, start) && op === 'replace' ? { edits, field, point, result: selectionNow() } : undefined
    renderUi()
  } catch (error) {
    if (serial === pickRequest) report(error)
  }
}

/**
 * Selects by the Wand from a point: its whole label or the part connected to it, as Takes says,
 * combined with `previous` by `op`. Returns whether it selected anything.
 */
function applyWand(edits: InstanceEdits, field: number, point: number, op: SelectionOp, previous: Uint32Array, start: number) {
  const group = edits.groups[point]
  const label = edits.instances.get(group)!.label
  const gap = wandGap()
  let taken: Uint32Array
  if (gap !== undefined && viewport.positions) {
    taken = connectedPart(viewport.positions, edits.groups, point, gap, candidate => viewport.canSelect(candidate))
    if (!taken.length) return void notify('This point can’t be selected.')
    // Say how much of the label the part is: in a dense class, "connected" can be nearly all of it.
    let selectable = 0
    for (let index = 0; index < edits.groups.length; index++) {
      if (edits.groups[index] === group && viewport.canSelect(index)) selectable++
    }
    const share = selectable ? taken.length / selectable : 1
    const whose = mode === 'semantic' ? className(label) : 'instance ' + label
    toasts.show('Connected part: ' + counts.format(taken.length) + ' of ' + counts.format(selectable) + ' points of ' + whose
      + (share >= 0.95 && taken.length < selectable ? ' (nearly all; a smaller gap takes less)' : share < 1 ? ' (' + Math.max(1, Math.round(share * 100)) + ' %)' : ' (all of it)'),
      { kind: 'wand-part' })
  } else {
    const points = new Uint32Array(edits.count(group))
    let count = 0
    for (let index = 0; index < edits.groups.length; index++) {
      if (edits.groups[index] === group && viewport.canSelect(index)) points[count++] = index
    }
    taken = points.subarray(0, count)
  }
  const next = op === 'replace' ? taken : op === 'add' ? union(previous, taken) : without(previous, taken)
  showLassoCount(viewport.setSelection(next))
  const name = (gap === undefined ? '' : 'part of ') + (mode === 'semantic' ? className(label) : 'instance ' + label)
  recordSelection(previous, (op === 'add' ? 'Added ' : op === 'subtract' ? 'Removed ' : 'Selected ') + name,
    { kind: 'instance', field, label: String(label), ...(gap === undefined ? {} : { gap, seed: point }), mode: op, start, view: viewport.stepView(), context: selectionContext() })
  return true
}

/**
 * After Takes changes, a selection that is still the last Wand click's is taken again with the
 * new setting, so trying gaps needs no new click. Only for a plain click, which replaced the selection.
 */
function retakeWand() {
  const last = lastWand
  if (!last || !wandTool() || last.edits !== activeEdits || last.field !== activeField || opening || pending() || drafting()) return
  if (!sameSelection(selectionNow(), last.result)) return
  if (applyWand(last.edits, last.field, last.point, 'replace', selectionNow(), Date.now())) last.result = selectionNow()
}

/** The gap the Wand's connected part may bridge, in metres, or undefined when the Wand takes the whole label. */
function wandGap() {
  const gap = Number(wandReach.value)
  return wandReach.value !== 'all' && gap > 0 ? gap : undefined
}

function readWandReach() {
  try {
    const value = localStorage.getItem(WAND_REACH)
    if (value && [...wandReach.options].some(option => option.value === value)) return value
  } catch {
    // The Wand then takes the whole label, as before the connected mode existed.
  }
  return 'all'
}

function setWandReach(value: string) {
  wandReach.value = value
  try {
    localStorage.setItem(WAND_REACH, value)
  } catch {
    // Remembered for this page only.
  }
  retakeWand()
  renderUi()
}

/** Switches the Wand between the whole label and its connected part, with the gap used last. */
function toggleWandReach() {
  let connected = '0.3'
  try {
    connected = localStorage.getItem(WAND_REACH + '-gap') ?? connected
  } catch {
    // The default gap then.
  }
  if (wandGap() !== undefined) {
    try {
      localStorage.setItem(WAND_REACH + '-gap', wandReach.value)
    } catch {
      // Not remembered.
    }
    setWandReach('all')
  } else {
    setWandReach(connected)
  }
  notify(wandGap() === undefined ? 'The Wand takes the whole ' + (mode === 'semantic' ? 'class.' : 'instance.')
    : 'The Wand takes the part connected to the point clicked, across gaps up to ' + wandGap() + ' m.')
}

/**
 * Turns the Segment tool on or off. It only turns on while SNAP is ready; otherwise this says
 * why and asks the server again, so a service that came up meanwhile turns on with the next try.
 */
async function toggleSegment() {
  if (!segmenter) return
  if (segmentTool()) return setTool('view')
  const { service, serviceError } = segmenter.state.get()
  if (service === 'ready') return setTool('segment')
  // Off is known already: say so right away, since asking can take seconds while nothing answers.
  if (service === 'off') {
    warn(serviceError ?? 'Segment is off.')
    void segmenter.checkService()
    return
  }
  const status = await segmenter.checkService()
  if (status?.state === 'ready') setTool('segment')
  else if (status?.state === 'off') warn(status.error ?? 'Segment is off.')
  else if (status?.state === 'starting') notify('Segment: SNAP is starting, ready in a few seconds.')
  else warn('The local server does not answer.')
}

/** A click in the Segment tool: a point on the object, picked a little generously. */
async function segmentClick(x: number, y: number, event: PointerEvent) {
  if (!cloud || opening || pending() || !segmenter) return
  const point = await viewport.pickNear(x, y)
  if (!segmentTool()) return
  if (point === undefined) {
    notify('Click on a point of the object.')
    return
  }
  void segmenter.click(point, operationFor(event))
}

/** Sets how far the Lasso and Brush tools reach. */
function setFarLimit(limit: number | undefined) {
  farLimit = limit
  viewport.setFarLimit(limit)
  renderFarLimit()
}

/** Shows the depth limit on its slider, whose range follows the camera. */
function renderFarLimit() {
  if (farLimitControl.hidden) return
  farLimitSlider.value = String(farSliderPosition(farLimit, viewport.farRange()))
  farLimitValue.value = formatFarLimit(farLimit)
}

/** Alt+scroll in the Lasso and Brush tools moves the depth limit: up brings it closer. */
function farLimitWheel(event: WheelEvent) {
  if (!event.altKey || event.ctrlKey || event.metaKey || (!lassoTool() && !brushTool()) || !cloud) return
  event.preventDefault()
  event.stopPropagation()
  farLimitScrolled = true
  const delta = event.deltaY || event.deltaX
  const pixels = delta * (event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 40 : event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? 800 : 1)
  setFarLimit(scrollFarLimit(farLimit, pixels, viewport.farRange()))
}

function showLassoCount(count: number) {
  selection.set({ count })
}

/** Cancels a polygon in progress and clears the selection. */
function clearLasso() {
  cancelMove()
  lasso.cancelDraft()
  segmenter?.forget()
  showLassoCount(viewport.clearLasso())
  tracker.clear()
}

function clearSelection(label = '') {
  activeGroup = 0
  clearLasso()
  if (mode === 'instances' && instanceFocus()) setFocus('normal')
  updateNeighbours()
  viewport.highlight(0)
  selectionInfo.textContent = label
  for (const button of classList.querySelectorAll<HTMLButtonElement>('button[aria-current="true"]')) {
    button.setAttribute('aria-current', 'false')
  }
  if (reviewProgress) renderReview()
  renderUi()
}

/**
 * Uploads the LAS, LAZ, or project file among `files`. A JSON file with it is its
 * `*.labels.json`: which model made its labels, or that none did.
 */
function openFiles(files: readonly File[]) {
  const json = (file: File) => /\.json$/i.test(file.name)
  const cloudFile = files.find(file => !json(file))
  const labels = files.find(json)
  if (!cloudFile) {
    warn('Open a LAS or LAZ file together with its labels file.')
    return
  }
  void openFile(cloudFile, labels)
}

function openFile(file: File, labels?: File) {
  return loadCloud('Opening ' + file.name + '…', async () => {
    const form = new FormData()
    form.set('file', file)
    if (labels) form.set('labels', labels)
    const response = await request('/api/plots', { method: 'POST', body: form })
    return response.json()
  })
}

function openPlot(id: string, note?: string, error = true) {
  return loadCloud('Opening the plot…', async () => (await request('/api/plots/' + id)).json(), note, error)
}

/** Opens a library file (creating its workspace on first use) or another workspace. */
function openEntry(entry: PlotEntry) {
  if (!entry.library) return openPlot(entry.key)
  if (entry.workspace && entry.workspace.id === cloud?.id) return
  return loadCloud('Opening ' + entry.name + (entry.workspace ? '…' : ' for the first time…'), async () => {
    const response = await request('/api/library/open', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: entry.key }),
    })
    return response.json()
  })
}

/** Opens the plot used last in this browser, else the server's default plot, else the plot list. */
async function openStartPlot() {
  try {
    const list = await refreshPlots()
    let remembered: string | null = null
    try {
      remembered = localStorage.getItem(LAST_PLOT)
    } catch {
      // Storage can be blocked. Fall back to the default plot.
    }
    const ids = new Set(list.entries.flatMap(entry => entry.workspace ? [entry.workspace.id] : []))
    const id = remembered && ids.has(remembered) ? remembered : list.defaultPlot
    if (id) await openPlot(id)
    // On a first start the start screen offers the tutorial, so leave it in view.
    else if (!tutorialEntry()) showPlotBrowser()
  } catch (error) {
    report(error)
  }
}

async function refreshPlots(rescan = false): Promise<PlotList> {
  const list: PlotList = await (await request('/api/plots' + (rescan ? '?rescan=true' : ''))).json()
  plotList = list
  showPlotName()
  element('start-tutorial').hidden = !tutorialEntry()
  return list
}

/** The library file with a tutorial next to it, which the start screen and Ctrl+K offer. */
function tutorialEntry() {
  return plotList?.entries.find(entry => entry.tutorial)
}

/** Opens the tutorial plot, where it left off, and shows its checklist. */
async function startTutorial() {
  const entry = tutorialEntry()
  if (!entry) return
  await openEntry(entry)
  if (tutorial.active) tutorial.show()
}

/** The plot entry of the plot in the view. */
function currentEntry() {
  return cloud && plotList?.entries.find(entry => entry.workspace?.id === cloud!.id)
}

function showPlotName() {
  const entry = currentEntry()
  const name = element('plot-name')
  name.textContent = entry ? entry.name : cloud?.name ?? 'Choose a plot'
  element('plot-collection').textContent = entry ? entry.collection : ''
  plotButton.title = (entry ? entry.collection + ' / ' + entry.name + '. ' : '') + 'Open another plot (Ctrl+O)'
}

function showPlotBrowser() {
  if (opening || document.querySelector('dialog[open]')) return
  closeMenu()
  openPlotBrowser({
    load: async rescan => refreshPlots(rescan),
    current: () => cloud?.id,
    open: entry => void openEntry(entry),
    remove: removeEntry,
    addFiles: () => input.click(),
    editFolders: folders => openFolderEditor(folders, saveLibraryFolders),
    error: report,
  })
}

async function saveLibraryFolders(folders: string[]) {
  await request('/api/library/folders', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ folders }),
  })
}

async function editLibraryFolders() {
  closeMenu()
  try {
    const list = await refreshPlots()
    if (await openFolderEditor(list.folders, saveLibraryFolders)) showPlotBrowser()
  } catch (error) {
    report(error)
  }
}

/** Removes a plot's workspace: its edits, review progress and class lists. Library files stay. */
async function removeEntry(entry: PlotEntry) {
  const workspace = entry.workspace
  if (!workspace || workspace.id === cloud?.id) return false
  const others = plotList?.entries.filter(other => other !== entry && other.workspace?.id === workspace.id) ?? []
  const shared = others.length ? ' It is shared with ' + others.map(other => other.collection + ' / ' + other.name).join(', ') + '.' : ''
  const question = entry.library
    ? 'Remove your work on ' + entry.name + '? Its edits, review progress and class lists are deleted. '
      + 'The file stays in the library and opens fresh next time.' + shared
    : 'Delete ' + entry.name + ' with its edits? It is not in a library folder, so it disappears from the list.'
  if (!confirm(question)) return false
  await request('/api/plots/' + workspace.id, { method: 'DELETE' })
  notify((entry.library ? 'Removed your work on ' : 'Deleted ') + entry.name + '.')
  return true
}

function fillColorOptions(dataset: Cloud) {
  color.replaceChildren(new Option('Edited labels', 'labels'), new Option('Solid grey', 'grey'))
  if (dataset.hasRgb) color.add(new Option('RGB', 'rgb'))
  for (const field of dataset.fields) color.add(new Option(field.name, String(field.id)))
}

async function loadCloud(message: string, getDataset: () => Promise<Cloud | undefined>, note?: string, noteIsError = true) {
  if (opening) return
  const start = performance.now()
  let loaded = false
  opening = true
  closeMenu()
  cancelMove()
  setTool('view')
  pickRequest++
  renderUi()
  status(message)
  try {
    // Store the last changes to the current plot before opening another one.
    await editQueue.flush()
    await Promise.all([autosaver.flush(), areaSaver.flush(), cameraSaver.flush()])
    if (cloud && (editQueue.unsaved || autosaver.unsaved || areaSaver.unsaved)
      && !await askConfirm('The latest changes to ' + cloud.name + ' are not saved yet. Open the other plot anyway?', 'Open anyway', true)) {
      status()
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
    const [positions, colors, area] = await Promise.all([
      buffer(url + '/positions', dataset.pointCount * 12),
      colorUrl ? buffer(colorUrl, dataset.pointCount * 3) : undefined,
      dataset.areaPoints ? buffer(url + '/area').catch(() => null) : undefined,
    ])
    colorRequest++
    groupRequest++
    viewport.showLabels(false)
    segmenter?.reset()
    viewport.setCloud(new Float32Array(positions), dataset.bounds, colors && new Uint8Array(colors))
    if (dataset.camera) viewport.setCameraView(dataset.camera)
    // A distance from one plot rarely suits another, nor do heights. The viewport drops its slice with the cloud.
    setFarLimit(undefined)
    heightRange = heightRangeOf(viewport.positions!)
    heightSlice = undefined
    groundSearch?.controller.abort()
    groundSearch = groundHeights = groundSlice = undefined
    window.clearTimeout(heightReplay)
    heightReplay = undefined
    if (cloud?.id !== dataset.id) hiddenClasses.clear()
    cloud = dataset
    compactable = dataset.compactable
    // SNAP prepares the plot in the background, so the Segment tool's clicks are quick.
    void segmenter?.prepare()
    for (const saver of [autosaver, areaSaver, cameraSaver]) saver.reset()
    editQueue.reset(url + '/edits', dataset.editSeq)
    plotTabs.show(dataset.id)
    toasts.clear()
    try {
      localStorage.setItem(LAST_PLOT, dataset.id)
    } catch {
      // Storage can be blocked. The server's default plot opens next time.
    }
    activeField = undefined
    activeEdits = undefined
    fieldLabels.clear()
    editings.clear()
    for (const info of dataset.history) editingFor(info.field).reset(info)
    noField.reset()
    editing = noField
    commitMessage.value = ''
    reviewByField.clear()
    classLists.clear()
    hiddenPoints = undefined
    scope = undefined
    extending = false
    cutting = false
    areaHistory.reset()
    savedAreas = dataset.areas
    areaOrigins = new WeakMap()
    lastArea = undefined
    coverage = undefined
    showingLeft = false
    leftPoints = undefined
    contextShown = false
    viewport.setContextSelectable(false)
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
    fillColorOptions(dataset)
    baseColors = loadedColors = intensity ? String(intensity.id) : dataset.hasRgb ? 'rgb' : 'grey'
    color.value = baseColors
    scale.value = 'gradient'
    scale.hidden = true
    preferLabels = true
    const savedField = dataset.fields.find(field => field.id === session?.selectedInstanceField)
    const preferredMode = session?.mode
      ?? (session ? savedField && isClassField(savedField) ? 'semantic' : 'instances'
        : dataset.fields.some(isClassField) ? 'semantic' : 'instances')
    modeFields.clear()
    classCatalog = []
    classList.replaceChildren()
    configureMode(preferredMode, session ? savedField ? String(savedField.id) : '' : undefined)
    element('point-count').textContent = counts.format(dataset.pointCount) + ' points'
    element('empty').hidden = true
    clearSelection()
    restoreArea(area)
    status(note ?? (dataset.resumed ? 'Opened your earlier work on ' + dataset.name
      + '. Use ⋯ → Discard all edits to start from the original file.' : ''), !!note && noteIsError)
    loaded = true
    requestAnimationFrame(() => performance.measure('cloud-open-to-first-view', { start, end: performance.now() }))
  } catch (error) {
    report(error)
  } finally {
    opening = false
    renderUi()
  }
  if (loaded) void refreshPlots().catch(report)
  if (loaded && cloud) void loadTutorial(cloud)
  if (loaded && instanceField.value) await updateInstanceField(true)
}

/** Opens the checklist for a tutorial plot and loads the labels its checks read. */
async function loadTutorial(dataset: Cloud) {
  const data = parseTutorial(dataset.tutorial, dataset.pointCount)
  tutorial.open(data, dataset.fingerprint)
  if (!data) return
  // The drawer stays open across sessions; one already open counts as opened.
  if (!historyDrawer.hidden) tutorial.event('history')
  const classField = dataset.fields.find(field => field.name === data.fields.class)
  const instanceFieldInfo = dataset.fields.find(field => field.name === data.fields.instance)
  if (!classField || !instanceFieldInfo) return
  try {
    const [classes, instances] = await Promise.all([loadField(dataset, classField.id), loadField(dataset, instanceFieldInfo.id)])
    if (cloud !== dataset) return
    const classHistory = editingFor(classField.id)
    tutorial.setLabels({
      classOf: point => classes.edits.instances.get(classes.edits.groups[point])?.label,
      instanceOf: point => instances.edits.groups[point],
      className: label => dataset.classNames[classField.name]?.[label],
      hasDraftClassChanges: ([start, end]) => {
        if (!classHistory.changesLabels) return false
        const points = classHistory.knownChangedPoints()
        return !points || points.some(point => point >= start && point < end)
      },
      instancesToReview: () => {
        const reviewed = reviewByField.get(instanceFieldInfo.id)?.reviewed
        const groups = new Set(instances.edits.groups)
        groups.delete(0)
        let remaining = 0
        for (const group of groups) {
          const label = instances.edits.instances.get(group)?.label
          if (label === undefined || !reviewed?.has(label)) remaining++
        }
        return remaining
      },
    })
    if (classHistory.changesLabels && !classHistory.knownChangedPoints()) {
      await classHistory.changedPoints()
      if (cloud === dataset) tutorial.update(false)
    }
  } catch (error) {
    if (cloud === dataset) warn('Could not load the labels for the tutorial: ' + (error instanceof Error ? error.message : error))
  }
}

/** Isolates the area the server kept for the plot being opened, if it fits. */
function restoreArea(ranges: ArrayBuffer | null | undefined) {
  if (ranges === undefined || !cloud) return
  try {
    if (!ranges) throw Error('The saved area could not be downloaded.')
    const points = decodeRanges(ranges, cloud.pointCount)
    if (!points.length) throw Error('The server returned an empty area.')
    setScope(points)
  } catch {
    warn('Could not restore the area. You are viewing the whole plot.')
    return
  }
  void findAreaOrigin(cloud, scope!.points)
}

/** Names a restored area after the saved area with the same points, if there is one. */
async function findAreaOrigin(dataset: Cloud, points: Uint32Array) {
  for (const area of savedAreas.filter(entry => entry.points === points.length)) {
    try {
      const saved = decodeRanges(await buffer(cloudUrl(dataset) + '/areas/' + area.id), dataset.pointCount)
      if (cloud !== dataset || scope?.points !== points) return
      if (sameSelection(saved, points)) {
        areaOrigins.set(points, { id: area.id, points })
        renderUi()
        return
      }
    } catch {
      // Without a match the area simply shows without a name.
    }
  }
}

/** Switches C between the label colors and the other coloring last chosen. */
function toggleColors() {
  const labels = color.value !== 'labels' && !color.querySelector<HTMLOptionElement>('option[value="labels"]')?.disabled
  color.value = labels ? 'labels' : baseColors
  preferLabels = labels
  const field = cloud?.fields.find(field => String(field.id) === color.value)
  if (field) scale.value = field.categorical ? 'categories' : 'gradient'
  void updateColors()
}

async function updateColors() {
  const dataset = cloud
  if (!dataset || opening) return
  const serial = ++colorRequest
  const choice = color.value
  const field = dataset.fields.find(field => String(field.id) === choice)
  scale.hidden = !field
  const categorical = !!field && scale.value === 'categories'
  // The edited field in categories is what the label colors show, and they follow edits right away.
  if (choice === 'labels' || showsLabels()) {
    viewport.showLabels(showsLabels())
    status()
    return
  }
  viewport.showLabels(false)
  baseColors = choice
  const key = choice + (field ? ':' + scale.value : '')
  if (key === loadedColors) {
    status()
    return
  }
  if (choice === 'grey') {
    loadedColors = key
    viewport.setColors()
    status()
    return
  }
  status('Loading colors…')
  try {
    // Categorical colors come from the server's labels, which must include the latest edits.
    if (categorical) await editQueue.flush()
    const url = cloudUrl(dataset)
    const endpoint = choice === 'rgb' ? url + '/rgb' : url + '/fields/' + choice + '/colors?categorical=' + categorical
    const bytes = await buffer(endpoint, dataset.pointCount * 3)
    if (serial !== colorRequest) return
    loadedColors = key
    viewport.setColors(new Uint8Array(bytes))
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
  useEditing(noField)
  pair = undefined
  instanceBoxes = undefined
  focusMode = 'normal'
  focusTarget = 0
  neighbours = []
  neighbourCache = undefined
  renderNeighbours()
  updateVisibility()
  element('visible-classes').hidden = true
  viewport.showLabels(false)
  resetReview()
  classCatalog = []
  classList.replaceChildren()
  const labelsOption = color.querySelector<HTMLOptionElement>('option[value="labels"]')
  if (labelsOption) labelsOption.disabled = true
  const field = instanceField.value
  clearSelection()
  if (!field) {
    if (color.value === 'labels') {
      color.value = baseColors
      void updateColors()
    }
    status()
    return
  }
  const note = keepStatus ? element('status').textContent ?? '' : ''
  const noteIsError = element('status').dataset.error === 'true'
  status(semantic ? 'Loading classes…' : 'Indexing instances…')
  try {
    const { edits, table } = await loadField(dataset, Number(field))
    if (serial !== groupRequest) return
    activeField = Number(field)
    activeEdits = edits
    // Labels loaded again, as after Discard all edits or a reload, start the checks afresh.
    editRevision++
    viewport.setGroups(edits.groups)
    useEditing(editingFor(activeField))
    if (semantic) {
      classCatalog = table.labels.sort((a, b) => a.label.localeCompare(b.label, undefined, { numeric: true }))
      resolveActiveClasses()
      renderClasses(edits)
    }
    if (labelsOption) labelsOption.disabled = false
    if (preferLabels) color.value = 'labels'
    refreshLabelColors()
    if (!semantic) openReview(reviewByField.get(activeField))
    await updateColors()
    await loadPair(dataset, serial)
    if (serial === groupRequest) updateVisibility()
    if (serial !== groupRequest) return
    renderUi()
    if (!opening) status(note, noteIsError)
  } catch (error) {
    if (serial !== groupRequest) return
    instanceField.value = ''
    if (!opening) report(error)
  }
}

/**
 * The labels of a field, loaded from the server the first time and then kept in
 * `fieldLabels`, where edits, undo, and redo keep them current. The label table
 * comes from the server every time, for the current counts.
 */
async function loadField(dataset: Cloud, field: number) {
  const url = cloudUrl(dataset) + '/fields/' + field
  const [groups, table] = await Promise.all([
    fieldLabels.has(field) ? undefined : buffer(url + '/groups', dataset.pointCount * 4),
    request(url + '/labels').then(response => response.json() as Promise<LabelTable>),
  ])
  if (cloud !== dataset) throw Error('Another plot was opened.')
  // Another request may have loaded the field in the meantime; keep the one in use.
  let edits = fieldLabels.get(field)
  if (!edits) fieldLabels.set(field, edits = new InstanceEdits(new Uint32Array(groups!)))
  for (const { group, label, color } of table.labels) {
    if (!edits.instances.has(group)) edits.instances.set(group, { label, color })
  }
  return { edits, table }
}

/** Loads the class field paired with the instance field, to hide classes in Instances mode. */
async function loadPair(dataset: Cloud, serial: number) {
  if (mode !== 'instances') return
  const id = pairFieldId()
  if (id === undefined || !dataset.fields.some(field => field.id === id)) return
  try {
    const { edits, table } = await loadField(dataset, id)
    if (serial !== groupRequest || cloud !== dataset) return
    // The same groups as the field's labels, so undo and redo keep them current.
    pair = { id, groups: edits.groups, labels: table.labels }
    renderClassToggles()
    renderOrphans()
    if (reviewProgress) renderReview()
    if (hiddenSet()?.size) updateVisibility()
  } catch (error) {
    if (serial === groupRequest) warn('Could not load the classes for hiding: '
      + (error instanceof Error ? error.message : error))
  }
}

/** How far from a click, in CSS pixels, a point can be and still be the one clicked. */
const CLICK_RADIUS = 16

async function selectPoint(x: number, y: number) {
  const dataset = cloud
  const field = activeField
  const edits = activeEdits
  if (!dataset || !edits || field === undefined || opening || pending()) return
  const serial = ++pickRequest
  const start = performance.now()
  try {
    // Picked like the orbit pivot, so a click between the points of a tree still takes the tree.
    const point = await trackPick(viewport.pickNear(x, y, CLICK_RADIUS, candidate => edits.groups[candidate] !== 0))
    if (serial !== pickRequest) return
    const group = point === undefined ? 0 : edits.groups[point]
    if (point === undefined || !group) {
      const missed = point === undefined ? '' : 'This point has no ' + (mode === 'semantic' ? 'class' : 'instance') + '.'
      if (moveSelection) notify('Click a point that belongs to an instance.')
      else if (mode === 'instances' && reviewProgress && activeGroup) {
        // While reviewing, a click that misses, as one easily does while turning the view, keeps
        // the instance in focus and only drops the selection. Esc leaves the instance.
        if (selectedCount() > 0) clearSelectionStep()
        if (missed) notify(missed)
      } else clearSelection(missed)
      return
    }
    if (!edits.instances.has(group)) throw Error('This point has a label the viewer does not know. Reload the plot.')
    if (moveSelection) return finishMove(group)
    if (activeGroup !== group) clearSelectionStep()
    showInstance(edits, group)
    if (mode === 'instances') tutorial.event('instance-selected')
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

/**
 * Escape steps back one level: menu, polygon, pending move, lasso tool, selection, selected instance,
 * and last an open transaction that changed no labels. Brush strokes add up, so in the Brush tool
 * Escape clears the selection before it leaves the tool.
 */
function stepBack() {
  if (!menu.hidden) closeMenu()
  else if (!areasMenu.hidden) closeAreasMenu()
  else if (openShadingPanel()) setShadingPanel(undefined)
  else if (!heightPanel.hidden) closeHeightPanel()
  else if (drafting()) lasso.cancelDraft()
  else if (treeSplit) cancelTreeSplit()
  else if (moveSelection) cancelMove()
  else if (segmenting()) segmenter!.cancel()
  else if (extending) toggleExtend()
  else if (cutting) toggleCut()
  else if (brushTool() && selectedCount() > 0) clearSelectionStep()
  else if (lassoTool() || brushTool() || segmentTool() || wandTool()) setTool('view')
  else if (selectedCount() > 0) clearSelectionStep()
  else if (focusMode !== 'normal') setFocus('normal')
  else if (hiddenPoints) showHiddenPoints()
  else if (activeGroup) clearSelection()
  else if (idleTransaction()) void commitTransaction()
}

/** Whether Escape, with a selection, leaves the tool rather than clearing the selection (see stepBack). */
function escLeavesTool() {
  return lassoTool() || segmentTool() || wandTool()
}

/** An open transaction whose applied steps changed no labels, which Escape closes. */
function idleTransaction() {
  return !!editing.transaction && !editing.changesLabels && !pending()
}

/** The bar at the top of the view while a transaction is open. */
function renderTransaction() {
  const open = editing.transaction
  transactionBar.hidden = !open || !cloud || opening
  if (!open || transactionBar.hidden) return
  const net = editing.changesLabels ? editing.netPoints() : 0
  // After a reload, the changes of earlier steps come from the server first.
  if (net === undefined) editing.loadSummary()
  // Only the steps that change labels are counted: selections are steps too, which Undo takes
  // back, but counted they read as edits ("3 steps" for one fix).
  const edits = open.steps.filter(step => step.kind === 'edit').length
  const applied = open.steps.slice(0, open.cursor).filter(step => step.kind === 'edit').length
  const noun = edits === 1 ? ' change' : ' changes'
  const parts = edits ? [applied === edits ? edits + noun : applied + ' of ' + edits + noun] : []
  if (net !== undefined) parts.push(net ? counts.format(net) + (net === 1 ? ' point changed' : ' points changed') : edits ? 'no label changes' : 'no labels changed yet')
  // The highlight's colors need a word: changed points keep their new class color, the rest turns grey.
  if (showingChanges && net) parts.push('shown in their new colors')
  const summary = element('transaction-summary')
  summary.textContent = parts.join(' · ')
  summary.title = 'Selections are steps of the edit too: Ctrl+Z takes them back, but only changes to labels are counted here.'
  element('show-changes').setAttribute('aria-pressed', String(showingChanges))
  commitMessage.placeholder = editing.changesLabels ? editing.autoMessage() : 'Commit message'
  const busy = pending()
  const commit = element<HTMLButtonElement>('commit')
  commit.disabled = busy
  // Until a step changes labels there is nothing to commit, and a commit would only drop the selection.
  const empty = !editing.changesLabels
  commit.setAttribute('aria-disabled', String(empty))
  commit.title = empty ? NOTHING_TO_COMMIT : COMMIT_TITLE
  element<HTMLButtonElement>('discard-transaction').disabled = busy
}

const COMMIT_TITLE = 'Commit the steps as one change (Ctrl+Enter). Shift with an edit\u2019s key commits at once.'
const NOTHING_TO_COMMIT = 'Nothing to commit yet: no labels changed. Give the selection a label first, with a class key or Move to\u2026; Esc closes the edit.'

/**
 * Commit from the button, Enter in the message or Ctrl+Enter. An edit whose steps changed no labels
 * holds only selections: it stays open with its selection, and the bar says what to do instead.
 */
function commitByUser() {
  if (editing.transaction && !editing.changesLabels && !pending()) {
    notify(NOTHING_TO_COMMIT)
    return
  }
  void commitTransaction()
}

function readHistoryOpen() {
  try {
    return localStorage.getItem(HISTORY_OPEN) === 'true'
  } catch {
    return false
  }
}

/** Opens or closes the history drawer, and remembers it in this browser. */
function toggleHistory(show = historyDrawer.hidden) {
  historyDrawer.hidden = !show
  viewportContainer.classList.toggle('history-open', show)
  historyButton.setAttribute('aria-pressed', String(show))
  historyShown = ''
  if (show) tutorial.event('history')
  try {
    localStorage.setItem(HISTORY_OPEN, String(show))
  } catch {
    // Storage can be blocked; the drawer then starts closed next time.
  }
  renderHistory()
}

const times = new Intl.DateTimeFormat(undefined, { dateStyle: 'short', timeStyle: 'short' })

/**
 * Lists the open transaction's steps and the commits, newest first. A click on a row
 * moves there; rows that redo would apply again are dimmed.
 */
function renderHistory() {
  if (historyDrawer.hidden) return
  const open = editing.transaction
  const busy = pending() || opening || !cloud
  const key = [cloud?.id, editing.field, editing.revision, busy].join(':')
  if (key === historyShown) return
  historyShown = key
  const name = cloud?.fields.find(field => field.id === editing.field)?.name
  historyDrawer.querySelector('h2')!.textContent = name ? 'History · ' + name : 'History'
  const rows: HTMLElement[] = []
  const heading = (text: string) => Object.assign(document.createElement('li'), { className: 'history-heading', textContent: text })
  const row = (list: 'step' | 'commit', position: number, current: number, message: string, detail: string, disabled: boolean, name?: string) => {
    const item = document.createElement('li')
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'history-row'
    button.dataset.list = list
    button.dataset.position = String(position)
    button.dataset.state = position > current ? 'undone' : position === current ? 'current' : 'applied'
    button.disabled = disabled
    if (position === current) button.setAttribute('aria-current', 'true')
    const text = Object.assign(document.createElement('span'), { className: 'history-message', textContent: message })
    if (name) button.append(Object.assign(document.createElement('span'), { className: 'history-name', textContent: name }))
    button.append(text)
    if (detail) button.append(Object.assign(document.createElement('span'), { className: 'muted', textContent: detail }))
    button.title = position === current ? 'You are here' : 'Go to this point'
    item.append(button)
    return item
  }
  if (open) {
    rows.push(heading('Open edit'))
    for (let index = open.steps.length - 1; index >= 0; index--) {
      const step = open.steps[index]
      const detail = step.kind === 'edit' ? counts.format(step.points) + ' points' : ''
      rows.push(row('step', index + 1, open.cursor, step.message, detail, busy))
    }
    rows.push(row('step', 0, open.cursor, 'Start of the edit', '', busy))
  }
  rows.push(heading(open ? 'Commits · commit or discard the edit to move here' : 'Commits'))
  const { commits, head } = editing.history
  const action = (label: string, kind: 'name' | 'revert', index: number, title: string) => {
    const button = Object.assign(document.createElement('button'), { type: 'button', textContent: label, title })
    button.dataset.commitAction = kind
    button.dataset.index = String(index)
    return button
  }
  for (let index = commits.length - 1; index >= 0; index--) {
    const commit = commits[index]
    const detail = [counts.format(commit.points) + ' points', commit.time ? times.format(commit.time) : ''].filter(Boolean).join(' · ')
    const item = row('commit', index + 1, head, commit.message, detail, busy || !!open, commit.name)
    if (!busy) {
      const actions = Object.assign(document.createElement('span'), { className: 'history-actions' })
      actions.append(action(commit.name ? 'Rename' : 'Name', 'name', index, 'Name this commit as a checkpoint'))
      if (index < head && !open) {
        actions.append(action('Revert', 'revert', index, 'Take back this commit with a new commit; later commits stay'))
      }
      item.append(actions)
    }
    rows.push(item)
  }
  rows.push(row('commit', 0, head, 'Original file', '', busy || !!open))
  historyList.replaceChildren(...rows)
}

/** Moves back or forward, one step or commit at a time, until the history is at `position`. */
async function jumpHistory(list: 'step' | 'commit', position: number) {
  const at = () => list === 'step' ? editing.transaction?.cursor : editing.transaction ? undefined : editing.history.head
  for (;;) {
    const current = at()
    if (current === undefined || current === position) return
    await changeHistory(position < current ? 'undo' : 'redo', true, true)
    if (at() === current) return
  }
}

/** Ctrl+K: every command that can run now, plus classes, instances, colorings, fields, and plots. */
function showShortcuts() {
  if (document.querySelector('dialog[open]')) return
  closeMenu()
  openShortcuts({
    rows: shortcutRows(commands.all()),
    startTutorial: tutorialEntry() ? () => { void startTutorial() } : undefined,
  })
}

function showPalette() {
  if (!cloud || opening) return
  closeMenu()
  const items: PaletteItem[] = commands.available().map(command => ({
    label: command.label!,
    keys: command.keys.map(key => formatChord(key)).join(' / ') || undefined,
    run: () => command.run(),
  }))
  if (!pending()) {
    for (const area of savedAreas) {
      items.push({ section: 'Go to area', label: area.name + ' · ' + counts.format(area.points) + ' points', run: () => void goToSavedArea(area) })
    }
  }
  if (!editing.transaction && !pending()) {
    editing.history.commits.forEach((commit, index) => {
      if (commit.name) items.push({ section: 'Go to checkpoint', label: commit.name, run: () => void jumpHistory('commit', index + 1) })
    })
  }
  const edits = activeEdits
  if (edits && mode === 'semantic') {
    for (const { group, label } of classCatalog) {
      const entry = activeClasses.get(label)
      const name = entry?.name ?? 'Class ' + label
      if (selectedCount() > 0) items.push({ section: 'Assign', label: name, keys: entry?.key, run: () => assignClass(group) })
      items.push({ section: 'Show only', label: name, run: () => toggleClass(label, true) })
    }
  }
  if (edits && mode === 'instances') {
    if (selectedCount() > 0) {
      for (const [index, { group }] of neighbours.entries()) {
        items.push({
          section: 'Move to', label: 'Instance ' + edits.instances.get(group)?.label,
          keys: index < NEIGHBOUR_KEYS ? String(index + 1) : undefined, run: () => moveSelectionTo(group),
        })
      }
    }
    const rows = reviewRows.length ? reviewRows : [...edits.instances]
      .map(([group, instance]) => ({ group, label: instance.label, pointCount: 0 }))
      .sort(compareTreeIds)
    for (const { group, label } of rows) {
      items.push({
        section: 'Go to', label: 'Instance ' + label,
        run: () => {
          if (!activeEdits || !groupCount(activeEdits, group)) return notify('Instance ' + label + ' has no points.')
          frameInstance(group)
          showInstance(activeEdits, group)
        },
      })
    }
  }
  for (const option of color.options) {
    if (option.disabled || option.value === color.value) continue
    items.push({
      section: 'Colors', label: option.textContent ?? option.value,
      run: () => {
        color.value = option.value
        color.dispatchEvent(new Event('change'))
      },
    })
  }
  for (const next of ['semantic', 'instances'] as const) {
    if (next !== mode && !tabs[next].disabled) {
      items.push({ section: 'Mode', label: next === 'semantic' ? 'Semantic' : 'Instances', run: () => switchMode(next) })
    }
  }
  for (const option of instanceField.options) {
    if (!option.value || option.value === instanceField.value) continue
    items.push({
      section: 'Field', label: option.textContent ?? option.value,
      run: () => {
        instanceField.value = option.value
        instanceField.dispatchEvent(new Event('change'))
      },
    })
  }
  for (const entry of plotList?.entries ?? []) {
    if (entry.workspace?.id === cloud.id) continue
    items.push({
      section: 'Open plot',
      label: entry.name + ' — ' + entry.collection + ' · ' + formatPoints(entry.pointCount) + ' pts',
      run: () => void openEntry(entry),
    })
  }
  openPalette(items)
}

function registerCommands() {
  const canEdit = () => !!activeEdits && !opening && !pending() && !brush.active
  const instances = () => canEdit() && mode === 'instances'
  commands.register(
    {
      id: 'back',
      keys: ['Escape'],
      help: { text: 'Step back: cancel the polygon, leave the tool, clear the selection, show hidden points, …' },
      enabled: () => !menu.hidden || !areasMenu.hidden || !!openShadingPanel() || !heightPanel.hidden || drafting() || !!treeSplit || !!moveSelection || lassoTool() || brushTool() || segmentTool() || wandTool() || selectedCount() > 0
        || focusMode !== 'normal' || !!hiddenPoints || extending || cutting || !!activeGroup || idleTransaction(),
      run: stepBack,
    },
    { id: 'palette', keys: ['Mod+k'], help: { text: 'Search all commands' }, whileTyping: true, enabled: () => !!cloud && !opening, run: showPalette },
    { id: 'split-trees', keys: [], label: 'Split into trees… (click a stem of each tree)', enabled: canSplitTrees, run: () => startTreeSplit() },
    { id: 'split-trees-apply', keys: ['Enter'], label: 'Split into trees: apply', enabled: canApplyTreeSplit, run: () => void applyTreeSplit() },
    // While splitting, Backspace never unassigns the selection.
    { id: 'split-trees-remove', keys: ['Backspace'], help: { text: 'Split into trees: remove the last seed' }, enabled: () => !!treeSplit, run: () => removeSeed() },
    { id: 'segment-next', keys: ['Enter'], label: 'Segment: next object', enabled: segmenting, run: () => segmenter!.finish() },
    { id: 'segment-undo', keys: ['Backspace'], label: 'Segment: undo the last click', enabled: segmenting, run: () => void segmenter!.undoClick() },
    { id: 'finish-polygon', keys: ['Enter'], label: 'Finish the polygon', enabled: () => selection.get().corners >= 3, run: () => lasso.finish() },
    { id: 'remove-corner', keys: ['Backspace'], help: { text: 'Lasso: remove the last corner' }, enabled: drafting, run: () => lasso.removeLastCorner() },
    { id: 'mark-reviewed', keys: ['Space'], label: 'Review: done → next instance', enabled: () => !drafting() && !markReviewedButton.disabled, run: markReviewed },
    { id: 'protect-reviewed', keys: [], label: 'Protect reviewed instances on / off', enabled: canToggleProtectReviewed, run: toggleProtectReviewed },
    { id: 'stray-first', keys: [], label: 'Review: list instances with stray parts first, on / off', enabled: () => mode === 'instances' && !!reviewProgress, run: toggleStrayFirst },
    { id: 'review-previous', keys: ['ArrowLeft'], label: 'Review: back', enabled: () => !previousTreeButton.disabled && !!reviewProgress, run: () => stepReview(-1) },
    { id: 'review-next', keys: ['ArrowRight'], label: 'Review: skip', enabled: () => !nextTreeButton.disabled && !!reviewProgress, run: () => stepReview(1) },
    { id: 'undo', keys: ['Mod+z'], label: 'Undo / back', enabled: () => !undoButton.disabled && !brush.active, run: () => void changeHistory('undo') },
    { id: 'redo', keys: ['Mod+y', 'Mod+Shift+z'], label: 'Redo / forward', enabled: () => !redoButton.disabled && !brush.active, run: () => void changeHistory('redo') },
    {
      id: 'commit',
      keys: ['Mod+Enter'],
      label: 'Commit the edit',
      whileTyping: true,
      enabled: () => !!editing.transaction && !!cloud && !opening && !pending() && !brush.active,
      run: commitByUser,
    },
    { id: 'discard-transaction', keys: [], label: 'Discard the open edit…', enabled: () => !!editing.transaction && !pending(), run: () => void discardTransaction() },
    { id: 'history', keys: [], label: 'History: show / hide', enabled: () => !!cloud, run: () => toggleHistory() },
    { id: 'lasso', keys: ['x'], label: 'Lasso tool on / off', enabled: () => !lassoButton.disabled, run: () => setTool(lassoTool() ? 'view' : 'lasso') },
    { id: 'brush', keys: ['b'], label: 'Brush tool on / off', enabled: () => !brushButton.disabled, run: () => setTool(brushTool() ? 'view' : 'brush') },
    { id: 'segment', keys: ['s'], label: 'Segment tool (SNAP) on / off', enabled: () => !segmentButton.disabled, run: () => void toggleSegment() },
    { id: 'wand', keys: ['w'], label: 'Wand on / off: a click selects a class or instance, or its connected part', enabled: () => !wandButton.disabled, run: () => setTool(wandTool() ? 'view' : 'wand') },
    { id: 'wand-reach', keys: [], label: 'Wand: take the whole label / only the connected part', enabled: () => !!cloud, run: toggleWandReach },
    { id: 'brush-smaller', keys: ['[', '-'], label: 'Brush: smaller', repeat: true, enabled: brushTool, run: () => brush.resize(-1) },
    { id: 'brush-larger', keys: [']', '+', '='], label: 'Brush: larger', repeat: true, enabled: brushTool, run: () => brush.resize(1) },
    { id: 'focus', keys: ['i'], label: 'Focus: neighbours → isolated → all', enabled: () => !focusButton.disabled && !drafting(), run: cycleFocus },
    { id: 'hide', keys: ['h'], label: 'Hide the selected points / show hidden points', enabled: () => (selectedCount() > 0 || !!hiddenPoints) && !drafting(), run: () => toggleHidden(false) },
    { id: 'isolate', keys: ['Shift+h'], label: 'Isolate the selection / end the isolation', enabled: () => (selectedCount() > 0 || !!scope || isolatesInstance()) && !drafting() && !pending(), run: toggleIsolation },
    { id: 'select-all', keys: ['Mod+a'], label: 'Select everything in the area', enabled: () => !!cloud && !drafting() && !pending() && !moveSelection, run: selectAll },
    { id: 'select-stray-parts', keys: [], label: 'Select the stray parts of the instance', enabled: canSelectStrayParts, run: selectStrayParts },
    {
      id: 'select-next-stray-part', keys: [], label: 'Select the next stray part of the instance alone',
      enabled: () => canSelectStrayParts() && (strayCache?.result?.count ?? 0) >= 2, run: selectNextStrayPart,
    },
    { id: 'select-orphan-points', keys: [], label: 'Select the points with no instance that touch the instance (stem, branches…)', enabled: canSelectOrphans, run: selectOrphans },
    { id: 'select-crown-piece', keys: [], label: 'Select the crown points that stand nearer another instance\'s stem', enabled: canSelectCrown, run: selectCrown },
    { id: 'show-changes', keys: ['d'], label: 'Show the points the edit changes on / off', enabled: () => !!editing.transaction && !drafting(), run: toggleShowChanges },
    { id: 'peek', keys: ['v'], label: 'Peek: hold to see the colors under the selection', enabled: () => selectedCount() > 0 && !peeking, run: () => setPeek(true) },
    { id: 'context', keys: ['g'], label: 'Context: tap to show / hide, hold to show while held', enabled: () => !!scope && !contextHeld, run: pressContext },
    { id: 'extend', keys: ['e'], label: 'Extend the isolated area on / off', enabled: () => (!!scope || extending) && !drafting(), run: toggleExtend },
    { id: 'toggle-area', keys: ['a'], label: 'Switch between the area and the whole plot', enabled: () => (!!scope || !!lastArea) && !drafting() && !pending(), run: toggleArea },
    { id: 'save-area', keys: [], label: 'Save the area under a name…', enabled: () => !!scope && !pending(), run: () => void saveAreaAs() },
    {
      id: 'area-done', keys: [], label: 'Mark the saved area done / not done for the edited field',
      enabled: () => { const origin = currentOrigin(); return !!origin && !origin.changed && !!activeFieldInfo() && !pending() },
      run: () => { const origin = currentOrigin(); if (origin) void toggleDone(origin.area) },
    },
    {
      id: 'area-done-next', keys: ['Shift+a'], label: 'Mark the saved area done and go to the next one',
      enabled: () => { const origin = currentOrigin(); return !!origin && !origin.changed && !!activeFieldInfo() && !pending() && !drafting() },
      run: () => void markDoneAndNext(),
    },
    { id: 'isolate-left', keys: [], label: 'Isolate what’s left: points in no done area', enabled: () => !!cloud && !!activeFieldInfo() && !pending() && !drafting(), run: () => void isolateLeft() },
    { id: 'show-left', keys: [], label: 'Show what’s left: on / off', enabled: () => !!cloud && (!!activeFieldInfo() || showingLeft), run: toggleShowLeft },
    { id: 'cut', keys: ['r'], label: 'Cut the selection away / out of the area; cutting on / off', enabled: () => !!cloud && !drafting() && !pending(), run: cutCommand },
    { id: 'hide-others', keys: [], label: 'Hide everything except the selection', enabled: () => selectedCount() > 0 && !drafting(), run: () => hideSelection(true) },
    { id: 'frame', keys: ['f'], label: 'Frame the selection or instance', enabled: () => !!cloud && !opening && !drafting(), run: frameView },
    { id: 'colors', keys: ['c'], label: 'Switch colors: labels ↔ other', enabled: () => !!cloud && !opening, run: toggleColors },
    {
      id: 'move',
      keys: ['m'],
      label: 'Move to… / merge into…',
      enabled: () => instances() && !drafting() && !treeSplit && (!!moveSelection || selectedCount() > 0 || !!activeGroup),
      run: () => moveSelection ? cancelMove() : selectedCount() > 0 ? startMove() : startMerge(),
    },
    {
      id: 'move-commit',
      keys: ['Shift+m'],
      label: 'Move to… / merge into…, and commit',
      enabled: () => instances() && !drafting() && !treeSplit && !moveSelection && (selectedCount() > 0 || !!activeGroup),
      run: () => selectedCount() > 0 ? startMove(true) : startMerge(true),
    },
    { id: 'split', keys: ['n'], label: 'New instance from the selection', enabled: () => instances() && selectedCount() > 0 && !moveSelection && !drafting(), run: () => void applyTreeEdit('split') },
    { id: 'split-commit', keys: ['Shift+n'], label: 'New instance from the selection, and commit', enabled: () => instances() && selectedCount() > 0 && !moveSelection && !drafting(), run: () => void applyTreeEdit('split', true) },
    {
      id: 'unassign',
      keys: ['Delete', 'Backspace'],
      label: 'Unassign the selected points',
      enabled: () => instances() && selectedCount() > 0 && !moveSelection && !drafting(),
      run: () => void applyTreeEdit('unassign'),
    },
    {
      id: 'unassign-commit',
      keys: ['Shift+Delete', 'Shift+Backspace'],
      label: 'Unassign the selected points, and commit',
      enabled: () => instances() && selectedCount() > 0 && !moveSelection && !drafting(),
      run: () => void applyTreeEdit('unassign', true),
    },
    ...Array.from({ length: NEIGHBOUR_KEYS }, (_, index) => [false, true].map(quick => ({
      id: 'neighbour-' + (index + 1) + (quick ? '-commit' : ''),
      keys: [(quick ? 'Shift+' : '') + (index + 1)],
      help: index ? false as const : {
        keys: (quick ? 'Shift+' : '') + '1 – ' + NEIGHBOUR_KEYS,
        text: 'Instances: move the selection to that neighbour' + (quick ? ', and commit' : ''),
      },
      enabled: () => instances() && !drafting() && !!neighbours[index] && (!!moveSelection || selectedCount() > 0),
      run: () => moveSelection ? finishMove(neighbours[index].group, quick) : moveSelectionTo(neighbours[index].group, quick),
    }))).flat(),
    {
      id: 'suggested-fix', keys: ['t'], label: 'Take the suggested fix for the instance in focus, a step at a time',
      enabled: () => mode === 'instances' && !!activeEdits, run: takeSuggestion,
    },
    ...[false, true].map(quick => ({
      id: 'move-to-focus' + (quick ? '-commit' : ''),
      keys: [(quick ? 'Shift+' : '') + '0'],
      label: 'Move the selection to the instance in focus' + (quick ? ', and commit' : ''),
      enabled: () => instances() && !drafting() && !moveMerges && !!activeEdits?.instances.get(activeGroup)
        && (!!moveSelection || selectedCount() > 0),
      run: () => moveSelection ? finishMove(activeGroup, quick) : moveSelectionTo(activeGroup, quick),
    })),
    { id: 'reset-view', keys: [], label: 'Reset view', enabled: () => !reset.disabled, run: () => reset.click() },
    { id: 'far-limit-off', keys: [], label: 'Depth limit: off', enabled: () => farLimit !== undefined, run: () => setFarLimit(undefined) },
    { id: 'height-slice', keys: [], label: 'Height slice…', enabled: () => !heightButton.disabled, run: () => openHeightPanel(true) },
    { id: 'height-slice-off', keys: [], label: 'Height slice: off', enabled: () => !!heightSlice, run: () => setHeightSlice(undefined) },
    { id: 'edl', keys: [], label: 'Eye-dome lighting (EDL) on / off', enabled: () => !!cloud, run: toggleEdl },
    { id: 'ssao', keys: [], label: 'Ambient occlusion (SSAO) on / off', enabled: () => !!cloud, run: toggleSsao },
    { id: 'points-smaller', keys: [], label: 'Points: smaller', run: () => display.set({ pointSize: stepPointSize(display.get().pointSize, -1) }) },
    { id: 'points-larger', keys: [], label: 'Points: larger', run: () => display.set({ pointSize: stepPointSize(display.get().pointSize, 1) }) },
    { id: 'view-top', keys: [], label: 'View from the top', enabled: () => !!cloud, run: () => viewport.viewFrom('top') },
    { id: 'view-side', keys: [], label: 'View from the side', enabled: () => !!cloud, run: () => viewport.viewFrom('side') },
    { id: 'edit-classes', keys: [], label: 'Edit classes…', enabled: () => !editClassesButton.disabled && mode === 'semantic', run: editClasses },
    { id: 'show-classes', keys: [], label: 'Show all classes', enabled: () => !!hiddenSet()?.size, run: () => setAllClasses(true) },
    { id: 'hide-classes', keys: [], label: 'Hide all classes', enabled: () => !!classSource(), run: () => setAllClasses(false) },
    { id: 'show-hidden', keys: [], label: 'Show hidden points', enabled: () => !!hiddenPoints, run: showHiddenPoints },
    { id: 'clear-selection', keys: [], label: 'Clear the selection', enabled: () => selectedCount() > 0, run: clearSelectionStep },
    { id: 'open-plot', keys: ['Mod+o'], label: 'Open a plot…', whileTyping: true, enabled: () => !plotButton.disabled, run: showPlotBrowser },
    { id: 'open-file', keys: [], label: 'Open file…', enabled: () => !open.disabled, run: () => input.click() },
    { id: 'library-folders', keys: [], label: 'Library folders…', enabled: () => !opening, run: () => void editLibraryFolders() },
    { id: 'save-project', keys: [], label: 'Save project', enabled: () => !saveProjectButton.disabled, run: () => void downloadCloud('project') },
    { id: 'export-laz', keys: [], label: 'Export LAZ', enabled: () => !exportButton.disabled, run: () => void downloadCloud('laz') },
    { id: 'shortcuts', keys: ['?'], label: 'Help: keys and mouse', run: showShortcuts },
    { id: 'start-tutorial', keys: [], label: 'Help: start the tutorial', enabled: () => !!tutorialEntry() && !opening, run: () => { void startTutorial() } },
    { id: 'discard-edits', keys: [], label: 'Discard all edits…', enabled: () => !discardButton.disabled, run: () => void discardEdits() },
    { id: 'compact-log', keys: [], label: 'Compact the edit log…', enabled: () => !compactButton.disabled, run: () => void compactLog() },
    ...['1', '2', '3', '4', '5', '6', '7', '8', '9', '0'].flatMap(key => [false, true].map(quick => ({
      id: 'class-' + key + (quick ? '-commit' : ''),
      keys: [(quick ? 'Shift+' : '') + key],
      help: key !== '1' ? false as const : {
        keys: (quick ? 'Shift+' : '') + '1 – 9, 0',
        text: 'Semantic: give the selection the class with that key' + (quick ? ', and commit' : ''),
      },
      enabled: () => canEdit() && classForKey(key) !== undefined && (!quick || selectedCount() > 0),
      run: () => chooseClass(classForKey(key)!, quick),
    }))),
  )
}
