import {
  BufferAttribute, BufferGeometry, CanvasTexture, DoubleSide, Float32BufferAttribute, Group, LineBasicMaterial, LineLoop, LineSegments, Mesh,
  MeshBasicMaterial, Points, PointsMaterial,
} from 'three'

/**
 * The ground under the area, for drawing the height slice in the view: z at the nodes of a
 * grid over the area's points, `nx + 1` by `ny + 1`, row by row from (`x0`, `y0`). Measured
 * above the plot's lowest point, the ground is flat at that point's z.
 */
export type SliceGround = { x0: number; y0: number; cellX: number; cellY: number; nx: number; ny: number; z: Float32Array }

/** The most cells the ground grid has along a side; a wider area gets larger cells. */
const MAX_CELLS = 48
/** The smallest cell, in metres: the ground found per point is smooth at about this scale. */
const MIN_CELL = 1

/**
 * The ground under `points` (all points when undefined), from the positions and, when
 * the slice measures above the ground, each point's height above it: the mean of z minus
 * the height per cell. Nodes with no points around take the mean of their neighbours.
 */
export function sliceGround(xyz: ArrayLike<number>, points: ArrayLike<number> | undefined, heights: ArrayLike<number> | undefined, lowest: number): SliceGround | undefined {
  const count = points ? points.length : xyz.length / 3
  if (!count) return
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
  for (let i = 0; i < count; i++) {
    const point = points ? points[i] : i
    const x = xyz[point * 3], y = xyz[point * 3 + 1]
    if (x < minX) minX = x
    if (x > maxX) maxX = x
    if (y < minY) minY = y
    if (y > maxY) maxY = y
  }
  const width = Math.max(maxX - minX, 1e-3)
  const depth = Math.max(maxY - minY, 1e-3)
  if (!heights) {
    return { x0: minX, y0: minY, cellX: width, cellY: depth, nx: 1, ny: 1, z: new Float32Array(4).fill(lowest) }
  }
  const nx = Math.max(1, Math.min(MAX_CELLS, Math.ceil(width / MIN_CELL)))
  const ny = Math.max(1, Math.min(MAX_CELLS, Math.ceil(depth / MIN_CELL)))
  const cellX = width / nx
  const cellY = depth / ny
  const sums = new Float64Array(nx * ny)
  const counts = new Uint32Array(nx * ny)
  for (let i = 0; i < count; i++) {
    const point = points ? points[i] : i
    const column = Math.min(nx - 1, Math.floor((xyz[point * 3] - minX) / cellX))
    const row = Math.min(ny - 1, Math.floor((xyz[point * 3 + 1] - minY) / cellY))
    sums[row * nx + column] += xyz[point * 3 + 2] - heights[point]
    counts[row * nx + column]++
  }
  // Each node takes the mean of the cells around it that hold points.
  const z = new Float32Array((nx + 1) * (ny + 1)).fill(NaN)
  for (let row = 0; row <= ny; row++) {
    for (let column = 0; column <= nx; column++) {
      let sum = 0, cells = 0
      for (const [r, c] of [[row - 1, column - 1], [row - 1, column], [row, column - 1], [row, column]]) {
        if (r < 0 || c < 0 || r >= ny || c >= nx || !counts[r * nx + c]) continue
        sum += sums[r * nx + c] / counts[r * nx + c]
        cells++
      }
      if (cells) z[row * (nx + 1) + column] = sum / cells
    }
  }
  fillGaps(z, nx + 1, ny + 1, lowest)
  return { x0: minX, y0: minY, cellX, cellY, nx, ny, z }
}

