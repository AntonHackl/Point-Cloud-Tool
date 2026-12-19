import { alphaOf, type ScreenMask } from './brush'
import { clickAction, operationFor, snapsToStart, type Point2, type SelectionOp } from './polygon'

export type LassoPoint = Point2

function tracePath(context: CanvasRenderingContext2D, points: readonly LassoPoint[]) {
  context.beginPath()
  context.moveTo(points[0].x, points[0].y)
  for (const point of points.slice(1)) context.lineTo(point.x, point.y)
  context.closePath()
}

export function rasterizeLasso(
  context: CanvasRenderingContext2D, points: readonly LassoPoint[], width: number, height: number,
): ScreenMask | undefined {
  if (points.length < 3) return
  let left = width, top = height, right = 0, bottom = 0
  for (const { x, y } of points) {
    left = Math.min(left, Math.floor(x))
    top = Math.min(top, Math.floor(y))
    right = Math.max(right, Math.ceil(x))
    bottom = Math.max(bottom, Math.ceil(y))
  }
  const maskWidth = right - left
  const maskHeight = bottom - top
  if (maskWidth < 1 || maskHeight < 1) return
  context.canvas.width = maskWidth
  context.canvas.height = maskHeight
  context.translate(-left, -top)
  tracePath(context, points)
  context.fill('evenodd')
  const pixels = context.getImageData(0, 0, maskWidth, maskHeight).data
  return { left, top, width: maskWidth, height: maskHeight, alpha: alphaOf(pixels, maskWidth * maskHeight) }
}

/** What a press in the tool draws: polygon corners, one per click, or a rectangle, by dragging. */
export type LassoShape = 'polygon' | 'rectangle'

export type LassoState = {
  /** The Lasso or Rectangle tool is on. Polygons can also be started with Shift or Ctrl while neither is. */
  tool: boolean
  /** Which of the two is on. */
  shape: LassoShape
  /** Corners of the polygon in progress, 0 when none. */
  corners: number
  /** The operation of the polygon in progress, or of the next one at the cursor. */
  op: SelectionOp
  /** A press is being dragged into a rectangle. */
  rectangle?: boolean
}

export type LassoHandlers = {
  /** Whether a polygon may start now, for example not while a move waits for its target. */
  canStart(): boolean
  /** A polygon closed; `started` is when its first corner was placed (`Date.now()`). */
  finish(path: readonly LassoPoint[], op: SelectionOp, started: number): void
  change(state: LassoState): void
  /** A press was dragged while a polygon is open, as if to move the view, which stays still. */
  dragWhileDrafting?(): void
  /** A rectangle was let go with no width or height, so it selected nothing and the selection stays. */
  rectangleTooThin?(): void
}

const colors: Record<SelectionOp, { line: string; fill: string }> = {
  replace: { line: '#ff85c8', fill: 'rgba(255, 133, 200, 0.14)' },
  add: { line: '#8fd6a8', fill: 'rgba(143, 214, 168, 0.14)' },
  subtract: { line: '#ffb07a', fill: 'rgba(255, 176, 122, 0.14)' },
}

/** How far, in CSS pixels, the pointer moves with the button held while a polygon is open before the press counts as a drag. */
const DRAG_THRESHOLD = 10
/** How far, in CSS pixels, a press in the Rectangle tool moves before it draws a rectangle; a click without moving selects nothing. */
const RECTANGLE_THRESHOLD = 3

/**
 * Polygon selection on top of the view. Left clicks place corners; a double click,
 * a click on the first corner, or `finish` closes the polygon, and a right click
 * drops it, keeping the selection as it was. In the rectangle shape a press is
 * dragged into a rectangle instead, which selects on release. While a polygon is in progress the
 * view doesn't move, because the corners are fixed on screen; otherwise right-drag
 * pans, middle-drag orbits, and scroll zooms.
 */
export class Lasso {
  private readonly canvas = document.createElement('canvas')
  private readonly context = this.canvas.getContext('2d')
  private points: LassoPoint[] = []
  /** When the polygon's first corner was placed. */
  private started = 0
  private cursor?: LassoPoint
  private tool = false
  private shape: LassoShape = 'polygon'
  private op: SelectionOp = 'replace'
  private hoverOp: SelectionOp = 'replace'
  private rightDown?: { x: number; y: number; id: number }
  /** In the Rectangle tool, the press that placed the first corner, while its button is held; `rect` once it moved enough. */
  private press?: { id: number; rect: boolean }
  /** A press while a polygon is open: where, and whether it placed a corner. */
  private draftPress?: { id: number; x: number; y: number; corner: boolean }

