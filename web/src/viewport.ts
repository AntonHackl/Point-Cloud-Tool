import {
  Box3, BoxGeometry, BufferAttribute, BufferGeometry, CanvasTexture, EdgesGeometry, LineBasicMaterial, LineSegments, CylinderGeometry, DataTexture, DynamicDrawUsage, Float32BufferAttribute,
  GLSL3, Group, IntType, Matrix4, MOUSE, Mesh, MeshBasicMaterial, NoBlending, RedFormat, RGBAFormat, UnsignedByteType,
  PerspectiveCamera, Points, PointsMaterial, Quaternion, RawShaderMaterial, Scene, SRGBColorSpace,
  SphereGeometry, Vector2, Vector3, WebGLRenderer, WebGLRenderTarget,
} from 'three'
import { OrbitControls } from 'three/addons/controls/OrbitControls.js'
import { Crosshair } from './crosshair'
import { describeGpu, type GpuInfo } from './gpu'
import { Effects, type Shading } from './effects'
import { covers, ScreenGrid, type BrushOp, type ScreenMask } from './brush'
import { rasterizeLasso, type LassoPoint } from './lasso'
import { combineSelection, type SelectionOp } from './polygon'
import { CONTEXT, VISIBLE } from './focus'
import { SliceBox, type SliceEnd, type SliceGround } from './slice-box'
import { choosePivot, DEPTH_PENALTY, PIVOT_MIN_POINT_SIZE, type PivotCandidate } from './pivot'
import type { FarRange } from './far-limit'
import type { CameraView } from './api-types/CameraView'
import type { StepView } from './api-types/StepView'

export type Bounds = [[number, number, number], [number, number, number]]

/** A polygon or brush stroke as it was drawn: its screen mask, the camera at the time, and its operation. */
type StrokeGrid = { grid: ScreenGrid; matrix: Matrix4['elements']; width: number; height: number }

type LassoPolygon = {
  raster: ScreenMask
  matrix: Matrix4['elements']
  width: number
  height: number
  op: SelectionOp
}

/** A set of points, such as an object from the Segment tool (1 = in the set). */
type PointStep = { mask: Uint8Array; op: SelectionOp }

/** One step that built the selection: a polygon, a brush stroke, or a set of points. */
type SelectionStep = LassoPolygon | PointStep

/** Width of the label color texture. Group `g` sits at column `g % width`, row `g / width`. */
const labelTextureWidth = 4096
type OrbitMouseStart = Pick<MouseEvent, 'button' | 'clientX' | 'clientY' | 'ctrlKey' | 'metaKey' | 'shiftKey'>

// Clouds above this size get a sample of this many points to draw while the view
// moves. The sample is off unless ?subsample is in the URL.
const motionPointBudget = 850_000
const motionSettleMs = 30
// Diagnostic switches for ?debug sessions: skip the orbit pivot lookup, or always or never
// draw the sample while moving.
const switches = new URLSearchParams(typeof location === 'undefined' ? '' : location.search)
const skipPivotLookup = switches.has('nopivot')
const skipSubsampling = switches.has('nosubsample')
const forceSubsampling = switches.has('subsample')
/** How long after the first move of a drag its frames count as the drag start. */
const dragStartWindowMs = 400

/** The bounds of the height slice uniforms while there is none: the largest 32-bit float, about. */
const NO_SLICE = 3e38

/** How much of their color context points keep while they can be selected, at least. */
const CONTEXT_SELECTABLE_STRENGTH = 0.55

/** How far above the horizon `frameAcross` looks from, in radians (15°). */
const ACROSS_TILT = Math.PI / 12

const vertex = /* glsl */ `
  precision highp float;
  precision highp int;
  uniform mat4 modelViewMatrix;
  uniform mat4 projectionMatrix;
  uniform float pointSize;
  in vec3 position;
  // 255 visible, 128 context (drawn faded), 0 hidden.
  in float visibility;
  // The height slice: points with z outside are hidden. Measured from the ground, the
  // limits are centimetres above the ground under the point.
  uniform float sliceMin;
  uniform float sliceMax;
  uniform bool sliceGround;
  in float aboveGround;
  #ifdef PICKING
    flat out uint pointId;
  #else
    in vec3 color;
    in uint group;
    in float lassoSelected;
    // 1 for points to highlight, such as the ones an edit changed.
    in float marked;
    uniform bool showMarked;
    // Marked points are drawn even when hidden, such as points an edit moved into a hidden class.
    uniform bool markHidden;
    uniform bool useColors;
    uniform bool useLabels;
    uniform sampler2D labelColors;
    uniform sampler2D reviewedProtection;
    uniform uint protectedGroupCount;
    uniform uint selectedGroup;
    // A lasso, brush or Segment selection exists and is shown: it is tinted, the rest dimmed.
    uniform bool selectionShown;
    // Whether the points outside the selection are dimmed; not while a move waits for its destination.
    uniform bool dimOthers;
    uniform float flash;
    uniform float contextStrength;
    out vec3 pointColor;
    #ifdef LINEAR_DEPTH
      out float viewDepth;
    #endif
  #endif
  void main() {
    vec4 viewPosition = modelViewMatrix * vec4(position, 1.0);
    gl_Position = projectionMatrix * viewPosition;
    gl_PointSize = pointSize;
    #ifdef LINEAR_DEPTH
      viewDepth = -viewPosition.z;
    #endif
    float sliceHeight = sliceGround ? aboveGround : position.z;
    bool sliced = sliceHeight < sliceMin || sliceHeight > sliceMax;
    #ifdef PICKING
      pointId = uint(gl_VertexID) + 1u;
      // Hidden and context points can't be clicked and don't count for the orbit pivot.
      if (visibility < 200.0 || sliced) gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    #else
      bool marking = showMarked && marked > 0.5;
      // Context at strength 0 is not drawn, except points that are selected or highlighted.
      bool gone = visibility < 200.0 && contextStrength <= 0.0 && !marking && lassoSelected < 0.5;
      // Points outside the height slice are hidden like hidden points.
      if (((visibility < 0.5 || sliced) && !(marking && markHidden)) || gone) {
        gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
        return;
      }
      // Highlighted points are drawn larger, so they stand out even where they are sparse.
      if (marking) gl_PointSize = pointSize * 1.6;
      if (useLabels) {
        uint width = uint(${labelTextureWidth});
        pointColor = texelFetch(labelColors, ivec2(int(group % width), int(group / width)), 0).rgb;
      } else {
        pointColor = useColors ? color : vec3(0.55, 0.59, 0.62);
      }
      if (group < protectedGroupCount) {
        uint width = uint(${labelTextureWidth});
        if (texelFetch(reviewedProtection, ivec2(int(group % width), int(group / width)), 0).r > 0.0) {
          float grey = dot(pointColor, vec3(0.299, 0.587, 0.114));
          pointColor = mix(pointColor, vec3(grey), 0.35);
        }
      }
      bool inSelection = selectionShown && lassoSelected > 0.5 && lassoSelected < 1.5;
      // Context is faded on its own; dimming it for the selected instance too would make it black.
      if (visibility > 200.0 && !showMarked) {
        if (selectionShown) {
          // The selection stands out by brightness, so its points can keep their colors.
          if (!inSelection && dimOthers) pointColor *= 0.45;
        } else if (selectedGroup != 0u) {
          // Label colors already tell instances apart, so the selected one keeps its color.
          vec3 selected = useLabels ? pointColor : vec3(1.0, 0.83, 0.37);
          pointColor = group == selectedGroup ? selected : pointColor * 0.40;
        }
      }
      if (marking) {
        // Highlighted points: their color, lifted toward a warm white, even in context.
        pointColor = mix(pointColor, vec3(1.0, 0.92, 0.6), 0.45);
      } else if (visibility < 200.0) {
        // Context: dark and greyish, with a trace of its color, so neighbours stay apart.
        float grey = dot(pointColor, vec3(0.299, 0.587, 0.114));
        pointColor = mix(vec3(0.051, 0.090, 0.114), mix(vec3(grey), pointColor, 0.45), max(contextStrength, 0.0));
        if (showMarked) pointColor *= 0.6;
      } else if (showMarked) {
        // Everything else turns dark grey, so the highlighted points are the only color in view.
        pointColor = vec3(dot(pointColor, vec3(0.299, 0.587, 0.114)) * 0.3 + 0.03);
      }
      if (lassoSelected > 1.5) pointColor = mix(pointColor, vec3(1.0), flash);
      // Tinted, not replaced: the labels and the shape inside the selection stay readable.
      else if (inSelection) pointColor = mix(mix(pointColor, vec3(1.0, 0.42, 0.72), 0.22), vec3(1.0), 0.12);
    #endif
  }
`

const fragment = `
  precision highp float;
  precision highp int;
  #ifdef PICKING
    flat in uint pointId;
  #else
    in vec3 pointColor;
  #endif
  #ifdef LINEAR_DEPTH
    // For eye-dome lighting: the distance from the camera plane in metres, beside the color.
    in float viewDepth;
    layout(location = 0) out vec4 outColor;
    layout(location = 1) out vec4 outDepth;
  #else
    out vec4 outColor;
  #endif
  void main() {
    vec2 centered = gl_PointCoord - vec2(0.5);
    if (dot(centered, centered) > 0.25) discard;
    #ifdef PICKING
      uvec4 bytes = (uvec4(pointId) >> uvec4(0u, 8u, 16u, 24u)) & uvec4(255u);
      outColor = vec4(bytes) / 255.0;
    #else
      outColor = vec4(pointColor, 1.0);
      #ifdef LINEAR_DEPTH
        outDepth = vec4(viewDepth, 0.0, 0.0, 1.0);
      #endif
    #endif
  }
`

