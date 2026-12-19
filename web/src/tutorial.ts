/**
 * The tutorial: a checklist in the left panel that teaches the tool on the tutorial plot
 * (`tutorial/build_scene.py`). The plot's `<name>.tutorial.json` gives each part of the
 * scene as a range of point indices and the checks of each step; the checks compare the
 * current labels, so a step ticks itself off however the user fixed it. Steps without
 * checks tick off on the matching actions, such as undo and redo.
 */

/** A rule on the current labels of the scene. */
export type TutorialCheck =
  /** At least `atLeast` of the part's points have the class. */
  | { part: string; class: number; atLeast: number }
  /** At least this share of the part's points belong to one instance. */
  | { part: string; oneInstance: number }
  /** At least `atLeast` of the first part's points belong to the instance most of the second part has. */
  | { sameInstance: [string, string]; atLeast: number }
  /** Most of each part belongs to an instance, and not the same one. */
  | { differentInstances: [string, string] }
  /** At most this many points outside the allowed parts may have the destination label. */
  | TutorialGuard

type TutorialGuard = {
  confine: { class: number } | { instanceOf: string }
  to: string[]
  atMost: number
}

export type TutorialData = {
  parts: Record<string, [number, number]>
  checks: Record<string, TutorialCheck[]>
  /** The class and instance fields the checks read. */
  fields: { class: string; instance: string }
}

/** The labels the checks read: the class label of a point as text, and its instance group (0 for none). */
export type TutorialLabels = {
  classOf: (point: number) => string | undefined
  instanceOf: (point: number) => number
  className?: (label: string) => string | undefined
  hasDraftClassChanges?: (range: [number, number]) => boolean
  instancesToReview?: () => number
}

/** What the user did, for the steps that tick off on actions. */
export type TutorialEvent = 'view-moved' | 'framed' | 'instance-selected' | 'undo' | 'redo' | 'history' | 'exported'

export type TutorialStep = {
  id: string
  title: string
  /** The instruction; `**text**` shows as a key, `*text*` (a button or tab) in bold. */
  text: string
  /** Shown instead of `text` when Segment doesn't work on this computer. */
  withoutSegment?: string
  /** Done when every check of this name in the tutorial's data passes. */
  check?: string
  commitClass?: boolean
  reviewAll?: boolean
  /** Done once all of these happened. */
  events?: TutorialEvent[]
}

/** How the checklist names an event that a step still waits for. */
const EVENT_NAMES: Record<TutorialEvent, string> = {
  'view-moved': 'move the view',
  framed: 'press **F**',
  'instance-selected': 'click a tree',
  undo: 'undo with **Ctrl+Z**',
  redo: 'redo with **Ctrl+Y**',
  history: 'open the *History*',
  exported: '*Export LAZ*',
}

/**
 * What a step's events still lack, as text such as "redo with **Ctrl+Y**", once some of them
 * happened. Undefined while none did, so the instruction alone says what to do.
 */
export function missingEvents(step: TutorialStep, happened: ReadonlySet<TutorialEvent>) {
  const missing = (step.events ?? []).filter(event => !happened.has(event))
  if (!missing.length || missing.length === step.events!.length) return undefined
  return missing.map(event => EVENT_NAMES[event]).join(', ')
}

