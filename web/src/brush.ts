import type { Point2 } from './polygon'

/** A painted screen area: one byte of coverage per pixel, from `left`/`top`. */
export type ScreenMask = { left: number; top: number; width: number; height: number; alpha: Uint8Array }
export type BrushOp = 'add' | 'subtract'

/** Smallest and largest brush radius, in screen pixels. */
export const MIN_RADIUS = 3
export const MAX_RADIUS = 200
const DEFAULT_RADIUS = 20
const RADIUS_KEY = 'point-cloud-tool:brush-radius'

/** Whether a mask covers the pixel at screen coordinates x, y. */
export function covers(mask: ScreenMask, x: number, y: number) {
  const column = Math.floor(x) - mask.left
  const row = Math.floor(y) - mask.top
  return column >= 0 && column < mask.width && row >= 0 && row < mask.height && mask.alpha[row * mask.width + column] >= 128
}

/** Keeps the alpha channel of RGBA pixels. */
export function alphaOf(rgba: ArrayLike<number>, pixelCount: number) {
  const alpha = new Uint8Array(pixelCount)
  for (let i = 0; i < pixelCount; i++) alpha[i] = rgba[i * 4 + 3]
  return alpha
}

/** Keeps a radius within the limits. */
export function clampRadius(radius: number) {
  return Math.max(MIN_RADIUS, Math.min(MAX_RADIUS, radius))
}

/** Position 0 to 1 of a radius on a logarithmic slider, so small sizes get as much room as large ones. */
export function sliderPosition(radius: number) {
  return Math.log(clampRadius(radius) / MIN_RADIUS) / Math.log(MAX_RADIUS / MIN_RADIUS)
}

/** The radius at a position 0 to 1 of the logarithmic slider. */
export function radiusAt(position: number) {
  return clampRadius(Math.round(MIN_RADIUS * (MAX_RADIUS / MIN_RADIUS) ** Math.max(0, Math.min(1, position))))
}

/** Scroll distance in pixels that changes the size by a factor of 1.15, as one wheel notch. */
const WHEEL_NOTCH = 100
/** How long the size shows next to the cursor after it changed. */
const SIZE_LABEL_MS = 900

/**
 * The radius after scrolling by `delta` pixels (negative is up, which grows the brush).
 * Fractions are kept, so a trackpad's small steps add up.
 */
export function scrollRadius(radius: number, delta: number) {
  return clampRadius(radius * 1.15 ** (-delta / WHEEL_NOTCH))
}

/** The next brush radius one step smaller or larger, within the limits. */
export function stepRadius(radius: number, direction: 1 | -1) {
  const next = direction > 0 ? Math.max(radius + 1, Math.round(radius * 1.25)) : Math.min(radius - 1, Math.round(radius / 1.25))
  return clampRadius(next)
}

/**
 * Points sorted into square screen cells, so a brush dab only tests the points
 * under it. `screen` holds x, y per point and `ids` the point each belongs to.
 */
export class ScreenGrid {
  private readonly columns: number
  private readonly rows: number
  private readonly starts: Uint32Array
  private readonly order: Uint32Array

  constructor(private readonly screen: Float32Array, private readonly ids: Uint32Array, width: number, height: number, private readonly cell = 32) {
    this.columns = Math.max(1, Math.ceil(width / cell))
    this.rows = Math.max(1, Math.ceil(height / cell))
    const count = ids.length
    const cellOf = (i: number) => {
      const column = Math.min(this.columns - 1, Math.max(0, Math.floor(screen[2 * i] / cell)))
      const row = Math.min(this.rows - 1, Math.max(0, Math.floor(screen[2 * i + 1] / cell)))
      return row * this.columns + column
    }
    // Counting sort: cell c holds order[starts[c]] to order[starts[c + 1] - 1].
    this.starts = new Uint32Array(this.columns * this.rows + 1)
    for (let i = 0; i < count; i++) this.starts[cellOf(i) + 1]++
    for (let c = 1; c < this.starts.length; c++) this.starts[c] += this.starts[c - 1]
    this.order = new Uint32Array(count)
    const filled = this.starts.slice(0, -1)
    for (let i = 0; i < count; i++) this.order[filled[cellOf(i)]++] = i
  }