function createPivotMarker() {
  const marker = new Group()
  const shaft = new CylinderGeometry(0.028, 0.028, 1, 8)
  const up = new Vector3(0, 1, 0)
  const axes = [
    { direction: new Vector3(1, 0, 0), color: 0xff826f },
    { direction: new Vector3(0, 1, 0), color: 0xa2e5d1 },
    { direction: new Vector3(0, 0, 1), color: 0x79baff },
  ]
  for (const { direction, color } of axes) {
    const arm = new Mesh(shaft, new MeshBasicMaterial({ color }))
    // Rotate around the cylinder's center so both ends stay equidistant from the pivot.
    arm.quaternion.setFromUnitVectors(up, direction)
    marker.add(arm)
  }
  marker.add(new Mesh(new SphereGeometry(0.08, 12, 8), new MeshBasicMaterial({ color: 0xfff4d5 })))
  marker.visible = false
  return marker
}

/** Round markers drawn over everything, for the Segment tool's clicks. */
function createClickMarkers() {
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = 32
  const context = canvas.getContext('2d')!
  context.fillStyle = '#0d171d'
  context.beginPath()
  context.arc(16, 16, 15, 0, Math.PI * 2)
  context.fill()
  context.fillStyle = '#7cf0a0'
  context.beginPath()
  context.arc(16, 16, 10, 0, Math.PI * 2)
  context.fill()
  const material = new PointsMaterial({
    size: 14, sizeAttenuation: false, map: new CanvasTexture(canvas), alphaTest: 0.5, depthTest: false, depthWrite: false,
  })
  const markers = new Points(new BufferGeometry(), material)
  markers.frustumCulled = false
  markers.visible = false
  return markers
}

export class Viewport {
  // Ask for the faster GPU on computers with two. Browsers may ignore this; see the README.
  private readonly renderer = new WebGLRenderer({ alpha: false, powerPreference: 'high-performance' })
  private readonly camera = new PerspectiveCamera(48, 1, 0.01, 1000)
  private readonly viewCamera = this.camera.clone()
  private readonly viewRotation = new Quaternion()
  private readonly scene = new Scene()
  private readonly pickScene = new Scene()
  /** Drawn over the points after any shading: the orbit pivot marker. */
  private readonly overlayScene = new Scene()
  /** Eye-dome lighting and ambient occlusion, while either is on. */
  private effects: Effects | undefined
  private shading: Shading = {}
  private readonly controls: OrbitControls
  private readonly target = new WebGLRenderTarget(1, 1)
  private readonly display = this.material(false)
  private readonly picking = this.material(true)
  private readonly drawingSize = new Vector2()
  private readonly centerCrosshair: Crosshair
  private readonly pivotMarker = createPivotMarker()
  private readonly clickMarkers = createClickMarkers()
  /** The Segment tool's tile, shown with ?debug. */
  /** Boxes drawn over the cloud, such as the Segment tool's tiles with `?debug`. */
  private readonly outlines = new Group()
  private readonly outlineGeometry = new EdgesGeometry(new BoxGeometry(1, 1, 1))
  /** The height slice's faces, which can be dragged, while the Height panel is open. */
  private readonly sliceBox = new SliceBox()
  /** A face of the slice being dragged: its height when grabbed, where, and its screen pixels per metre up. */
  private shownSlice: [SliceGround | undefined, number, number, boolean] | undefined
  private sliceDrag: { end: SliceEnd; pointer: number; x: number; y: number; height: number; up: [number, number]; across: number } | undefined
  private geometry: BufferGeometry | undefined
  private motionGeometry: BufferGeometry | undefined
  private readonly lassoMask = document.createElement('canvas').getContext('2d', { willReadFrequently: true })
  /** The polygons, strokes and point sets that make up the selection, replayed when the filter changes. */
  private lassoPolygons: SelectionStep[] = []
  /** Result through the last completed step, separate from brush previews and flashes on the GPU attribute. */
  private selectionCache: { last: SelectionStep; visibility: number; mask: Uint8Array } | undefined
  /** Points the steps start from instead of nothing, after `setSelection`. */
  private selectionBase: Uint32Array | undefined
  private lassoTool = false
  /** Context points can be selected, to extend the scope. */
  private contextSelectable = false
  private protectedGroups?: Uint8Array
  private protectionFocus = 0
  /** How much of their color context points keep, from 0 (not drawn) to 1. */
  private contextStrength = 0.32
  /** The brush stroke in progress: the visible points on screen and the camera when it started. */
  private stroke: StrokeGrid | undefined
  /** The last stroke's grid, reused while the camera, size, and visibility stay the same. */
  private strokeCache: { grid: StrokeGrid; visibility: number } | undefined
  /** Counts visibility changes for the stroke grid and selection. */
  private visibilityRevision = 0
  private lassoCount = 0
  /** Counts every change of the selection, so what is derived from it can be cached. */
  selectionRevision = 0
  /** A brush stroke in progress painted points, which count only once the stroke ends. */
  private strokePainted = false
  /** While true, the selection is drawn like the other points, to see the colors under it. */
  private peeking = false
  private flashRevision = 0
  private motionTimer: number | undefined
  private orbitRevision = 0
  private points: Points | undefined
  private pickPoints: Points | undefined
  private radius = 1
  private frameRequested = false
  private motionFrameRequested = false
  private lastMotionFrame: number | undefined
  /** When the oldest unanswered draw request was made, to measure frame delays without idle time. */
  private drawRequestedAt = 0
  private slowestFrame = 0
  private dragStartedAt: number | undefined
  private awaitingFirstMove = false
  private dragStartSlowest = 0
  private pivotLookupMs: number | undefined
  private motionSampleStart = 0
  private motionFrameCount = 0
  private readonly reducedDetail = forceSubsampling
  private readonly motionHistory: number[] = []
  private readonly frameRateLabel: HTMLElement
  private readonly frameRateStart: HTMLElement
  private readonly frameRateDetail: HTMLElement
  private readonly frameRateScale: HTMLElement
  private readonly frameRateBars: HTMLElement
  private pickQueue: Promise<unknown> = Promise.resolve()
  /** Point diameter in CSS pixels. */
  private pointSize = 3
  /** The depth limit of the Lasso and Brush tools in metres, if any. */
  private farLimit: number | undefined
  /**
   * The values the height slice keeps, undefined keeping all: z values as 32-bit floats like
   * the positions, or measured from the ground, centimetres above it as in `sliceGround`.
   */
  private heightLimits: { min: number; max: number } | undefined
  /** Each point's height above the ground in centimetres, while the height slice is measured from the ground. */
  private sliceGround: Uint16Array | undefined
  /** Called when the camera moves, for controls that depend on the view. */
  onViewChange: (() => void) | undefined
  /** Called while a face of the height slice is dragged, with its height, and once more when it is let go. */
  onSliceDrag: ((end: SliceEnd, height: number, done: boolean, x: number, y: number) => void) | undefined