export const STEPS: TutorialStep[] = [
  {
    id: 'look', title: 'Look around',
    text: 'Drag to rotate, right-drag to pan, and scroll to zoom. Press **F** to see the whole plot again.',
    events: ['view-moved', 'framed'],
  },
  {
    id: 'segment-car', title: 'Fix the left car',
    text: 'In *Semantic* mode, half of the left car on the street is low vegetation. Press **S** and click the car: Segment selects all of it. Then press **4** for car.',
    withoutSegment: 'In *Semantic* mode, half of the left car is labelled low vegetation. Use *Side* view and press **X** to lasso the car above the street. Double-click to finish. If the selection includes several classes, open *from … classes* and click *Only* next to *low vegetation*. Then press **4** for car.',
    check: 'segment-car',
  },
  {
    id: 'stem', title: 'Fix the stem',
    text: 'The stem of the front tree on the right is labelled ground. Use *Side* view, zoom in, and press **X** to lasso the stem above the forest floor. Press **3** for tree, then commit with **Ctrl+Enter**.',
    check: 'stem', commitClass: true,
  },
  {
    id: 'history', title: 'Undo and redo',
    text: 'Press **Ctrl+Z** to undo your last commit and **Ctrl+Y** to redo it. Then open the *History* with the clock button at the top: it lists every commit, and a click on one goes back to it.',
    events: ['undo', 'redo', 'history'],
  },
  {
    id: 'noise', title: 'Label the noise',
    text: 'Points float above the street. Press **B** and paint over them with the brush, then press **6** for noise and commit with **Ctrl+Enter**.',
    check: 'noise', commitClass: true,
  },
  {
    id: 'select', title: 'Select a tree',
    text: 'Switch to *Instances* at the top and click a tree. If a selection tool is active, leave it with **Esc**. The panel shows the tree’s instance and its neighbours within 1 m.',
    events: ['instance-selected'],
  },
  {
    id: 'merge', title: 'Merge the right car',
    text: 'The right car on the street is split into two instances. Click one half, press **M**, then click the other half.',
    check: 'merge',
  },
  {
    id: 'crown-part', title: 'Give the branches back',
    text: 'Some branches of the back tree on the right carry the instance of the tree in front of it. Lasso them, then press the number of their own tree in the Neighbours list (**1**–**5**).',
    check: 'crown-part',
  },
  {
    id: 'split-trees', title: 'Split the touching trees',
    text: 'The hardest one: the two trees on the left share one instance. Press **W** for the *Wand*, click them to select the whole instance, and press **Shift+H** to isolate them. Lasso one tree from the side (hold **G** to see the rest of the plot), then press **N** to give it a new instance.',
    check: 'split-trees',
  },
  {
    id: 'review', title: 'Review every instance',
    text: 'Press **Space** to start reviewing, then press it on each instance to mark it reviewed and move to the next. Find and fix the hidden mistake, then review the changed instances again.',
    check: 'review', reviewAll: true,
  },
  {
    id: 'finish', title: 'Export and give feedback',
    text: '*⋯* → *Export LAZ* saves your work as a file. Then please send your answers to whoever gave you this tool: What confused you? What would you use instead today? What is missing? Would you trust labels made with this tool?',
    events: ['exported'],
  },
]