/** Gives nodes without a value the mean of their neighbours', spreading inward from those with one. */
function fillGaps(z: Float32Array, columns: number, rows: number, fallback: number) {
  for (let pass = 0; pass < columns + rows; pass++) {
    const next = z.slice()
    let missing = 0
    for (let row = 0; row < rows; row++) {
      for (let column = 0; column < columns; column++) {
        const index = row * columns + column
        if (!Number.isNaN(z[index])) continue
        let sum = 0, found = 0
        for (const [r, c] of [[row - 1, column], [row + 1, column], [row, column - 1], [row, column + 1]]) {
          if (r < 0 || c < 0 || r >= rows || c >= columns || Number.isNaN(z[r * columns + c])) continue
          sum += z[r * columns + c]
          found++
        }
        if (found) next[index] = sum / found
        else missing++
      }
    }
    z.set(next)
    if (!missing) return
  }
  for (let i = 0; i < z.length; i++) if (Number.isNaN(z[i])) z[i] = fallback
}

/** One end of the slice: its lower face (`from`) or its upper face (`to`). */
export type SliceEnd = 'from' | 'to'

const FACE_COLOR = 0x4da3ff
const HOVER_COLOR = 0xa8d4ff
const FACE_OPACITY = 0.1
const HOVER_OPACITY = 0.28
/** The handles' size in CSS pixels, and when the pointer is on their face. */
const KNOB_SIZE = 13
const KNOB_HOVER_SIZE = 17
/** How near, in CSS pixels, the pointer grabs a handle, and an edge. */
const KNOB_REACH = 12
const EDGE_REACH = 7

/** The ground's z at (x, y), between the grid's nodes. */
export function groundAt(ground: SliceGround, x: number, y: number) {
  const { nx, ny, z } = ground
  const u = Math.max(0, Math.min(nx, (x - ground.x0) / ground.cellX))
  const v = Math.max(0, Math.min(ny, (y - ground.y0) / ground.cellY))
  const column = Math.min(nx - 1, Math.floor(u))
  const row = Math.min(ny - 1, Math.floor(v))
  const fu = u - column
  const fv = v - row
  const at = (r: number, c: number) => z[r * (nx + 1) + c]
  return (at(row, column) * (1 - fu) + at(row, column + 1) * fu) * (1 - fv) + (at(row + 1, column) * (1 - fu) + at(row + 1, column + 1) * fu) * fv
}

/** Where a face's handles stand on the ground: its four corners and the middles of its four sides, x, y, z each. */
export function knobsOn(ground: SliceGround) {
  const x1 = ground.x0 + ground.nx * ground.cellX
  const y1 = ground.y0 + ground.ny * ground.cellY
  const xm = (ground.x0 + x1) / 2
  const ym = (ground.y0 + y1) / 2
  const spots = [[ground.x0, ground.y0], [xm, ground.y0], [x1, ground.y0], [x1, ym], [x1, y1], [xm, y1], [ground.x0, y1], [ground.x0, ym]]
  const knobs = new Float32Array(spots.length * 3)
  spots.forEach(([x, y], i) => knobs.set([x, y, groundAt(ground, x, y)], i * 3))
  return knobs
}

/** A round handle: a dark ring around a white disc, which the material's color tints. */
function knobTexture() {
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = 32
  const context = canvas.getContext('2d')!
  context.fillStyle = '#0d171d'
  context.beginPath()
  context.arc(16, 16, 15, 0, Math.PI * 2)
  context.fill()
  context.fillStyle = '#ffffff'
  context.beginPath()
  context.arc(16, 16, 11, 0, Math.PI * 2)
  context.fill()
  return new CanvasTexture(canvas)
}

/**
 * The height slice drawn in the view: its lower and upper face as surfaces that follow the
 * ground, edged, with the box's corners joined. A face is grabbed by one of its round handles,
 * at its corners and the middles of its sides, or by its edge, which seen from the side is
 * the whole face; grabbing anywhere on it would leave no room, seen from above, to click or rotate.
 */
export class SliceBox {
  readonly group = new Group()
  private readonly surface = new BufferGeometry()
  private readonly edge = new BufferGeometry()
  private readonly faces: Record<SliceEnd, { mesh: Mesh; line: LineLoop; knobs: Points }>
  /** The handles' spots on the ground, x, y, z each. */
  private knobSpots = new Float32Array(0)
  private pixelRatio = 1
  private readonly posts = new LineSegments(new BufferGeometry(), new LineBasicMaterial({ color: FACE_COLOR, transparent: true, opacity: 0.6, depthTest: false, depthWrite: false }))
  private ground: SliceGround | undefined
  /** The edge's nodes on the ground, x, y, z each. */
  private edgeNodes = new Float32Array(0)
  private heights = { from: 0, to: 0 }
  private hovered: SliceEnd | undefined
  private off = false