  constructor(
    private readonly container: HTMLElement,
    private readonly frameRate: HTMLElement,
    onClick: (x: number, y: number, event: PointerEvent) => void,
  ) {
    this.frameRateLabel = frameRate.querySelector<HTMLElement>('#frame-rate-label')!
    this.frameRateStart = frameRate.querySelector<HTMLElement>('#frame-rate-start')!
    this.frameRateDetail = frameRate.querySelector<HTMLElement>('#frame-rate-detail')!
    this.frameRateScale = frameRate.querySelector<HTMLElement>('#frame-rate-scale')!
    this.frameRateBars = frameRate.querySelector<HTMLElement>('#frame-rate-bars')!
    this.renderer.outputColorSpace = SRGBColorSpace
    this.renderer.setClearColor(0x0d171d)
    this.renderer.domElement.setAttribute('aria-label', 'Point cloud canvas')
    container.append(this.renderer.domElement)
    this.centerCrosshair = new Crosshair(container.querySelector<HTMLCanvasElement>('#pivot-crosshair')!, 6, 1, '#fff4d5')
    this.outlines.visible = false
    this.overlayScene.add(this.pivotMarker, this.clickMarkers, this.outlines, this.sliceBox.group)
    this.camera.up.set(0, 0, 1)
    this.controls = new OrbitControls(this.camera, this.renderer.domElement)
    // The middle button always orbits, so it works the same in the view and in the Lasso and Brush tools.
    this.controls.mouseButtons.MIDDLE = MOUSE.ROTATE
    this.controls.enableDamping = true
    this.controls.dampingFactor = 0.5
    this.controls.addEventListener('change', () => {
      this.draw(true)
      this.onViewChange?.()
    })
    new ResizeObserver(() => this.resize()).observe(container)
    this.resize()

    const canvas = this.renderer.domElement
    // A face of the height slice is grabbed before the tools and the camera see the press:
    // these run first on the container, so the Lasso, the Brush and the orbit never start.
    container.addEventListener('pointerdown', event => {
      if (event.button !== 0 || event.pointerType === 'touch' || event.target !== canvas) return
      const grab = this.sliceHit(event)
      if (!grab) return
      event.stopImmediatePropagation()
      event.preventDefault()
      this.sliceDrag = { ...grab, pointer: event.pointerId, x: event.clientX, y: event.clientY }
      try {
        container.setPointerCapture(event.pointerId)
      } catch {
        // Without capture, the drag ends at the edge of the view.
      }
    }, { capture: true })
    container.addEventListener('pointermove', event => {
      const drag = this.sliceDrag
      if (drag && drag.pointer === event.pointerId) {
        event.stopImmediatePropagation()
        this.onSliceDrag?.(drag.end, this.sliceDragHeight(drag, event), false, event.clientX, event.clientY)
        return
      }
      if (event.buttons || event.target !== canvas) return
      const end = this.sliceHit(event)?.end
      canvas.style.cursor = end ? 'ns-resize' : ''
      if (this.sliceBox.hover(end)) this.draw()
    }, { capture: true })
    const endSliceDrag = (event: PointerEvent) => {
      const drag = this.sliceDrag
      if (!drag || drag.pointer !== event.pointerId) return
      event.stopImmediatePropagation()
      this.sliceDrag = undefined
      this.onSliceDrag?.(drag.end, this.sliceDragHeight(drag, event), true, event.clientX, event.clientY)
    }
    container.addEventListener('pointerup', endSliceDrag, { capture: true })
    container.addEventListener('pointercancel', endSliceDrag, { capture: true })
    let start: { x: number; y: number; id: number } | undefined
    let orbit: { pointer: number; revision: number; started: boolean; point?: number } | undefined
    let mousePointer: number | undefined
    let mouseButtons: number[] = []
    const touchPointers = new Set<number>()
    const beginOrbit = (pointer?: number) => {
      orbit = undefined
      if (pointer === undefined || !this.geometry || skipPivotLookup) return
      const lookupStart = performance.now()
      const gesture = { pointer, revision: this.orbitRevision, started: false, point: undefined as number | undefined }
      orbit = gesture
      void this.findOrbitPoint().then(point => {
        this.pivotLookupMs = performance.now() - lookupStart
        if (orbit !== gesture || gesture.revision !== this.orbitRevision || point === undefined) return
        gesture.point = point
        if (gesture.started) {
          this.setOrbitPivot(point)
          this.draw(true)
        }
      }).catch(() => {
        // Keep the existing pivot if the GPU lookup fails.
      })
    }
    const startMouseMode = (event: OrbitMouseStart, pointer: number) => {
      const modified = event.ctrlKey || event.metaKey || event.shiftKey
      // The middle button always orbits. In the Lasso tool, left clicks place corners.
      const rotates = event.button === 1 || (!this.lassoTool && (modified ? event.button === 2 : event.button === 0))
      beginOrbit(rotates ? pointer : undefined)
    }
    const switchMouseMode = (event: MouseEvent, button: number) => {
      if (mousePointer === undefined || !this.controls.enabled) return
      start = undefined
      this.setPivotVisible(false)
      const mouse: OrbitMouseStart = {
        button, clientX: event.clientX, clientY: event.clientY,
        ctrlKey: event.ctrlKey, metaKey: event.metaKey, shiftKey: event.shiftKey,
      }
      // OrbitControls only handles the first pointerdown. Reuse its mouse-mode setup
      // to reset the drag origin when a second button takes over the same pointer.
      const controls = this.controls as OrbitControls & { _onMouseDown(event: OrbitMouseStart): void }
      controls._onMouseDown(mouse)
      startMouseMode(mouse, mousePointer)
    }
    canvas.addEventListener('pointerdown', event => {
      this.awaitingFirstMove = true
      this.setPivotVisible(false)
      start = event.button === 0 && event.isPrimary ? { x: event.clientX, y: event.clientY, id: event.pointerId } : undefined
      if (event.pointerType === 'touch') {
        touchPointers.add(event.pointerId)
        beginOrbit(touchPointers.size === 1 ? event.pointerId : undefined)
      } else {
        if (event.pointerType === 'mouse') {
          mousePointer = event.pointerId
          mouseButtons = [event.button]
        }
        startMouseMode(event, event.pointerId)
      }
    })
    window.addEventListener('mousedown', event => {
      if (mousePointer === undefined || event.button > 2 || mouseButtons.includes(event.button)) return
      mouseButtons.push(event.button)
      switchMouseMode(event, event.button)
    })
    window.addEventListener('mouseup', event => {
      if (mousePointer === undefined) return
      const previous = mouseButtons.at(-1)
      mouseButtons = mouseButtons.filter(button => button !== event.button)
      const current = mouseButtons.at(-1)
      if (current !== undefined && previous !== current) switchMouseMode(event, current)
    })
    canvas.addEventListener('pointermove', event => {
      if (this.awaitingFirstMove && event.buttons) {
        this.awaitingFirstMove = false
        this.dragStartedAt = performance.now()
        this.dragStartSlowest = 0
      }
      if (!orbit || event.pointerId !== orbit.pointer || orbit.started || orbit.revision !== this.orbitRevision) return
      orbit.started = true
      if (orbit.point !== undefined) this.setOrbitPivot(orbit.point)
      this.setPivotVisible(true)
    })
    const endOrbit = (event: PointerEvent) => {
      this.setPivotVisible(false)
      if (event.pointerType === 'touch') {
        touchPointers.delete(event.pointerId)
        beginOrbit(touchPointers.size === 1 ? touchPointers.values().next().value : undefined)
      } else {
        orbit = undefined
        mousePointer = undefined
        mouseButtons = []
      }
    }
    canvas.addEventListener('pointercancel', event => {
      endOrbit(event)
      start = undefined
    })
    canvas.addEventListener('pointerup', event => {
      endOrbit(event)
      if (start?.id === event.pointerId && Math.hypot(event.clientX - start.x, event.clientY - start.y) <= 4) {
        onClick(event.clientX, event.clientY, event)
      }
      start = undefined
    })
  }

  private material(picking: boolean) {
    return new RawShaderMaterial({
      glslVersion: GLSL3,
      defines: picking ? { PICKING: 1 } : {},
      vertexShader: vertex,
      fragmentShader: fragment,
      blending: NoBlending,
      uniforms: {
        pointSize: { value: 3 },
        useColors: { value: false },
        useLabels: { value: false },
        labelColors: { value: null as DataTexture | null },
        reviewedProtection: { value: null as DataTexture | null },
        protectedGroupCount: { value: 0 },
        selectedGroup: { value: 0 },
        selectionShown: { value: false },
        dimOthers: { value: true },
        flash: { value: 0 },
        contextStrength: { value: 0.32 },
        showMarked: { value: false },
        markHidden: { value: false },
        sliceMin: { value: -NO_SLICE },
        sliceMax: { value: NO_SLICE },
        sliceGround: { value: false },
      },
    })
  }

  private resize() {
    this.orbitRevision++
    const width = Math.max(1, this.container.clientWidth)
    const height = Math.max(1, this.container.clientHeight)
    const ratio = Math.min(window.devicePixelRatio || 1, 2)
    this.renderer.setPixelRatio(ratio)
    this.renderer.setSize(width, height)
    this.renderer.getDrawingBufferSize(this.drawingSize)
    const viewport = this.container.getBoundingClientRect()
    this.centerCrosshair.place(viewport.width / 2, viewport.height / 2, viewport)
    this.applyPointSize()
    this.effects?.setSize(this.drawingSize.x, this.drawingSize.y)
    this.effects?.setShading(this.shading, ratio)
    this.camera.aspect = width / height
    this.camera.updateProjectionMatrix()
    this.viewCamera.copy(this.camera)
    this.applyFarLimit()
    this.draw()
  }

  /** Sets the point diameter in CSS pixels. Clicks and the orbit pivot use the same size. */
  setPointSize(size: number) {
    if (size === this.pointSize) return
    this.pointSize = size
    this.applyPointSize()
    this.draw()
  }

  private applyPointSize() {
    const size = this.pointSize * this.renderer.getPixelRatio()
    this.display.uniforms.pointSize.value = size
    this.picking.uniforms.pointSize.value = size
  }

  /**
   * Turns eye-dome lighting and ambient occlusion on with their options, or off.
   * Returns false when the GPU can't render the depth they need, and leaves both off.
   */
  setShading(shading: Shading) {
    const on = !!(shading.edl || shading.ssao)
    if (on && !this.effects) {
      if (!Effects.supported(this.renderer)) return false
      this.effects = new Effects()
      this.effects.setSize(this.drawingSize.x, this.drawingSize.y)
      // The points also write their depth while shading is on.
      this.display.defines.LINEAR_DEPTH = 1
      this.display.needsUpdate = true
    } else if (!on && this.effects) {
      this.effects.dispose()
      this.effects = undefined
      delete this.display.defines.LINEAR_DEPTH
      this.display.needsUpdate = true
    }
    this.shading = shading
    this.effects?.setShading(shading, this.renderer.getPixelRatio())
    this.draw()
    return true
  }

  setCloud(positions: Float32Array, bounds: Bounds, colors?: Uint8Array) {
    if (this.points) this.scene.remove(this.points)
    if (this.pickPoints) this.pickScene.remove(this.pickPoints)
    this.motionGeometry?.dispose()
    this.geometry?.dispose()
    this.geometry = new BufferGeometry()
    this.geometry.setAttribute('position', new BufferAttribute(positions, 3))
    const count = positions.length / 3
    this.geometry.setAttribute('color', new BufferAttribute(colors ?? new Uint8Array(positions.length), 3, true))
    this.geometry.setAttribute('group', this.groupAttribute(new Uint32Array(count)))
    this.geometry.setAttribute('lassoSelected', new BufferAttribute(new Uint8Array(count), 1).setUsage(DynamicDrawUsage))
    this.geometry.setAttribute('marked', new BufferAttribute(new Uint8Array(count), 1).setUsage(DynamicDrawUsage))
    this.geometry.setAttribute('visibility', new BufferAttribute(new Uint8Array(count).fill(255), 1).setUsage(DynamicDrawUsage))
    this.geometry.setAttribute('aboveGround', new BufferAttribute(new Uint16Array(count), 1))
    this.lassoPolygons = []
    this.selectionBase = undefined
    this.selectionCache = undefined
    this.lassoCount = 0
    this.strokeCache = undefined
    this.heightLimits = undefined
    this.sliceGround = undefined
    this.applyHeightLimits()
    this.motionGeometry = this.createMotionGeometry(this.geometry, count)
    this.display.uniforms.useColors.value = colors !== undefined
    this.display.uniforms.selectedGroup.value = 0
    this.display.uniforms.showMarked.value = false
    this.points = new Points(this.geometry, this.display)
    this.pickPoints = new Points(this.geometry, this.picking)
    this.scene.add(this.points)
    this.pickScene.add(this.pickPoints)
    this.radius = Math.max(Math.hypot(...bounds[1].map((max, axis) => max - bounds[0][axis])) / 2, 0.001)
    this.motionHistory.length = 0
    this.frameRateBars.replaceChildren()
    this.frameRateScale.textContent = '60'
    this.frameRateLabel.textContent = 'Move view to measure FPS'
    this.showDetail(this.reducedDetail && this.motionGeometry ? `sample of ${this.motionPointCount()} points` : 'all points')
    this.reset()
  }