/** The tutorial data, or undefined when it isn't usable for a plot of `pointCount` points. */
export function parseTutorial(value: unknown, pointCount: number): TutorialData | undefined {
  if (!isObject(value) || !isObject(value.parts) || !isObject(value.checks)) return
  const parts: TutorialData['parts'] = {}
  for (const [name, range] of Object.entries(value.parts)) {
    if (!Array.isArray(range) || range.length !== 2) return
    const [start, end] = range
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start || end > pointCount) return
    parts[name] = [start, end]
  }
  const known = (name: unknown) => typeof name === 'string' && Object.hasOwn(parts, name)
  const share = (value: unknown) => typeof value === 'number' && value >= 0 && value <= 1
  const checks: TutorialData['checks'] = {}
  for (const [name, list] of Object.entries(value.checks)) {
    if (!Array.isArray(list)) return
    for (const check of list) {
      if (!isObject(check)) return
      const valid = 'confine' in check ? validGuard(check, known)
        : 'class' in check ? known(check.part) && Number.isInteger(check.class) && share(check.atLeast)
        : 'oneInstance' in check ? known(check.part) && share(check.oneInstance)
          : 'sameInstance' in check ? isPair(check.sameInstance, known) && share(check.atLeast)
            : 'differentInstances' in check && isPair(check.differentInstances, known)
      if (!valid) return
    }
    checks[name] = list as TutorialCheck[]
  }
  const fields = isObject(value.fields) ? value.fields : {}
  return {
    parts,
    checks,
    fields: {
      class: typeof fields.class === 'string' ? fields.class : 'classification',
      instance: typeof fields.instance === 'string' ? fields.instance : 'instance_id',
    },
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isPair(value: unknown, known: (name: unknown) => boolean) {
  return Array.isArray(value) && value.length === 2 && value.every(known)
}

function validGuard(check: Record<string, unknown>, known: (name: unknown) => boolean) {
  const { confine, to, atMost } = check
  if (!Array.isArray(to) || !to.length || !to.every(known) || typeof atMost !== 'number'
    || !Number.isSafeInteger(atMost) || atMost < 0 || !isObject(confine)) return false
  return 'class' in confine
    ? Number.isInteger(confine.class) && !('instanceOf' in confine)
    : known(confine.instanceOf) && to.includes(confine.instanceOf)
}

/** The instance most of a range's points belong to (0 if most are unassigned), and its share. */
function mainInstance([start, end]: [number, number], labels: TutorialLabels) {
  const counts = new Map<number, number>()
  for (let point = start; point < end; point++) {
    const group = labels.instanceOf(point)
    counts.set(group, (counts.get(group) ?? 0) + 1)
  }
  let main = 0
  let most = 0
  for (const [group, count] of counts) {
    if (count > most) {
      main = group
      most = count
    }
  }
  return { group: main, share: most / (end - start) }
}

type Spill = { label: string; count: number; parts: { name: string; count: number }[] }

function spillOutside(check: TutorialGuard, data: TutorialData, labels: TutorialLabels): Spill | undefined {
  const { confine, to } = check
  let destination: (point: number) => boolean
  let label: string
  if ('class' in confine) {
    const value = String(confine.class)
    destination = point => labels.classOf(point) === value
    label = 'labelled ' + (labels.className?.(value) ?? 'class ' + value)
  } else {
    const group = mainInstance(data.parts[confine.instanceOf], labels).group
    if (!group) return
    destination = point => labels.instanceOf(point) === group
    label = 'in the same instance as ' + confine.instanceOf
  }
  const parts: Spill['parts'] = []
  let count = 0
  for (const [name, [start, end]] of Object.entries(data.parts)) {
    if (to.includes(name)) continue
    let matches = 0
    for (let point = start; point < end; point++) if (destination(point)) matches++
    if (matches) parts.push({ name, count: matches })
    count += matches
  }
  if (count > check.atMost) return { label, count, parts }
}

const counts = new Intl.NumberFormat()
const list = new Intl.ListFormat('en', { type: 'conjunction' })

function spillFeedback(spill: Spill, step: TutorialStep) {
  const parts = spill.parts.sort((a, b) => b.count - a.count)
  const locations = parts.slice(0, 3).map(({ name, count }) => name + ' (' + counts.format(count) + ')')
  if (parts.length > 3) locations.push(counts.format(parts.length - 3) + ' more parts')
  const points = counts.format(spill.count) + (spill.count === 1 ? ' point' : ' points')
  const part = parts[0].name
  const detail = parts.length === 1
    ? part.charAt(0).toUpperCase() + part.slice(1) + ' now has ' + points + ' ' + spill.label
    : points + ' outside the target are now ' + spill.label + ' across ' + list.format(locations)
  const fix = step.id === 'segment-car'
    ? ' Press **Ctrl+Z**, then use *Side* view and *Only* in the selection’s class make-up to keep the street out.'
    : ' Press **Ctrl+Z** and select fewer points.'
  return detail + '.' + fix
}

export function checkPasses(check: TutorialCheck, data: TutorialData, labels: TutorialLabels) {
  if ('confine' in check) return !spillOutside(check, data, labels)
  if ('class' in check) {
    const [start, end] = data.parts[check.part]
    const label = String(check.class)
    let matching = 0
    for (let point = start; point < end; point++) if (labels.classOf(point) === label) matching++
    return matching / (end - start) >= check.atLeast
  }
  if ('oneInstance' in check) {
    const main = mainInstance(data.parts[check.part], labels)
    return main.group !== 0 && main.share >= check.oneInstance
  }
  if ('sameInstance' in check) {
    const [part, of] = check.sameInstance
    const target = mainInstance(data.parts[of], labels).group
    if (!target) return false
    const [start, end] = data.parts[part]
    let matching = 0
    for (let point = start; point < end; point++) if (labels.instanceOf(point) === target) matching++
    return matching / (end - start) >= check.atLeast
  }
  const [a, b] = check.differentInstances.map(part => mainInstance(data.parts[part], labels).group)
  return a !== 0 && b !== 0 && a !== b
}

export function stepOutcome(step: TutorialStep, data: TutorialData, labels: TutorialLabels): { done: boolean; feedback?: string } {
  const checks = step.check ? data.checks[step.check] : undefined
  if (!checks) return { done: false }
  const fixes = checks.filter(check => !('confine' in check))
  if (!fixes.length || !fixes.every(check => checkPasses(check, data, labels))) return { done: false }
  for (const check of checks) {
    if (!('confine' in check)) continue
    const spill = spillOutside(check, data, labels)
    if (spill) return { done: false, feedback: spillFeedback(spill, step) }
  }
  if (step.commitClass && fixes.some(check => 'class' in check && labels.hasDraftClassChanges?.(data.parts[check.part]))) {
    return { done: false, feedback: 'Commit the edit with **Ctrl+Enter** to finish this step.' }
  }
  if (step.reviewAll) {
    const remaining = labels.instancesToReview?.()
    if (remaining === undefined) return { done: false }
    if (remaining) {
      return { done: false, feedback: remaining === 1 ? '1 instance still needs review.' : remaining + ' instances still need review.' }
    }
  }
  return { done: true }
}

export function stemInstanceHint(data: TutorialData, labels: TutorialLabels) {
  const range = data.parts['tree C stem']
  if (!range) return
  const [start, end] = range
  let count = 0
  for (let point = start; point < end; point++) {
    if (labels.classOf(point) === '3' && labels.instanceOf(point) === 0) count++
  }
  if (count) {
    return counts.format(count) + (count === 1 ? ' tree point on the stem has' : ' tree points on the stem have')
      + ' no instance. In *Instances*, select ' + (count === 1 ? 'it' : 'them') + ', press **M**, and click the rest of the tree.'
  }
}

/** Action progress is remembered per plot. Label completion is derived from the open plot. */
export type TutorialProgress = { done: Set<string>; skipped: Set<string>; events: Set<TutorialEvent>; hidden: boolean }

export function refreshCheckProgress(progress: TutorialProgress, data: TutorialData, labels: TutorialLabels) {
  const feedback = new Map<string, string>()
  for (const step of STEPS) {
    if (!step.check) continue
    const outcome = stepOutcome(step, data, labels)
    if (outcome.done) progress.done.add(step.id)
    else progress.done.delete(step.id)
    if (outcome.feedback) feedback.set(step.id, outcome.feedback)
  }
  return feedback
}

const STORAGE = 'point-cloud-tutorial:v1:'

export function loadProgress(fingerprint: string): TutorialProgress {
  const progress: TutorialProgress = { done: new Set(), skipped: new Set(), events: new Set(), hidden: false }
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE + fingerprint) ?? 'null')
    if (!isObject(saved)) return progress
    const strings = (value: unknown) => Array.isArray(value) ? value.filter(item => typeof item === 'string') : []
    progress.skipped = new Set(strings(saved.skipped))
    progress.events = new Set(strings(saved.events) as TutorialEvent[])
    for (const step of STEPS) {
      if (step.events?.every(event => progress.events.has(event))) progress.done.add(step.id)
    }
    progress.hidden = saved.hidden === true
  } catch {
    // Storage can be blocked or hold something else; the tutorial starts from the top.
  }
  return progress
}