  /** Calls `visit` for every point of the cells that overlap the rectangle, with its screen position. */
  forEachIn(left: number, top: number, right: number, bottom: number, visit: (id: number, x: number, y: number) => void) {
    const firstColumn = Math.max(0, Math.floor(left / this.cell))
    const lastColumn = Math.min(this.columns - 1, Math.floor(right / this.cell))
    const firstRow = Math.max(0, Math.floor(top / this.cell))
    const lastRow = Math.min(this.rows - 1, Math.floor(bottom / this.cell))
    for (let row = firstRow; row <= lastRow; row++) {
      for (let column = firstColumn; column <= lastColumn; column++) {
        const index = row * this.columns + column
        for (let m = this.starts[index]; m < this.starts[index + 1]; m++) {
          const i = this.order[m]
          visit(this.ids[i], this.screen[2 * i], this.screen[2 * i + 1])
        }
      }
    }
  }
}

export type BrushState = {
  /** The Brush tool is on. */
  tool: boolean
  /** What the stroke in progress, or the next one, does: paint into or erase from the selection. */
  op: BrushOp
  /** In screen pixels, rounded. */
  radius: number
}

/** Where a stroke went, for the source of its selection step. */
export type BrushStroke = {
  /** Each dab's centre and radius, in CSS pixels of the view. */
  dabs: [number, number, number][]
  /** When the stroke began (`Date.now()`). */
  started: number
}

export type BrushHandlers = {
  /** Whether a stroke may start now, for example not while a move waits for its target. */
  canStart(): boolean
  /** A stroke starts. */
  begin(): void
  /** Part of the stroke was painted. */
  paint(mask: ScreenMask, op: BrushOp): void
  /** The stroke ended; the mask covers all of it. */
  end(mask: ScreenMask, op: BrushOp, stroke: BrushStroke): void
  change(state: BrushState): void
}

const colors: Record<BrushOp, string> = { add: '#8fd6a8', subtract: '#ffb07a' }

function loadRadius() {
  try {
    const value = Number(localStorage.getItem(RADIUS_KEY))
    if (value >= MIN_RADIUS && value <= MAX_RADIUS) return value
  } catch {
    // Storage may be unavailable; use the default.
  }
  return DEFAULT_RADIUS
}

/**
 * Paints into the selection on top of the view. Left-drag adds the points under
 * the circle, Ctrl+drag removes them. The view stays still during a stroke;
 * between strokes right-drag pans, middle-drag orbits, and scroll zooms.
 */
export class Brush {
  private readonly overlay = document.createElement('canvas')
  private readonly overlayContext = this.overlay.getContext('2d')
  private readonly stroke = document.createElement('canvas')
  private readonly strokeContext = this.stroke.getContext('2d', { willReadFrequently: true })
  private tool = false
  private radius = loadRadius()
  private op: BrushOp = 'add'
  private cursor?: Point2
  /** Until when the size shows next to the cursor. */
  private sizeShownUntil = 0
  private sizeTimer: number | undefined
  private painting?: {
    pointer: number; op: BrushOp; last: Point2; left: number; top: number; right: number; bottom: number; stroke: BrushStroke
  }

  constructor(private readonly container: HTMLElement, private readonly handlers: BrushHandlers) {
    this.overlay.className = 'lasso-overlay'
    this.overlay.setAttribute('aria-hidden', 'true')
    container.append(this.overlay)
    container.addEventListener('pointerdown', event => this.pointerDown(event), { capture: true })
    container.addEventListener('pointermove', event => this.pointerMove(event), { capture: true })
    container.addEventListener('pointerup', event => this.pointerUp(event), { capture: true })
    container.addEventListener('pointercancel', () => this.endStroke())
    container.addEventListener('lostpointercapture', () => this.endStroke())
    container.addEventListener('wheel', event => this.wheel(event), { capture: true, passive: false })
    container.addEventListener('pointerleave', () => {
      if (!this.cursor || this.painting) return
      this.cursor = undefined
      this.draw()
    })
    const modifier = (event: KeyboardEvent) => {
      if (event.key === 'Control' || event.key === 'Meta') this.setOp(event.ctrlKey || event.metaKey ? 'subtract' : 'add')
    }
    window.addEventListener('keydown', modifier)
    window.addEventListener('keyup', modifier)
    window.addEventListener('blur', () => this.setOp('add'))
    new ResizeObserver(() => {
      this.endStroke()
      const rect = container.getBoundingClientRect()
      this.overlay.width = this.stroke.width = Math.round(rect.width)
      this.overlay.height = this.stroke.height = Math.round(rect.height)
      this.draw()
    }).observe(container)
  }