  private createMotionGeometry(full: BufferGeometry, pointCount: number) {
    if (pointCount <= motionPointBudget || skipSubsampling) return

    const stride = Math.ceil(pointCount / motionPointBudget)
    const indices = new Uint32Array(Math.ceil(pointCount / stride))
    for (let i = 0; i < indices.length; i++) {
      const start = i * stride
      const length = Math.min(stride, pointCount - start)
      // Vary the offset so periodically ordered scans don't produce a striped preview.
      const offset = (Math.imul(i + 1, 0x9e3779b1) >>> 16) % length
      indices[i] = start + offset
    }
    const preview = new BufferGeometry()
    for (const [name, attribute] of Object.entries(full.attributes)) preview.setAttribute(name, attribute)
    preview.setIndex(new BufferAttribute(indices, 1))
    full.computeBoundingSphere()
    preview.boundingSphere = full.boundingSphere
    return preview
  }

  /** The GPU the browser renders with. */
  get gpu(): GpuInfo {
    return describeGpu(this.renderer.getContext())
  }

  reset() {
    this.frame(new Vector3(), this.radius, new Vector3(1, -1, 0.8).normalize())
  }

  /** Where the camera is, for `setCameraView` to bring back. */
  cameraView(): CameraView {
    const [x, y, z, w] = this.viewRotation.toArray()
    return {
      position: this.camera.position.toArray(),
      target: this.controls.target.toArray(),
      rotation: [x, y, z, w],
    }
  }