function saveProgress(fingerprint: string, progress: TutorialProgress) {
  try {
    localStorage.setItem(STORAGE + fingerprint, JSON.stringify({
      skipped: [...progress.skipped], events: [...progress.events], hidden: progress.hidden,
    }))
  } catch {
    // Storage can be blocked; progress then lasts until the page reloads.
  }
}

/** The first step neither done nor skipped. */
export function currentStep(progress: TutorialProgress) {
  return STEPS.find(step => !progress.done.has(step.id) && !progress.skipped.has(step.id))
}

/** Appends `text` with `**key**` shown as keys and `*name*` of buttons and tabs in bold. */
export function appendText(parent: HTMLElement, text: string) {
  for (const piece of text.split(/(\*\*[^*]+\*\*|\*[^*]+\*)/)) {
    if (!piece) continue
    const key = piece.startsWith('**')
    if (key || piece.startsWith('*')) {
      const element = document.createElement(key ? 'kbd' : 'strong')
      element.textContent = piece.replace(/^\*+|\*+$/g, '')
      parent.append(element)
    } else {
      parent.append(piece)
    }
  }
}

export type TutorialPanelOptions = {
  section: HTMLElement
  /** Whether the Segment tool works on this computer. */
  segmentWorks: () => boolean
  /** Discards all edits of the plot, after asking; true if it did. */
  restart: () => Promise<boolean>
  /** Shown when a step ticks off. */
  notify: (message: string) => void
  completed: (step: TutorialStep) => void
}