  constructor() {
    const texture = knobTexture()
    const face = (): { mesh: Mesh; line: LineLoop; knobs: Points } => {
      const mesh = new Mesh(this.surface, new MeshBasicMaterial({ color: FACE_COLOR, transparent: true, opacity: FACE_OPACITY, side: DoubleSide, depthTest: false, depthWrite: false }))
      const line = new LineLoop(this.edge, new LineBasicMaterial({ color: FACE_COLOR, transparent: true, opacity: 0.9, depthTest: false, depthWrite: false }))
      const knobs = new Points(new BufferGeometry(), new PointsMaterial({
        color: FACE_COLOR, size: KNOB_SIZE, sizeAttenuation: false, map: texture, alphaTest: 0.5, depthTest: false, depthWrite: false,
      }))
      mesh.frustumCulled = line.frustumCulled = knobs.frustumCulled = false
      // The handles go over the faces and edges.
      knobs.renderOrder = 1
      this.group.add(mesh, line, knobs)
      return { mesh, line, knobs }
    }
    this.faces = { from: face(), to: face() }
    this.posts.frustumCulled = false
    this.group.add(this.posts)
    this.group.visible = false
  }

  /** The renderer's device pixels per CSS pixel, for the handles' size. */
  setPixelRatio(ratio: number) {
    this.pixelRatio = ratio
    this.paint()
  }

  /** Shows the slice over `ground` between two heights above it; without ground, hides it. */
  show(ground: SliceGround | undefined, from = 0, to = 0, off = false) {
    this.group.visible = !!ground
    if (!ground) return
    if (ground !== this.ground) this.build(ground)
    this.off = off
    if (from === this.heights.from && to === this.heights.to && this.posts.geometry.getAttribute('position')) {
      this.paint()
      return
    }
    this.heights = { from, to }
    this.faces.from.mesh.position.z = this.faces.from.line.position.z = from
    this.faces.to.mesh.position.z = this.faces.to.line.position.z = to
    const { nx, ny, z } = ground
    const columns = nx + 1
    const corners = [0, nx, ny * columns, ny * columns + nx]
    const posts = new Float32Array(corners.length * 6)
    corners.forEach((node, i) => {
      const x = ground.x0 + (node % columns) * ground.cellX
      const y = ground.y0 + Math.floor(node / columns) * ground.cellY
      posts.set([x, y, z[node] + from, x, y, z[node] + to], i * 6)
    })
    this.posts.geometry.setAttribute('position', new Float32BufferAttribute(posts, 3))
    for (const end of ['from', 'to'] as const) {
      const knobs = this.knobSpots.slice()
      for (let i = 2; i < knobs.length; i += 3) knobs[i] += this.heights[end]
      this.faces[end].knobs.geometry.setAttribute('position', new Float32BufferAttribute(knobs, 3))
    }
    this.paint()
  }

  /** The height of a face above the ground. */
  height(end: SliceEnd) {
    return this.heights[end]
  }

  /** Marks the face under the pointer, or none. */
  hover(end: SliceEnd | undefined) {
    if (end === this.hovered) return false
    this.hovered = end
    this.paint()
    return true
  }