  get state(): BrushState {
    return { tool: this.tool, op: this.painting?.op ?? this.op, radius: Math.round(this.radius) }
  }

  get active() {
    return !!this.painting
  }

  setTool(active: boolean) {
    if (active === this.tool) return
    if (!active) this.endStroke()
    this.tool = active
    if (!active) this.cursor = undefined
    this.update()
  }

  /** Makes the brush one step smaller (-1) or larger (1). */
  resize(direction: 1 | -1) {
    this.setRadius(stepRadius(Math.round(this.radius), direction))
  }

  /** Sets the radius in screen pixels, and shows it next to the cursor for a moment. */
  setRadius(radius: number) {
    radius = clampRadius(radius)
    if (radius === this.radius) return
    this.radius = radius
    try {
      localStorage.setItem(RADIUS_KEY, String(Math.round(radius)))
    } catch {
      // The size just isn't remembered.
    }
    this.sizeShownUntil = performance.now() + SIZE_LABEL_MS
    window.clearTimeout(this.sizeTimer)
    this.sizeTimer = window.setTimeout(() => this.draw(), SIZE_LABEL_MS + 20)
    this.update()
  }

  /** Shift+scroll changes the size between strokes. During a stroke the view stays still, so scrolling does nothing. */
  private wheel(event: WheelEvent) {
    if (this.painting) {
      this.claim(event)
      return
    }
    if (!this.tool || !event.shiftKey || event.ctrlKey || event.metaKey) return
    this.claim(event)
    // Some browsers turn Shift+scroll into horizontal scrolling.
    const delta = event.deltaY || event.deltaX
    const pixels = delta * (event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 40 : event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? 800 : 1)
    this.setRadius(scrollRadius(this.radius, pixels))
  }

  private setOp(op: BrushOp) {
    if (op === this.op) return
    this.op = op
    if (this.tool) this.update()
  }

  private position(event: MouseEvent): Point2 {
    const rect = this.container.getBoundingClientRect()
    return { x: event.clientX - rect.left, y: event.clientY - rect.top }
  }

  private claim(event: Event) {
    event.stopPropagation()
    event.preventDefault()
  }

  private pointerDown(event: PointerEvent) {
    if (!this.tool || this.painting || event.button !== 0 || event.pointerType === 'touch') return
    if (!(event.target instanceof HTMLCanvasElement) || !this.handlers.canStart()) return
    const context = this.strokeContext
    if (!context) return
    this.claim(event)
    this.op = event.ctrlKey || event.metaKey ? 'subtract' : 'add'
    context.clearRect(0, 0, this.stroke.width, this.stroke.height)
    const point = this.position(event)
    this.painting = {
      pointer: event.pointerId, op: this.op, last: point, left: Infinity, top: Infinity, right: -Infinity, bottom: -Infinity,
      stroke: { dabs: [], started: Date.now() },
    }
    this.container.setPointerCapture(event.pointerId)
    this.handlers.begin()
    this.dab(point)
    this.cursor = point
    this.update()
  }

  private pointerMove(event: PointerEvent) {
    if (!this.tool) return
    if (this.painting) {
      if (event.pointerId !== this.painting.pointer) return
      this.claim(event)
      // Coalesced events keep fast strokes smooth where the browser offers them.
      const events = event.getCoalescedEvents?.() ?? []
      for (const part of events.length ? events : [event]) this.dab(this.position(part))
    } else if (!(event.target instanceof HTMLCanvasElement)) {
      return
    } else {
      this.setOp(event.ctrlKey || event.metaKey ? 'subtract' : 'add')
    }
    this.cursor = this.position(event)
    this.draw()
  }