  /**
   * The view the lasso and the brush select through now, for the source of a
   * selection step: the camera, the exact view-projection matrix, and the view's size.
   */
  stepView(): StepView {
    const width = this.container.clientWidth
    const height = this.container.clientHeight
    const camera = this.syncViewCamera()
    camera.updateMatrixWorld()
    const matrix = new Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse).elements
    return {
      camera: this.cameraView(), matrix: [...matrix], width, height, fov: camera.fov, near: camera.near, far: camera.far,
    }
  }

  /** How many points the lasso and the brush could select now. */
  selectableCount() {
    if (!this.geometry) return 0
    const visibility = this.geometry.getAttribute('visibility').array
    const groups = this.geometry.getAttribute('group').array
    const xyz = this.positions
    let count = 0
    if (xyz) for (let i = 0; i < visibility.length; i++) if (this.selectable(visibility, xyz, groups, i)) count++
    return count
  }

  /** The points the lasso and the brush could take now, in order, as for Ctrl+A. */
  selectablePoints() {
    if (!this.geometry || !this.positions) return new Uint32Array(0)
    const visibility = this.geometry.getAttribute('visibility').array
    const groups = this.geometry.getAttribute('group').array
    const xyz = this.positions
    const points = new Uint32Array(visibility.length)
    let count = 0
    for (let i = 0; i < visibility.length; i++) if (this.selectable(visibility, xyz, groups, i)) points[count++] = i
    return points.slice(0, count)
  }

  /** The depth limit the lasso and the brush keep to now, if any. */
  activeFarLimit() {
    return this.lassoTool ? this.farLimit : undefined
  }

  /** Puts the camera back where `cameraView` found it. */
  setCameraView(view: CameraView) {
    const target = new Vector3(...view.target)
    const offset = new Vector3(...view.position).sub(target)
    const distance = offset.length()
    if (!(distance > 0)) return
    // As `frame` does, with the radius that puts the camera at this distance.
    const fov = Math.atan(Math.tan(this.camera.fov * Math.PI / 360) * Math.min(1, this.camera.aspect))
    this.frame(target, distance * Math.sin(fov) / 1.12, offset.normalize())
    this.controls.minDistance = Math.min(this.radius / 80, distance)
    this.viewRotation.fromArray(view.rotation).normalize()
    this.draw()
  }

  focusTree(group: number) {
    if (!this.geometry) return
    const groups = this.geometry.getAttribute('group').array
    const positions = this.geometry.getAttribute('position').array
    const bounds = new Box3()
    const point = new Vector3()
    for (let i = 0; i < groups.length; i++) {
      if (groups[i] === group) bounds.expandByPoint(point.fromArray(positions, i * 3))
    }
    if (bounds.isEmpty()) return
    const radius = Math.max(bounds.getSize(point).length() / 2, this.radius / 50)
    const direction = this.syncViewCamera().getWorldDirection(new Vector3()).negate()
    this.frame(bounds.getCenter(point), radius, direction)
  }

  private frame(center: Vector3, radius: number, direction: Vector3) {
    this.orbitRevision++
    this.viewRotation.identity()
    // Consume any remaining drag momentum before applying the reset pose.
    this.controls.enableDamping = false
    this.controls.update()
    this.controls.enableDamping = true
    const fov = Math.atan(Math.tan(this.camera.fov * Math.PI / 360) * Math.min(1, this.camera.aspect))
    const distance = radius * 1.12 / Math.sin(fov)
    this.camera.near = radius / 1000
    this.camera.far = distance + this.radius * 150
    this.camera.updateProjectionMatrix()
    this.viewCamera.copy(this.camera)
    this.applyFarLimit()
    this.controls.minDistance = radius / 80
    this.controls.maxDistance = this.radius * 100
    this.controls.target.copy(center)
    this.camera.position.copy(center).addScaledVector(direction, distance)
    this.controls.update()
    this.motionFrameRequested = false
    this.lastMotionFrame = undefined
    window.clearTimeout(this.motionTimer)
    this.motionTimer = undefined
    this.draw()
    this.onViewChange?.()
  }

  /**
   * Sets the color of each group as RGBA bytes, starting at group 0, and shows
   * points in their group's color. The colors follow every later `setGroups`.
   */
  setLabelColors(colors: Uint8Array) {
    const groups = Math.max(1, colors.length / 4)
    const width = Math.min(groups, labelTextureWidth)
    const height = Math.ceil(groups / labelTextureWidth)
    const data = new Uint8Array(width * height * 4)
    data.set(colors)
    const previous = this.display.uniforms.labelColors.value
    const texture = new DataTexture(data, width, height, RGBAFormat, UnsignedByteType)
    texture.needsUpdate = true
    this.display.uniforms.labelColors.value = texture
    previous?.dispose()
    this.draw()
  }

  /** Switches between label colors and the per-point colors from `setColors`. */
  showLabels(show: boolean) {
    const usable = show && this.display.uniforms.labelColors.value !== null
    if (this.display.uniforms.useLabels.value === usable) return
    this.display.uniforms.useLabels.value = usable
    this.draw()
  }

  /**
   * Highlights these points and dims the rest, or ends the highlight. With `hidden`,
   * highlighted points are drawn even where their class or the focus hides them.
   */
  setMarked(points?: Uint32Array, hidden = false) {
    if (!this.geometry) return
    const attribute = this.geometry.getAttribute('marked')
    const marks = attribute.array as Uint8Array
    marks.fill(0)
    if (points) for (const point of points) marks[point] = 1
    attribute.needsUpdate = true
    this.display.uniforms.showMarked.value = !!points
    this.display.uniforms.markHidden.value = hidden
    this.draw()
  }

  /** Sets how much of their color context points keep, from 0 (not drawn) to 1. */
  setContextStrength(strength: number) {
    this.contextStrength = strength
    this.applyContextStrength()
  }

  private applyContextStrength() {
    // While they can be selected, context points must be easy to see.
    this.display.uniforms.contextStrength.value = this.contextSelectable
      ? Math.max(this.contextStrength, CONTEXT_SELECTABLE_STRENGTH) : this.contextStrength
    this.draw()
  }

  /** Briefly brightens the points, for example after an edit changed them. */
  flash(points: Uint32Array) {
    if (!this.geometry || !points.length) return
    const attribute = this.geometry.getAttribute('lassoSelected')
    const marks = attribute.array
    for (const point of points) if (!marks[point]) marks[point] = 2
    attribute.needsUpdate = true
    const flash = ++this.flashRevision
    const start = performance.now()
    const step = () => {
      if (flash !== this.flashRevision) return
      const progress = (performance.now() - start) / 600
      this.display.uniforms.flash.value = Math.max(0, 0.85 * (1 - progress))
      if (progress < 1) {
        requestAnimationFrame(step)
      } else {
        for (const point of points) if (marks[point] === 2) marks[point] = 0
        attribute.needsUpdate = true
      }
      this.draw()
    }
    step()
  }

  setColors(colors?: Uint8Array) {
    if (colors && this.geometry) {
      const attribute = this.geometry.getAttribute('color')
      attribute.array.set(colors)
      attribute.needsUpdate = true
    }
    this.display.uniforms.useColors.value = colors !== undefined
    this.draw()
  }

  private groupAttribute(values: Uint32Array) {
    const attribute = new BufferAttribute(values, 1)
    attribute.gpuType = IntType
    return attribute
  }

  setGroups(groups: Uint32Array) {
    if (!this.geometry) return
    const attribute = this.geometry.getAttribute('group')
    attribute.array.set(groups)
    attribute.needsUpdate = true
    this.draw()
  }

  highlight(group: number) {
    this.display.uniforms.selectedGroup.value = group
    this.draw()
  }

  /**
   * Sets per point whether it is visible (255), context (128), or hidden (0).
   * Without states, every point is visible. The selection keeps only points that
   * stay selectable, and it never grows: see `freezeSelection`.
   */
  setVisibility(states?: Uint8Array) {
    if (!this.geometry) return 0
    this.freezeSelection()
    const attribute = this.geometry.getAttribute('visibility')
    const values = attribute.array as Uint8Array
    if (states) values.set(states)
    else values.fill(255)
    this.visibilityRevision++
    attribute.needsUpdate = true
    this.draw()
    return this.lassoPolygons.length || this.selectionBase ? this.filterLasso() : this.lassoCount
  }

  get positions(): Float32Array | undefined {
    return this.geometry?.getAttribute('position').array as Float32Array | undefined
  }

  /** Frames a box from the current viewing direction. */
  frameBox(min: readonly number[], max: readonly number[]) {
    const center = new Vector3(...min).add(new Vector3(...max)).multiplyScalar(0.5)
    const radius = Math.max(new Vector3(...max).sub(new Vector3(...min)).length() / 2, this.radius / 50)
    const direction = this.syncViewCamera().getWorldDirection(new Vector3()).negate()
    this.frame(center, radius, direction)
  }

  /**
   * Frames a box from the side, looking across the line from `a` to `b` (x, y), so that two
   * stems there stand side by side rather than one behind the other: from the side the camera
   * is on, a little from above.
   */
  frameAcross(min: readonly number[], max: readonly number[], a: readonly number[], b: readonly number[]) {
    const along = new Vector3(b[0] - a[0], b[1] - a[1], 0)
    if (along.lengthSq() < 1e-6) return this.frameBox(min, max)
    along.normalize()
    const side = new Vector3(-along.y, along.x, 0)
    const toCamera = this.syncViewCamera().getWorldDirection(new Vector3()).negate()
    if (side.dot(toCamera) < 0) side.negate()
    const direction = side.multiplyScalar(Math.cos(ACROSS_TILT)).add(new Vector3(0, 0, Math.sin(ACROSS_TILT)))
    const center = new Vector3(...min).add(new Vector3(...max)).multiplyScalar(0.5)
    const radius = Math.max(new Vector3(...max).sub(new Vector3(...min)).length() / 2, this.radius / 50)
    this.frame(center, radius, direction.normalize())
  }

  /** Looks straight down at the orbit target, or horizontally from the current side. */
  viewFrom(side: 'top' | 'side') {
    const target = this.controls.target.clone()
    const offset = this.camera.position.clone().sub(target)
    const distance = offset.length()
    // Straight down needs a tiny tilt, since the camera's up direction is +z.
    const direction = side === 'top' ? new Vector3(0, -0.001, 1) : new Vector3(offset.x, offset.y, 0)
    if (direction.lengthSq() < 1e-12) direction.set(1, 0, 0)
    direction.normalize()
    this.orbitRevision++
    this.viewRotation.identity()
    this.camera.position.copy(target).addScaledVector(direction, distance)
    this.controls.update()
    this.draw()
    this.onViewChange?.()
  }

  /** The bounds of the selected points, if any. */
  selectionBox() {
    const mask = this.geometry?.getAttribute('lassoSelected').array
    const xyz = this.positions
    if (!mask || !xyz || !this.lassoCount) return
    const min = [Infinity, Infinity, Infinity]
    const max = [-Infinity, -Infinity, -Infinity]
    for (let point = 0; point < mask.length; point++) {
      if (mask[point] !== 1) continue
      for (let axis = 0; axis < 3; axis++) {
        const value = xyz[point * 3 + axis]
        if (value < min[axis]) min[axis] = value
        if (value > max[axis]) max[axis] = value
      }
    }
    return { min, max }
  }

  /**
   * Lets the lasso and the brush select context points, which are then drawn a
   * little brighter. Turning it off drops them from the selection.
   */
  setContextSelectable(selectable: boolean) {
    if (selectable === this.contextSelectable) return this.lassoCount
    this.freezeSelection()
    this.contextSelectable = selectable
    this.visibilityRevision++
    this.applyContextStrength()
    return this.lassoPolygons.length || this.selectionBase ? this.filterLasso() : this.lassoCount
  }

  /** Applies a group mask to the renderer and all point selections. */
  setProtectedGroups(mask: Uint8Array | undefined, focus = 0) {
    const previous = this.protectedGroups
    const same = mask === previous || (mask && previous && mask.length === previous.length
      && mask.every((value, i) => value === previous[i]))
    if (!same || focus !== this.protectionFocus) this.visibilityRevision++
    this.protectionFocus = focus
    if (same) return this.lassoCount

    this.freezeSelection()
    this.protectedGroups = mask
    const { reviewedProtection, protectedGroupCount } = this.display.uniforms
    reviewedProtection.value?.dispose()
    reviewedProtection.value = null
    protectedGroupCount.value = mask?.length ?? 0
    if (mask?.length) {
      const width = Math.min(mask.length, labelTextureWidth)
      const height = Math.ceil(mask.length / width)
      const data = new Uint8Array(width * height)
      data.set(mask)
      const texture = new DataTexture(data, width, height, RedFormat, UnsignedByteType)
      texture.needsUpdate = true
      reviewedProtection.value = texture
      const groups = this.geometry?.getAttribute('group').array
      // Old selections must not regain protected points when the mask is lifted.
      if (groups && this.selectionBase) this.selectionBase = this.selectionBase.filter(point => !mask[groups[point]])
    }
    this.draw()
    return this.selectionBase ? this.filterLasso() : this.lassoCount
  }

  /** Whether the lasso, the brush and the Wand may take this point now. */
  canSelect(point: number) {
    const xyz = this.positions
    if (!this.geometry || !xyz) return false
    return this.selectable(this.geometry.getAttribute('visibility').array, xyz, this.geometry.getAttribute('group').array, point)
  }

  isProtected(point: number) {
    return !!this.geometry && !!this.protectedGroups?.[this.geometry.getAttribute('group').array[point]]
  }

  /** Changes whenever the visibility, context, protection or height slice rules for canSelect change. */
  get selectabilityRevision() { return this.visibilityRevision }

  /**
   * Whether the lasso and the brush may take point `i`: by its visibility, its instance not
   * being protected, and inside the height slice.
   */
  private selectable(visibility: ArrayLike<number>, xyz: ArrayLike<number>, groups: ArrayLike<number>, i: number) {
    return !this.protectedGroups?.[groups[i]] && this.reachable(visibility, xyz, i)
  }

  /** Whether point `i` could be selected if its instance were not protected: visible, and inside the height slice. */
  private reachable(visibility: ArrayLike<number>, xyz: ArrayLike<number>, i: number) {
    const state = visibility[i]
    if (state !== VISIBLE && !(this.contextSelectable && state === CONTEXT)) return false
    const limits = this.heightLimits
    if (!limits) return true
    const height = this.sliceGround ? this.sliceGround[i] : xyz[3 * i + 2]
    return height >= limits.min && height <= limits.max
  }
  /**
   * Sets the z values the height slice keeps, in the coordinates of the positions, or
   * none. With `ground`, each point's height above the ground in centimetres, the limits
   * are metres above the ground instead. Points outside are not drawn, clicked or selected,
   * like hidden points, and the selection keeps only points that stay selectable. Returns
   * the selected count. Without `replay`, the selection waits for `replaySelection`, so a
   * slider can be dragged quickly while a lasso over millions of points is selected.
   */
  setHeightLimits(limits: { min: number; max: number } | undefined, replay = true, ground?: Uint16Array) {
    // Compared as the shader compares them, so drawn and selectable points are the same.
    const value = (height: number) => ground ? (Number.isFinite(height) ? Math.round(height * 100) : height) : Math.fround(height)
    const next = limits && { min: value(limits.min), max: value(limits.max) }
    const base = next && ground
    const current = this.heightLimits
    if (next?.min === current?.min && next?.max === current?.max && base === this.sliceGround) return this.lassoCount
    this.freezeSelection()
    this.heightLimits = next
    if (base && base !== this.sliceGround && this.geometry) {
      const attribute = this.geometry.getAttribute('aboveGround') as BufferAttribute
      attribute.array.set(base)
      attribute.needsUpdate = true
    }
    this.sliceGround = base
    this.applyHeightLimits()
    if (!this.geometry) return 0
    this.visibilityRevision++
    this.draw()
    return replay ? this.replaySelection() : this.lassoCount
  }

  /** Keeps the selection to what can be selected now, replaying its steps; returns the selected count. */
  replaySelection() {
    return this.lassoPolygons.length || this.selectionBase ? this.filterLasso() : this.lassoCount
  }

  private applyHeightLimits() {
    const limits = this.heightLimits
    for (const material of [this.display, this.picking]) {
      material.uniforms.sliceMin.value = Math.max(-NO_SLICE, limits?.min ?? -NO_SLICE)
      material.uniforms.sliceMax.value = Math.min(NO_SLICE, limits?.max ?? NO_SLICE)
      material.uniforms.sliceGround.value = !!this.sliceGround
    }
  }

  /** In the Lasso and Brush tools the left button draws, so only the middle button orbits. */
  setLassoTool(active: boolean) {
    this.lassoTool = active
    if (this.applyFarLimit()) this.draw()
  }

  /**
   * Sets how far from the camera, in metres, the Lasso and Brush tools reach. Beyond
   * it, points are not drawn and not selected while one of these tools is on.
   * Undefined uses the camera's far plane.
   */
  setFarLimit(limit: number | undefined) {
    this.farLimit = limit
    if (this.applyFarLimit()) this.draw()
  }

  /** Distances a depth limit can usefully take from here: from close by to the far side of the cloud. */
  farRange(): FarRange {
    // Positions are relative to the centre of the file's bounds, so the cloud is centred on the origin.
    // `bounds` are in the file's coordinates, often millions of metres away.
    const toCenter = this.camera.position.length()
    const max = Math.max(toCenter + this.radius, this.camera.near * 10)
    return { min: Math.max(this.camera.near * 2, max / 1000), max }
  }

  /**
   * Moves the far plane of the drawn view to the depth limit. Rendering, picking, the
   * lasso, and the brush all project with this camera, so none of them reach past it.
   * Returns whether the far plane changed.
   */
  private applyFarLimit() {
    const base = this.camera.far
    const limit = this.lassoTool ? this.farLimit : undefined
    const far = limit === undefined ? base : Math.min(base, Math.max(limit, this.camera.near * 2))
    if (this.viewCamera.far === far) return false
    this.viewCamera.far = far
    this.viewCamera.updateProjectionMatrix()
    return true
  }

  /** Changes the selection by a polygon in screen coordinates, through the depth of the view. */
  applyLasso(path: readonly LassoPoint[], op: SelectionOp, onSkipped?: (count: number) => void) {
    if (op === 'subtract' && !this.lassoPolygons.length && !this.selectionBase) return this.lassoCount
    const width = this.container.clientWidth
    const height = this.container.clientHeight
    const raster = this.lassoMask && rasterizeLasso(this.lassoMask, path, width, height)
    if (!raster) return this.lassoCount
    const camera = this.syncViewCamera()
    camera.updateMatrixWorld()
    const polygon: LassoPolygon = {
      raster, width, height, op,
      matrix: new Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse).elements,
    }
    if (op === 'replace') {
      this.lassoPolygons = []
      this.selectionBase = undefined
    }
    this.lassoPolygons.push(polygon)
    return this.filterLasso(onSkipped)
  }

  /** Starts a brush stroke: sorts the visible points on screen into a grid, so each dab is quick. */
  beginStroke() {
    if (!this.geometry) return
    const width = this.container.clientWidth
    const height = this.container.clientHeight
    const camera = this.syncViewCamera()
    camera.updateMatrixWorld()
    const matrix = new Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse).elements
    const cached = this.strokeCache
    if (cached && cached.visibility === this.visibilityRevision && cached.grid.width === width && cached.grid.height === height
      && cached.grid.matrix.every((value, i) => value === matrix[i])) {
      this.stroke = cached.grid
      return
    }
    const xyz = this.geometry.getAttribute('position').array
    const visibility = this.geometry.getAttribute('visibility').array
    const groups = this.geometry.getAttribute('group').array
    const count = visibility.length
    const screen = new Float32Array(2 * count)
    const ids = new Uint32Array(count)
    let shown = 0
    for (let i = 0; i < count; i++) {
      if (!this.selectable(visibility, xyz, groups, i)) continue
      if (!project(matrix, width, height, xyz, i, screenPoint)) continue
      const [x, y] = screenPoint
      if (x < 0 || x >= width || y < 0 || y >= height) continue
      screen[2 * shown] = x
      screen[2 * shown + 1] = y
      ids[shown++] = i
    }
    this.stroke = { grid: new ScreenGrid(screen.slice(0, 2 * shown), ids.slice(0, shown), width, height), matrix, width, height }
    this.strokeCache = { grid: this.stroke, visibility: this.visibilityRevision }
  }

  /** Paints part of a brush stroke into the selection right away, so the points light up while painting. */
  paintStroke(mask: ScreenMask, op: BrushOp) {
    if (!this.geometry || !this.stroke) return
    const attribute = this.geometry.getAttribute('lassoSelected')
    const selected = attribute.array as Uint8Array
    const value = op === 'add' ? 1 : 0
    let changed = false
    this.stroke.grid.forEachIn(mask.left, mask.top, mask.left + mask.width, mask.top + mask.height, (id, x, y) => {
      if (selected[id] === value || (value === 0 && selected[id] !== 1) || this.isProtected(id) || !covers(mask, x, y)) return
      selected[id] = value
      changed = true
    })
    if (value === 1 && changed) this.strokePainted = true
    if (!changed) return
    attribute.needsUpdate = true
    this.draw()
  }

  /** Ends a brush stroke: keeps it like a polygon, so it is replayed when visibility changes. */
  endStroke(mask: ScreenMask, op: BrushOp, onSkipped?: (count: number) => void) {
    const stroke = this.stroke
    this.stroke = undefined
    this.strokePainted = false
    if (!stroke) return this.lassoCount
    // Erasing from nothing leaves nothing; a first polygon would start the selection over instead.
    if (op === 'subtract' && !this.lassoPolygons.length && !this.selectionBase) return this.filterLasso()
    this.lassoPolygons.push({ raster: mask, matrix: stroke.matrix, width: stroke.width, height: stroke.height, op })
    return this.filterLasso(onSkipped)
  }

  /** Draws the selection like the other points while `peek` is true, to see the colors under it. */
  setPeek(peek: boolean) {
    if (this.peeking === peek) return
    this.peeking = peek
    this.draw()
  }

  /** Whether the points outside the selection are dimmed. Off while the destination of a move is picked, so its colors show. */
  setDimOthers(dim: boolean) {
    if (this.display.uniforms.dimOthers.value === dim) return
    this.display.uniforms.dimOthers.value = dim
    this.draw()
  }

  clearLasso() {
    this.lassoPolygons = []
    this.selectionBase = undefined
    return this.filterLasso()
  }

  /**
   * Changes the selection by a set of points. With `replaceLast`, they take the place of the
   * last step, which must be a point set, such as the previous result for the same object.
   */
  applyPoints(points: Uint32Array, op: SelectionOp, replaceLast = false) {
    if (!this.geometry) return 0
    if (replaceLast && this.lastIsPoints()) this.lassoPolygons.pop()
    const mask = new Uint8Array(this.geometry.getAttribute('visibility').array.length)
    for (const point of points) mask[point] = 1
    if (op === 'replace') {
      this.lassoPolygons = []
      this.selectionBase = undefined
    }
    // Removing from nothing leaves nothing; a first step would start the selection over instead.
    if (op !== 'subtract' || this.lassoPolygons.length || this.selectionBase) this.lassoPolygons.push({ mask, op })
    return this.filterLasso()
  }

  /** Takes back the last step if it is a point set, restoring the selection from before it. */
  removeLastPoints() {
    if (this.lastIsPoints()) this.lassoPolygons.pop()
    return this.filterLasso()
  }

  private lastIsPoints() {
    const last = this.lassoPolygons.at(-1)
    return !!last && 'mask' in last
  }

  /**
   * Shows the height slice as two faces over the ground, `from` and `to` metres above it,
   * which can be dragged up and down (`onSliceDrag`); `off` draws them faint, for a slice
   * that is turned off. Without ground, hides them.
   */
  showSliceBox(ground: SliceGround | undefined, from = 0, to = 0, off = false) {
    const shown = this.shownSlice
    if (shown && shown[0] === ground && shown[1] === from && shown[2] === to && shown[3] === off) return
    this.shownSlice = [ground, from, to, off]
    this.sliceBox.setPixelRatio(this.renderer.getPixelRatio())
    this.sliceBox.show(ground, from, to, off)
    if (!ground) {
      this.sliceDrag = undefined
      this.sliceBox.hover(undefined)
      this.renderer.domElement.style.cursor = ''
    }
    this.draw()
  }

  /** The face of the slice whose edge is under the pointer, with its height and how a drag there moves it. */
  private sliceHit(event: PointerEvent) {
    const camera = this.syncViewCamera()
    camera.updateMatrixWorld()
    const rect = this.renderer.domElement.getBoundingClientRect()
    const vector = new Vector3()
    const project = (x: number, y: number, z: number): [number, number] | undefined => {
      vector.set(x, y, z).project(camera)
      if (vector.z > 1 || vector.z < -1) return undefined
      return [(vector.x + 1) / 2 * rect.width, (1 - vector.y) / 2 * rect.height]
    }
    const hit = this.sliceBox.hit(event.clientX - rect.left, event.clientY - rect.top, project)
    if (!hit) return
    const [x, y, z] = hit.point
    const at = project(x, y, z)
    const above = project(x, y, z + 1)
    const right = new Vector3().setFromMatrixColumn(camera.matrixWorld, 0)
    const side = project(x + right.x, y + right.y, z + right.z)
    if (!at || !above || !side) return
    return {
      end: hit.end,
      height: this.sliceBox.height(hit.end),
      up: [above[0] - at[0], above[1] - at[1]] as [number, number],
      across: Math.hypot(side[0] - at[0], side[1] - at[1]),
    }
  }

  /**
   * The height a dragged face has reached: the pointer's movement along the screen's image
   * of a vertical line through where it was grabbed. Seen from straight above that line is
   * a dot, so there moving the pointer up raises the face.
   */
  private sliceDragHeight(drag: NonNullable<typeof this.sliceDrag>, event: PointerEvent) {
    const dx = event.clientX - drag.x
    const dy = event.clientY - drag.y
    const [ux, uy] = drag.up
    const length = Math.hypot(ux, uy)
    if (length >= drag.across * 0.25 && length > 0) return drag.height + (dx * ux + dy * uy) / (length * length)
    return drag.height - dy / Math.max(drag.across, 1e-6)
  }

  /** Outlines boxes over the cloud, such as the Segment tool's tiles; an empty list hides them. */
  setOutlines(boxes: readonly { min: readonly number[]; max: readonly number[]; color: number }[]) {
    for (const line of this.outlines.children) ((line as LineSegments).material as LineBasicMaterial).dispose()
    this.outlines.clear()
    for (const box of boxes) {
      const line = new LineSegments(this.outlineGeometry, new LineBasicMaterial({ color: box.color, depthTest: false, depthWrite: false }))
      const size = box.max.map((value, axis) => Math.max(value - box.min[axis], 1e-3))
      line.scale.set(size[0], size[1], size[2])
      line.position.set(...box.min.map((value, axis) => value + size[axis] / 2) as [number, number, number])
      line.frustumCulled = false
      this.outlines.add(line)
    }
    this.outlines.visible = boxes.length > 0
    this.draw()
  }

  /** Marks clicked points, drawn over the cloud. */
  setMarkers(points: readonly number[]) {
    const xyz = this.positions
    const geometry = this.clickMarkers.geometry
    const coordinates = new Float32Array(points.length * 3)
    if (xyz) points.forEach((point, i) => coordinates.set(xyz.subarray(point * 3, point * 3 + 3), i * 3))
    geometry.setAttribute('position', new Float32BufferAttribute(coordinates, 3))
    geometry.computeBoundingSphere()
    this.clickMarkers.visible = points.length > 0 && !!xyz
    ;(this.clickMarkers.material as PointsMaterial).size = 14 * this.renderer.getPixelRatio()
    this.draw()
  }

  /**
   * Keeps the selected points as they are, instead of the polygons and strokes that
   * made them, so a change of what can be selected doesn't replay them over other points:
   * a lasso drawn while a class, the other instances or part of the height were hidden
   * never takes those points when they are shown again. Each change of visibility, height
   * slice, context or protection freezes the selection first.
   *
   * Points of the selection that are hidden or outside the height slice now stay in it, so
   * showing them again gives them back, however many steps came in between.
   */
  freezeSelection() {
    if (!this.lassoPolygons.length) return
    const points = this.lassoSelection()
    const base = this.selectionBase
    let kept = points
    if (base && this.geometry) {
      const visibility = this.geometry.getAttribute('visibility').array
      const xyz = this.geometry.getAttribute('position').array
      const hidden = base.filter(point => !this.reachable(visibility, xyz, point))
      if (hidden.length) kept = mergeSorted(points, hidden)
    }
    this.lassoPolygons = []
    this.selectionCache = undefined
    this.selectionBase = kept.length ? kept : undefined
  }

  /**
   * Sets the selection to these points (sorted), for example to restore it on undo.
   * Later polygons and strokes change it, and it keeps only visible points.
   */
  setSelection(points: Uint32Array) {
    this.lassoPolygons = []
    this.selectionBase = points.length ? points : undefined
    return this.filterLasso()
  }

  /** Applies a new step or replays the selection when earlier steps or visibility changed. */
  filterLasso(onSkipped?: (count: number) => void) {
    if (!this.geometry) return 0
    const attribute = this.geometry.getAttribute('lassoSelected')
    const displayed = attribute.array as Uint8Array
    const steps = this.lassoPolygons
    const last = steps.at(-1)
    const cache = this.selectionCache
    const selected = last ? cache?.mask ?? new Uint8Array(displayed.length) : displayed
    const xyz = this.geometry.getAttribute('position').array
    const visibility = this.geometry.getAttribute('visibility').array
    const groups = this.geometry.getAttribute('group').array
    const protectedGroups = this.protectedGroups
    const allowed = (i: number) => this.selectable(visibility, xyz, groups, i)
    let count = 0
    let skipped = 0
    const base = this.selectionBase
    let first = 0
    // Steps are immutable. Only an append leaves the cached step just before the new one.
    if (cache && cache.visibility === this.visibilityRevision && cache.last === steps.at(-2)) {
      first = steps.length - 1
    } else if (!last || base) {
      if (this.lassoCount) for (let i = 0; i < selected.length; i++) if (selected[i] === 1) selected[i] = 0
      if (base) for (const point of base) {
        if (!allowed(point)) continue
        selected[point] = 1
        count++
      }
    }
    for (let index = first; index < steps.length; index++) {
      const polygon = steps[index]
      let inside: (i: number) => boolean
      if ('mask' in polygon) {
        const { mask } = polygon
        inside = i => mask[i] === 1 && allowed(i)
      } else {
        const { raster, matrix, width, height } = polygon
        const hits = (i: number) => project(matrix, width, height, xyz, i, screenPoint) && covers(raster, screenPoint[0], screenPoint[1])
        inside = onSkipped && protectedGroups && polygon === last && polygon.op !== 'subtract'
          ? i => {
            if (!this.reachable(visibility, xyz, i) || !hits(i)) return false
            if (!protectedGroups[groups[i]]) return true
            skipped++
            return false
          }
          : i => allowed(i) && hits(i)
      }
      // Without starting points, the first polygon always starts the selection over.
      count = combineSelection(selected, index === 0 && !base ? 'replace' : polygon.op, inside)
    }
    this.selectionCache = last ? { last, visibility: this.visibilityRevision, mask: selected } : undefined
    if (last) displayed.set(selected)
    if (count || this.lassoCount) {
      attribute.needsUpdate = true
      this.draw()
    }
    this.lassoCount = count
    this.selectionRevision++
    if (skipped) onSkipped?.(skipped)
    return count
  }

  /** How many selected points each group has, such as each class or instance of a field. */
  countSelected(groups: Uint32Array) {
    const totals = new Map<number, number>()
    const mask = this.geometry?.getAttribute('lassoSelected').array
    if (!mask || !this.lassoCount) return totals
    for (let point = 0; point < mask.length; point++) {
      if (mask[point] !== 1) continue
      const group = groups[point]
      totals.set(group, (totals.get(group) ?? 0) + 1)
    }
    return totals
  }

  lassoSelection() {
    const points = new Uint32Array(this.lassoCount)
    const mask = this.geometry?.getAttribute('lassoSelected').array
    if (!mask) return points
    let selected = 0
    for (let point = 0; point < mask.length; point++) {
      if (mask[point] === 1) points[selected++] = point
    }
    return points
  }

  private setPivotVisible(visible: boolean) {
    if (this.pivotMarker.visible === visible) return
    this.pivotMarker.visible = visible
    this.draw()
  }

  private draw(cameraMoved = false) {
    this.motionFrameRequested ||= cameraMoved && this.geometry !== undefined
    if (this.frameRequested) return
    this.frameRequested = true
    this.drawRequestedAt = performance.now()
    requestAnimationFrame(time => {
      // Keep easing between input events, with no animation loop once the camera settles.
      const cameraAdvanced = this.controls.enabled && this.controls.update()
      this.frameRequested = false
      const motionGeometry = this.reducedDetail ? this.motionGeometry : undefined
      if (this.motionFrameRequested && motionGeometry) {
        window.clearTimeout(this.motionTimer)
        this.motionTimer = window.setTimeout(() => {
          this.motionTimer = undefined
          this.draw()
        }, motionSettleMs)
      }
      if (this.points && this.geometry) {
        this.points.geometry = this.motionTimer === undefined
          ? this.geometry
          : motionGeometry ?? this.geometry
      }
      if (this.pivotMarker.visible) {
        this.pivotMarker.position.copy(this.controls.target)
        const distance = this.camera.position.distanceTo(this.controls.target)
        const viewHeight = 2 * distance * Math.tan(this.camera.fov * Math.PI / 360)
        const screenHeight = this.drawingSize.y / this.renderer.getPixelRatio()
        this.pivotMarker.scale.setScalar(52 * viewHeight / screenHeight)
      }
      this.display.uniforms.selectionShown.value = (this.lassoCount > 0 || this.strokePainted) && !this.peeking
      const camera = this.syncViewCamera()
      if (this.effects) this.effects.render(this.renderer, this.scene, camera)
      else this.renderer.render(this.scene, camera)
      if (this.pivotMarker.visible || this.clickMarkers.visible || this.outlines.visible || this.sliceBox.group.visible) {
        // Without shading the marker still hides behind nearer points, through the canvas depth.
        this.renderer.autoClear = false
        this.renderer.render(this.overlayScene, camera)
        this.renderer.autoClear = true
      }
      this.recordFrameDelay(performance.now())
      if (this.motionFrameRequested) this.recordMotionFrame(time)
      this.motionFrameRequested = false
      if (cameraAdvanced) this.draw()
    })
  }

  /**
   * The time from a draw request to the end of its frame: how long the view lags
   * behind the input. Unlike the gap between frames, this leaves out idle time.
   */
  private recordFrameDelay(now: number) {
    const delay = now - this.drawRequestedAt
    this.slowestFrame = Math.max(this.slowestFrame, delay)
    if (this.dragStartedAt === undefined) return
    if (now - this.dragStartedAt > dragStartWindowMs) {
      this.dragStartedAt = undefined
      const pivot = this.pivotLookupMs === undefined ? 'skipped' : this.pivotLookupMs.toFixed(0) + ' ms'
      this.frameRateStart.textContent = `Drag start: slowest frame ${this.dragStartSlowest.toFixed(0)} ms · pivot lookup ${pivot}`
      return
    }
    this.dragStartSlowest = Math.max(this.dragStartSlowest, delay)
  }

  private motionPointCount() {
    return new Intl.NumberFormat().format(this.motionGeometry?.index?.count ?? 0)
  }

  private showDetail(text: string) {
    this.frameRateDetail.textContent = 'While moving: ' + text
  }

  private recordMotionFrame(time: number) {
    const previous = this.lastMotionFrame
    this.lastMotionFrame = time
    // The viewer draws on demand. Start a fresh sample after motion pauses.
    if (previous === undefined || time - previous > 500) {
      this.motionSampleStart = time
      this.motionFrameCount = 0
      this.slowestFrame = 0
      return
    }

    this.motionFrameCount++
    const elapsed = time - this.motionSampleStart
    if (elapsed < 250) return

    const fps = Math.round(this.motionFrameCount * 1000 / elapsed)
    this.frameRateLabel.textContent = `${fps} FPS · slowest frame ${this.slowestFrame.toFixed(0)} ms`
    this.motionHistory.push(fps)
    if (this.motionHistory.length > 40) this.motionHistory.shift()
    const ceiling = Math.max(60, Math.ceil(Math.max(...this.motionHistory) / 60) * 60)
    this.frameRateScale.textContent = String(ceiling)
    this.frameRateBars.replaceChildren(...this.motionHistory.map(value => {
      const bar = document.createElement('span')
      bar.style.height = `${value / ceiling * 100}%`
      return bar
    }))
    this.motionSampleStart = time
    this.motionFrameCount = 0
    this.slowestFrame = 0
  }

  private async findOrbitPoint() {
    const cloud = this.geometry
    const revision = this.orbitRevision
    const camera = this.syncViewCamera().clone()
    const width = this.drawingSize.x
    const height = this.drawingSize.y
    const centerX = (width - 1) / 2
    const centerY = (height - 1) / 2
    const pixelRatio = this.renderer.getPixelRatio()
    // Bridge small gaps in the cloud without snapping to distant points.
    const tolerance = Math.min(48 * pixelRatio, Math.max(4 * pixelRatio, Math.min(width, height) * 0.1))
    const x = Math.max(0, Math.ceil(centerX - tolerance))
    const y = Math.max(0, Math.ceil(centerY - tolerance))
    const columns = Math.min(width - x, Math.floor(centerX + tolerance) - x + 1)
    const rows = Math.min(height - y, Math.floor(centerY + tolerance) - y + 1)
    // Draw points at least a few pixels wide, so small points leave no gaps for the background to show through.
    const pickSize = Math.max(this.pointSize, PIVOT_MIN_POINT_SIZE) * pixelRatio
    const bytes = await this.queuePick(() => {
      if (cloud !== this.geometry || revision !== this.orbitRevision) return
      return this.readPickRegion(x, y, columns, rows, camera, pickSize)
    })
    if (!bytes || !cloud) return
    return choosePivot(pickCandidates(bytes, { x, y, columns, rows }, centerX, centerY, tolerance, camera, cloud), DEPTH_PENALTY * pixelRatio)
  }

  private setOrbitPivot(point: number) {
    const positions = this.geometry?.getAttribute('position')
    if (!positions) return
    const previousAim = this.syncViewCamera().quaternion
    this.controls.target.fromBufferAttribute(positions, point)
    // OrbitControls aims its camera at the pivot. Carry the current viewing
    // direction as a local rotation so changing the pivot can't reframe the shot.
    this.camera.lookAt(this.controls.target)
    this.viewRotation.copy(this.camera.quaternion).invert().multiply(previousAim)
    // Keep the current camera distance valid when the pivot moves to a new depth.
    const distance = this.camera.position.distanceTo(this.controls.target)
    this.controls.minDistance = Math.min(this.radius / 80, distance)
    this.controls.maxDistance = Math.max(this.radius * 100, distance)
  }

  private syncViewCamera() {
    this.viewCamera.position.copy(this.camera.position)
    this.viewCamera.quaternion.copy(this.camera.quaternion).multiply(this.viewRotation)
    return this.viewCamera
  }

  private async readPickRegion(x: number, y: number, width: number, height: number, camera = this.syncViewCamera(), pointSize?: number) {
    const size = this.picking.uniforms.pointSize
    const shownSize = size.value
    if (pointSize !== undefined) size.value = pointSize
    this.target.setSize(this.drawingSize.x, this.drawingSize.y)
    this.target.scissor.set(x, y, width, height)
    this.target.scissorTest = true
    this.renderer.setRenderTarget(this.target)
    this.renderer.setClearColor(0, 0)
    try {
      this.renderer.render(this.pickScene, camera)
    } finally {
      size.value = shownSize
      this.renderer.setRenderTarget(null)
      this.renderer.setClearColor(0x0d171d, 1)
    }
    const bytes = new Uint8Array(width * height * 4)
    return this.renderer.readRenderTargetPixelsAsync(this.target, x, y, width, height, bytes)
  }

  private queuePick<T>(read: () => Promise<T> | undefined) {
    const next = this.pickQueue.then(read)
    this.pickQueue = next.catch(() => undefined)
    return next
  }

  /**
   * The point a click within `radius` CSS pixels is meant for, found as the orbit pivot is: points
   * are drawn at least `PIVOT_MIN_POINT_SIZE` wide, so a click between them doesn't slip through a gap,
   * and the nearest drawn there wins, where points farther back count as farther away. With `accept`,
   * only the points it accepts count, unless there are none; clicks on instances skip unassigned ground.
   */
  pickNear(x: number, y: number, radius = 8, accept?: (point: number) => boolean): Promise<number | undefined> {
    const currentCloud = this.geometry
    return this.queuePick(async () => {
      if (!currentCloud || currentCloud !== this.geometry) return
      const rect = this.renderer.domElement.getBoundingClientRect()
      const width = this.drawingSize.x
      const height = this.drawingSize.y
      const pixelRatio = this.renderer.getPixelRatio()
      const centerX = (x - rect.left) * width / rect.width - 0.5
      const centerY = height - (y - rect.top) * height / rect.height - 0.5
      const tolerance = radius * pixelRatio
      const left = Math.max(0, Math.ceil(centerX - tolerance))
      const bottom = Math.max(0, Math.ceil(centerY - tolerance))
      const columns = Math.min(width, Math.floor(centerX + tolerance) + 1) - left
      const rows = Math.min(height, Math.floor(centerY + tolerance) + 1) - bottom
      if (columns <= 0 || rows <= 0) return
      const camera = this.syncViewCamera().clone()
      const pickSize = Math.max(this.pointSize, PIVOT_MIN_POINT_SIZE) * pixelRatio
      const bytes = await this.readPickRegion(left, bottom, columns, rows, camera, pickSize)
      if (currentCloud !== this.geometry) return
      const region = { x: left, y: bottom, columns, rows }
      const candidates = [...pickCandidates(bytes, region, centerX, centerY, tolerance, camera, currentCloud)]
      const accepted = accept ? candidates.filter(candidate => accept(candidate.point)) : candidates
      return choosePivot(accepted.length ? accepted : candidates, DEPTH_PENALTY * pixelRatio)
    })
  }
}