  constructor(private readonly container: HTMLElement, private readonly handlers: LassoHandlers) {
    this.canvas.className = 'lasso-overlay'
    this.canvas.setAttribute('aria-hidden', 'true')
    container.append(this.canvas)
    // Capture on the container runs before the view's own handlers, so the lasso
    // can claim a click before it turns into navigation.
    container.addEventListener('pointerdown', event => this.pointerDown(event), { capture: true })
    container.addEventListener('pointerup', event => this.pointerUp(event), { capture: true })
    container.addEventListener('pointermove', event => this.pointerMove(event), { capture: true })
    container.addEventListener('wheel', event => {
      if (this.drafting) event.stopPropagation()
    }, { capture: true })
    container.addEventListener('contextmenu', event => event.preventDefault())
    container.addEventListener('pointerleave', () => {
      if (!this.cursor) return
      this.cursor = undefined
      this.draw()
    })
    new ResizeObserver(() => {
      this.resize()
      this.cancelDraft()
    }).observe(container)
  }

  get drafting() {
    return this.points.length > 0
  }

  get state(): LassoState {
    return { tool: this.tool, shape: this.shape, corners: this.points.length, op: this.drafting ? this.op : this.hoverOp, rectangle: !!this.press?.rect }
  }

  setTool(active: boolean, shape: LassoShape = 'polygon') {
    if (active === this.tool && shape === this.shape) return
    this.tool = active
    this.shape = shape
    this.cancelDraft()
    this.update()
  }

  /** Closes the polygon in progress and selects what it encloses. */
  finish() {
    if (this.points.length < 3) return
    const path = this.points
    const op = this.op
    const started = this.started
    this.clear()
    this.handlers.finish(path, op, started)
    this.update()
  }

  removeLastCorner() {
    if (!this.points.length) return
    this.points.pop()
    this.update()
  }

  cancelDraft() {
    if (!this.points.length) return
    this.clear()
    this.update()
  }

  private clear() {
    this.points = []
    this.rightDown = undefined
    this.press = undefined
    this.draftPress = undefined
  }

  /** The rectangle from the first corner to the cursor, while a press is dragged. */
  private rectangle(): LassoPoint[] | undefined {
    const corner = this.points[0]
    const cursor = this.cursor
    if (!this.press?.rect || !corner || !cursor) return
    return [corner, { x: cursor.x, y: corner.y }, cursor, { x: corner.x, y: cursor.y }]
  }

  private position(event: MouseEvent): LassoPoint {
    const rect = this.container.getBoundingClientRect()
    return {
      x: Math.max(0, Math.min(rect.width, event.clientX - rect.left)),
      y: Math.max(0, Math.min(rect.height, event.clientY - rect.top)),
    }
  }

  private onCanvas(event: PointerEvent) {
    return event.target instanceof HTMLCanvasElement
  }

  private claim(event: PointerEvent) {
    event.stopPropagation()
    event.preventDefault()
  }

  private pointerDown(event: PointerEvent) {
    if (!this.onCanvas(event) || event.pointerType === 'touch') return
    if (this.drafting) {
      // The view stays still while corners are being placed.
      this.claim(event)
      if (event.button === 0) {
        const before = this.points.length
        this.addCorner(this.position(event), event.detail >= 2)
        this.draftPress = { id: event.pointerId, x: event.clientX, y: event.clientY, corner: this.drafting && this.points.length > before }
      } else if (event.button === 2) this.rightDown = { x: event.clientX, y: event.clientY, id: event.pointerId }
      return
    }
    if (event.button !== 0) return
    const op = operationFor(event)
    // Shift or Ctrl starts a polygon from the normal view; plain clicks there select.
    if (!this.tool && op === 'replace') return
    if (!this.handlers.canStart()) return
    this.claim(event)
    this.op = op
    this.addCorner(this.position(event))
    // Only the Rectangle tool drags rectangles; in the Lasso a long press stays a corner.
    if (!this.tool || this.shape !== 'rectangle') return
    this.press = { id: event.pointerId, rect: false }
    try {
      // Keeps the rectangle growing when the pointer leaves the view while dragging.
      this.container.setPointerCapture(event.pointerId)
    } catch {
      // Without capture, the rectangle stops at the edge of the view.
    }
  }

  private pointerUp(event: PointerEvent) {
    if (this.draftPress?.id === event.pointerId && event.button === 0) this.draftPress = undefined
    const press = this.press
    if (press && event.button === 0 && press.id === event.pointerId) {
      if (!press.rect) {
        // A click in the Rectangle tool selects nothing.
        this.claim(event)
        this.press = undefined
        this.cancelDraft()
        return
      }
      this.claim(event)
      this.cursor = this.position(event)
      const corners = this.rectangle()
      this.press = undefined
      const [first, , opposite] = corners ?? []
      // A rectangle under a pixel wide encloses nothing; any wider one selects what it covers.
      if (!corners || Math.abs(opposite.x - first.x) < 1 || Math.abs(opposite.y - first.y) < 1) {
        this.cancelDraft()
        this.handlers.rectangleTooThin?.()
        return
      }
      this.points = corners
      this.finish()
      return
    }
    const down = this.rightDown
    if (!down || event.button !== 2 || down.id !== event.pointerId) return
    this.rightDown = undefined
    this.claim(event)
    if (Math.hypot(event.clientX - down.x, event.clientY - down.y) <= 4) this.cancelDraft()
  }