  private pointerUp(event: PointerEvent) {
    if (!this.painting || event.pointerId !== this.painting.pointer || event.button !== 0) return
    this.claim(event)
    this.endStroke()
  }

  /** Paints the circle swept from the last position to `point`, and reports the newly painted area. */
  private dab(point: Point2) {
    const painting = this.painting
    const context = this.strokeContext
    if (!painting || !context) return
    const { last } = painting
    const r = this.radius
    const tenth = (value: number) => Math.round(value * 10) / 10
    painting.stroke.dabs.push([tenth(point.x), tenth(point.y), tenth(r)])
    context.fillStyle = context.strokeStyle = '#fff'
    context.lineWidth = 2 * r
    context.lineCap = 'round'
    context.beginPath()
    context.moveTo(last.x, last.y)
    context.lineTo(point.x, point.y)
    context.stroke()
    context.beginPath()
    context.arc(point.x, point.y, r, 0, 2 * Math.PI)
    context.fill()
    painting.last = point
    const left = Math.max(0, Math.floor(Math.min(last.x, point.x) - r - 1))
    const top = Math.max(0, Math.floor(Math.min(last.y, point.y) - r - 1))
    const right = Math.min(this.stroke.width, Math.ceil(Math.max(last.x, point.x) + r + 1))
    const bottom = Math.min(this.stroke.height, Math.ceil(Math.max(last.y, point.y) + r + 1))
    if (right <= left || bottom <= top) return
    painting.left = Math.min(painting.left, left)
    painting.top = Math.min(painting.top, top)
    painting.right = Math.max(painting.right, right)
    painting.bottom = Math.max(painting.bottom, bottom)
    this.handlers.paint(this.mask(left, top, right, bottom), painting.op)
  }

  private mask(left: number, top: number, right: number, bottom: number): ScreenMask {
    const width = right - left
    const height = bottom - top
    const pixels = this.strokeContext!.getImageData(left, top, width, height).data
    return { left, top, width, height, alpha: alphaOf(pixels, width * height) }
  }

  private endStroke() {
    const painting = this.painting
    if (!painting) return
    this.painting = undefined
    if (this.container.hasPointerCapture(painting.pointer)) this.container.releasePointerCapture(painting.pointer)
    if (painting.right > painting.left && painting.bottom > painting.top) {
      this.handlers.end(this.mask(painting.left, painting.top, painting.right, painting.bottom), painting.op, painting.stroke)
    }
    this.update()
  }

  private update() {
    this.container.dataset.brush = this.tool ? this.state.op : ''
    this.draw()
    this.handlers.change(this.state)
  }

  private draw() {
    const context = this.overlayContext
    if (!context) return
    context.clearRect(0, 0, this.overlay.width, this.overlay.height)
    const cursor = this.cursor
    if (!this.tool || !cursor) return
    const color = colors[this.state.op]
    context.strokeStyle = 'rgba(0, 0, 0, 0.6)'
    context.lineWidth = 3
    context.beginPath()
    context.arc(cursor.x, cursor.y, this.radius, 0, 2 * Math.PI)
    context.stroke()
    context.strokeStyle = color
    context.lineWidth = 1.5
    context.stroke()
    context.font = '600 16px system-ui, sans-serif'
    context.fillStyle = color
    const offset = this.radius * Math.SQRT1_2
    context.fillText(this.state.op === 'add' ? '+' : '−', cursor.x + offset + 4, cursor.y - offset - 4)
    if (performance.now() < this.sizeShownUntil) {
      const text = Math.round(this.radius) + ' px'
      context.font = '600 13px system-ui, sans-serif'
      context.textAlign = 'center'
      const y = cursor.y + this.radius + 18
      context.lineWidth = 3
      context.strokeStyle = 'rgba(0, 0, 0, 0.7)'
      context.strokeText(text, cursor.x, y)
      context.fillStyle = '#fff'
      context.fillText(text, cursor.x, y)
      context.textAlign = 'start'
    }
  }
}