/** The checklist at the top of the left panel, for the open tutorial plot. */
export class TutorialPanel {
  private data: TutorialData | undefined
  private fingerprint = ''
  private progress: TutorialProgress = loadProgress('')
  private labels: TutorialLabels | undefined
  private feedback = new Map<string, string>()
  private segmentWorked: boolean | undefined
  private readonly list: HTMLOListElement
  private readonly count: HTMLElement
  private readonly hideButton: HTMLButtonElement

  constructor(private readonly options: TutorialPanelOptions) {
    const { section } = options
    this.list = section.querySelector('ol')!
    this.count = section.querySelector('.tutorial-count')!
    this.hideButton = section.querySelector<HTMLButtonElement>('[data-tutorial="hide"]')!
    this.hideButton.addEventListener('click', () => this.setHidden(!this.progress.hidden))
    section.querySelector('[data-tutorial="restart"]')!.addEventListener('click', () => { void this.restart() })
    this.list.addEventListener('click', event => {
      const skip = (event.target as HTMLElement).closest<HTMLButtonElement>('button[data-skip]')
      if (skip) this.skip(skip.dataset.skip!)
    })
  }

  /** The open plot's tutorial, or undefined for a plot without one. */
  open(data: TutorialData | undefined, fingerprint: string) {
    this.data = data
    this.fingerprint = fingerprint
    this.labels = undefined
    this.feedback.clear()
    this.progress = loadProgress(fingerprint)
    this.render()
  }

  get active() {
    return !!this.data
  }

  /** Gives the checks the labels to read, and checks the steps again. */
  setLabels(labels: TutorialLabels) {
    this.labels = labels
    this.update(false)
  }

  /** Checks the steps again after labels, commits, or review progress changed. */
  update(announce = true) {
    const data = this.data
    const labels = this.labels
    if (!data || !labels) return
    const wasCurrent = currentStep(this.progress)
    this.feedback = refreshCheckProgress(this.progress, data, labels)
    this.render()
    if (announce) this.announceCompletion(wasCurrent)
  }