const screenPoint = new Float64Array(2)

/**
 * The points drawn in a region read from the picking target (x, y from the bottom left), each
 * once at its pixel nearest the centre, if within `tolerance`, with its depth from the camera.
 */
function pickCandidates(
  bytes: ArrayBufferView, region: { x: number; y: number; columns: number; rows: number },
  centerX: number, centerY: number, tolerance: number, camera: PerspectiveCamera, cloud: BufferGeometry,
) {
  const { x, y, columns, rows } = region
  const pixels = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const candidates = new Map<number, PivotCandidate>()
  for (let row = 0; row < rows; row++) {
    for (let column = 0; column < columns; column++) {
      const code = pixels.getUint32((row * columns + column) * 4, true)
      if (code === 0) continue
      const distance = Math.hypot(x + column - centerX, y + row - centerY)
      if (distance >= tolerance) continue
      const known = candidates.get(code - 1)
      if (known) known.distance = Math.min(known.distance, distance)
      else candidates.set(code - 1, { point: code - 1, distance, depth: 0 })
    }
  }
  const xyz = cloud.getAttribute('position').array
  const view = camera.matrixWorldInverse.elements
  for (const candidate of candidates.values()) {
    const i = candidate.point * 3
    candidate.depth = -(view[2] * xyz[i] + view[6] * xyz[i + 1] + view[10] * xyz[i + 2] + view[14])
  }
  return candidates.values()
}