  /**
   * The face whose handle is nearest (x, y) on screen, or else whose edge passes nearest,
   * within a few pixels, and the point grabbed there. `project` gives a position's screen
   * pixels, or undefined behind the camera.
   */
  hit(x: number, y: number, project: (x: number, y: number, z: number) => [number, number] | undefined) {
    if (!this.group.visible) return
    let best: { end: SliceEnd; point: [number, number, number]; distance: number } | undefined
    // A handle first: it is what the pointer aims at.
    const spots = this.knobSpots
    for (const end of ['from', 'to'] as const) {
      for (let i = 0; i < spots.length; i += 3) {
        const point: [number, number, number] = [spots[i], spots[i + 1], spots[i + 2] + this.heights[end]]
        const screen = project(...point)
        const distance = screen ? Math.hypot(screen[0] - x, screen[1] - y) : Infinity
        if (distance <= KNOB_REACH && (!best || distance < best.distance)) best = { end, point, distance }
      }
    }
    if (best) return { end: best.end, point: best.point }
    const reach = EDGE_REACH
    const nodes = this.edgeNodes
    const count = nodes.length / 3
    for (const end of ['from', 'to'] as const) {
      const lift = this.heights[end]
      let previous: [number, number] | undefined
      for (let i = 0; i <= count; i++) {
        const node = (i % count) * 3
        const screen = project(nodes[node], nodes[node + 1], nodes[node + 2] + lift)
        if (screen && previous) {
          const [ax, ay] = previous
          const [bx, by] = screen
          const length = (bx - ax) ** 2 + (by - ay) ** 2
          const t = length ? Math.max(0, Math.min(1, ((x - ax) * (bx - ax) + (y - ay) * (by - ay)) / length)) : 0
          const distance = Math.hypot(x - ax - t * (bx - ax), y - ay - t * (by - ay))
          if (distance <= reach && (!best || distance < best.distance)) {
            const last = ((i - 1) % count) * 3
            const at = (axis: number) => nodes[last + axis] + t * (nodes[node + axis] - nodes[last + axis])
            best = { end, point: [at(0), at(1), at(2) + lift], distance }
          }
        }
        previous = screen
      }
    }
    return best && { end: best.end, point: best.point }
  }

  private paint() {
    for (const end of ['from', 'to'] as const) {
      const strong = end === this.hovered
      ;(this.faces[end].mesh.material as MeshBasicMaterial).opacity = (strong ? HOVER_OPACITY : FACE_OPACITY) * (this.off ? 0.6 : 1)
      ;(this.faces[end].line.material as LineBasicMaterial).opacity = strong ? 1 : this.off ? 0.45 : 0.85
      const knobs = this.faces[end].knobs.material as PointsMaterial
      knobs.size = (strong ? KNOB_HOVER_SIZE : KNOB_SIZE) * this.pixelRatio
      knobs.color.setHex(strong ? HOVER_COLOR : FACE_COLOR)
    }
  }

  private build(ground: SliceGround) {
    this.ground = ground
    const { nx, ny, z } = ground
    const columns = nx + 1
    const positions = new Float32Array(columns * (ny + 1) * 3)
    for (let row = 0; row <= ny; row++) {
      for (let column = 0; column <= nx; column++) {
        const node = row * columns + column
        positions.set([ground.x0 + column * ground.cellX, ground.y0 + row * ground.cellY, z[node]], node * 3)
      }
    }
    const index = new Uint32Array(nx * ny * 6)
    for (let row = 0; row < ny; row++) {
      for (let column = 0; column < nx; column++) {
        const a = row * columns + column
        index.set([a, a + 1, a + columns, a + 1, a + columns + 1, a + columns], (row * nx + column) * 6)
      }
    }
    this.surface.setAttribute('position', new Float32BufferAttribute(positions, 3))
    this.surface.setIndex(new BufferAttribute(index, 1))
    this.surface.computeBoundingSphere()
    // The edge of the area, around the grid.
    const loop: number[] = []
    for (let column = 0; column <= nx; column++) loop.push(column)
    for (let row = 1; row <= ny; row++) loop.push(row * columns + nx)
    for (let column = nx - 1; column >= 0; column--) loop.push(ny * columns + column)
    for (let row = ny - 1; row >= 1; row--) loop.push(row * columns)
    const edge = new Float32Array(loop.length * 3)
    loop.forEach((node, i) => edge.set(positions.subarray(node * 3, node * 3 + 3), i * 3))
    this.edgeNodes = edge
    this.knobSpots = knobsOn(ground)
    this.edge.setAttribute('position', new Float32BufferAttribute(edge, 3))
    this.edge.computeBoundingSphere()
    this.heights = { from: NaN, to: NaN }
  }
}