  event(event: TutorialEvent) {
    if (!this.data || this.progress.events.has(event)) return
    const wasCurrent = currentStep(this.progress)
    this.progress.events.add(event)
    for (const step of STEPS) {
      if (step.events?.every(needed => this.progress.events.has(needed))) this.progress.done.add(step.id)
    }
    saveProgress(this.fingerprint, this.progress)
    this.render()
    this.announceCompletion(wasCurrent)
  }

  /** Re-renders when Segment starts or stops working, so the step says what to use. */
  setSegmentWorks(works: boolean) {
    if (works === this.segmentWorked) return
    this.segmentWorked = works
    if (this.data) this.render()
  }

  show() {
    this.setHidden(false)
  }

  private announceCompletion(wasCurrent: TutorialStep | undefined) {
    if (wasCurrent && this.progress.done.has(wasCurrent.id)) {
      const next = currentStep(this.progress)
      this.options.completed(wasCurrent)
      this.options.notify('✓ ' + wasCurrent.title + (next ? '. Next: ' + next.title + '.' : '. That was the last step, thank you!'))
    }
  }

  private skip(id: string) {
    this.progress.skipped.add(id)
    saveProgress(this.fingerprint, this.progress)
    this.render()
  }

  private setHidden(hidden: boolean) {
    this.progress.hidden = hidden
    saveProgress(this.fingerprint, this.progress)
    this.render()
  }

  private async restart() {
    if (!await this.options.restart()) return
    this.progress = { done: new Set(), skipped: new Set(), events: new Set(), hidden: false }
    saveProgress(this.fingerprint, this.progress)
    if (this.labels) this.update(false)
    else this.render()
  }

  private render() {
    const { section } = this.options
    section.hidden = !this.data
    if (!this.data) return
    const progress = this.progress
    const done = STEPS.filter(step => progress.done.has(step.id)).length
    this.count.textContent = done + ' / ' + STEPS.length
    section.classList.toggle('collapsed', progress.hidden)
    this.hideButton.textContent = progress.hidden ? 'Show' : 'Hide'
    this.hideButton.setAttribute('aria-expanded', String(!progress.hidden))
    const current = currentStep(progress)
    const items = document.createDocumentFragment()
    for (const [index, step] of STEPS.entries()) {
      const item = document.createElement('li')
      const state = progress.done.has(step.id) ? 'done' : progress.skipped.has(step.id) ? 'skipped' : step === current ? 'current' : 'todo'
      item.className = 'tutorial-step ' + state
      if (state === 'current') item.setAttribute('aria-current', 'step')
      const title = document.createElement('span')
      title.className = 'tutorial-title'
      title.textContent = (state === 'done' ? '✓ ' : (index + 1) + '. ') + step.title + (state === 'skipped' ? ' (skipped)' : '')
      item.append(title)
      if (state === 'done' && step.id === 'stem' && this.labels) {
        const hint = stemInstanceHint(this.data, this.labels)
        if (hint) {
          const note = document.createElement('p')
          note.className = 'tutorial-missing'
          appendText(note, hint)
          item.append(note)
        }
      }
      if (state === 'current') {
        const text = document.createElement('p')
        appendText(text, step.withoutSegment && this.segmentWorked === false ? step.withoutSegment : step.text)
        const skip = document.createElement('button')
        skip.type = 'button'
        skip.dataset.skip = step.id
        skip.textContent = 'Skip this step'
        item.append(text)
        const missing = missingEvents(step, progress.events)
        const feedback = this.feedback.get(step.id) ?? (missing ? 'Still to do: ' + missing + '.' : undefined)
        if (feedback) {
          const still = document.createElement('p')
          still.className = 'tutorial-missing'
          appendText(still, feedback)
          item.append(still)
        }
        item.append(skip)
      }
      items.append(item)
    }
    if (!current) {
      const item = document.createElement('li')
      item.className = 'tutorial-step current'
      item.textContent = 'All done. Thank you for trying the tool!'
      items.append(item)
    }
    this.list.replaceChildren(items)
  }
}