  private pointerMove(event: PointerEvent) {
    const draftPress = this.draftPress
    if (draftPress && draftPress.id === event.pointerId && (event.buttons & 1)
      && Math.hypot(event.clientX - draftPress.x, event.clientY - draftPress.y) > DRAG_THRESHOLD) {
      // A drag is meant to move the view, not to place a corner: take the corner back and say why nothing moves.
      this.draftPress = undefined
      if (draftPress.corner && this.drafting) this.removeLastCorner()
      this.handlers.dragWhileDrafting?.()
    }
    const press = this.press
    if (press && press.id === event.pointerId && (event.buttons & 1)) {
      const point = this.position(event)
      const corner = this.points[0]
      if (!press.rect && corner && Math.hypot(point.x - corner.x, point.y - corner.y) > RECTANGLE_THRESHOLD) {
        press.rect = true
        this.handlers.change(this.state)
      }
      if (press.rect) {
        this.cursor = point
        this.draw()
        return
      }
    }
    if (!this.onCanvas(event) && !this.drafting) return
    // Shift and Ctrl only preview a polygon where one could start, not for example in the Brush tool.
    const hoverOp = this.tool || this.drafting || this.handlers.canStart() ? operationFor(event) : 'replace'
    const changed = hoverOp !== this.hoverOp
    this.hoverOp = hoverOp
    if (this.drafting || this.tool || hoverOp !== 'replace') {
      this.cursor = this.position(event)
      this.draw()
    } else if (this.cursor) {
      this.cursor = undefined
      this.draw()
    }
    if (changed) this.update()
  }

  private addCorner(point: LassoPoint, repeated = false) {
    if (clickAction(this.points, point) === 'finish') {
      this.finish()
      return
    }
    // The second click of a double click on a polygon too small to close adds no corner.
    if (repeated) return
    if (!this.points.length) this.started = Date.now()
    this.points.push(point)
    this.cursor = point
    this.update()
  }

  private update() {
    const state = this.state
    this.container.dataset.lasso = state.tool || state.corners || state.op !== 'replace' ? state.op : ''
    // Lets the overlays at the top of the view step aside, so corners can be placed under them.
    this.container.toggleAttribute('data-drafting', this.drafting)
    this.draw()
    this.handlers.change(state)
  }

  private resize() {
    const rect = this.container.getBoundingClientRect()
    this.canvas.width = Math.round(rect.width)
    this.canvas.height = Math.round(rect.height)
  }

  private draw() {
    const context = this.context
    if (!context) return
    context.clearRect(0, 0, this.canvas.width, this.canvas.height)
    const op = this.drafting ? this.op : this.hoverOp
    const { line, fill } = colors[op]
    const cursor = this.cursor
    if (this.drafting) {
      const rectangle = this.rectangle()
      const snapped = !rectangle && snapsToStart(this.points, cursor)
      const path = rectangle ?? (cursor && !snapped ? [...this.points, cursor] : this.points)
      context.fillStyle = fill
      context.strokeStyle = line
      context.lineWidth = 2
      if (path.length >= 3) {
        tracePath(context, path)
        context.fill('evenodd')
      }
      context.beginPath()
      context.moveTo(path[0].x, path[0].y)
      for (const point of path.slice(1)) context.lineTo(point.x, point.y)
      context.stroke()
      // The closing edge, dashed until the polygon is finished.
      if (path.length >= 3) {
        context.setLineDash([5, 4])
        context.beginPath()
        context.moveTo(path[path.length - 1].x, path[path.length - 1].y)
        context.lineTo(path[0].x, path[0].y)
        context.stroke()
        context.setLineDash([])
      }
      context.fillStyle = line
      for (const point of rectangle ? [] : this.points) {
        context.beginPath()
        context.arc(point.x, point.y, 3, 0, 2 * Math.PI)
        context.fill()
      }
      if (snapped) {
        context.beginPath()
        context.arc(this.points[0].x, this.points[0].y, 8, 0, 2 * Math.PI)
        context.stroke()
      }
    }
    if (cursor && op !== 'replace') {
      context.font = '600 16px system-ui, sans-serif'
      context.fillStyle = line
      context.fillText(op === 'add' ? '+' : '−', cursor.x + 10, cursor.y - 8)
    }
  }
}