/**
 * Projects point `i` to screen pixels (x right, y down) with a view-projection
 * matrix and writes them to `out`. False when it lies behind the camera or
 * outside the depth range.
 */
export function project(matrix: Matrix4['elements'], width: number, height: number, xyz: ArrayLike<number>, i: number, out: Float64Array) {
  const x = xyz[3 * i], y = xyz[3 * i + 1], z = xyz[3 * i + 2]
  const w = matrix[3] * x + matrix[7] * y + matrix[11] * z + matrix[15]
  if (w <= 0) return false
  const clipZ = matrix[2] * x + matrix[6] * y + matrix[10] * z + matrix[14]
  if (clipZ < -w || clipZ > w) return false
  out[0] = ((matrix[0] * x + matrix[4] * y + matrix[8] * z + matrix[12]) / w + 1) * width / 2
  out[1] = (1 - (matrix[1] * x + matrix[5] * y + matrix[9] * z + matrix[13]) / w) * height / 2
  return true
}

/** The points of two sorted lists that share none, sorted. */
function mergeSorted(a: Uint32Array, b: Uint32Array) {
  const merged = new Uint32Array(a.length + b.length)
  let i = 0
  let j = 0
  let k = 0
  while (i < a.length && j < b.length) merged[k++] = a[i] < b[j] ? a[i++] : b[j++]
  while (i < a.length) merged[k++] = a[i++]
  while (j < b.length) merged[k++] = b[j++]
  return merged
}
