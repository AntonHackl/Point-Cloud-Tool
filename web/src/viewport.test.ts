import { BufferAttribute, BufferGeometry, PerspectiveCamera, Quaternion } from 'three'
import { expect, it, vi } from 'vitest'
import type { BrushOp } from './brush'
import { CONTEXT, HIDDEN, VISIBLE } from './focus'
import type { LassoPoint } from './lasso'
import { Viewport } from './viewport'

vi.mock('./lasso', () => ({
  rasterizeLasso: (_: unknown, path: LassoPoint[]) => strip(path[0].x, path[1].x),
}))

function strip(left: number, right: number) {
  const width = right - left
  return { left, top: 0, width, height: 10, alpha: new Uint8Array(width * 10).fill(255) }
}

function rectangle(left: number, right: number) {
  return [{ x: left, y: 0 }, { x: right, y: 0 }, { x: right, y: 10 }, { x: left, y: 10 }]
}

// Five points at screen x = 1.5, 3.5, 5.5, 7.5 and 9.5.
function makeViewport(positions = new Float32Array([-0.7, 0, -1, -0.3, 0, -1, 0.1, 0, -1, 0.5, 0, -1, 0.9, 0, -1])) {
  const count = positions.length / 3
  const geometry = new BufferGeometry()
  geometry.setAttribute('position', new BufferAttribute(positions, 3))
  geometry.setAttribute('group', new BufferAttribute(Uint32Array.from({ length: count }, (_, point) => point), 1))
  geometry.setAttribute('visibility', new BufferAttribute(new Uint8Array(count).fill(VISIBLE), 1))
  geometry.setAttribute('lassoSelected', new BufferAttribute(new Uint8Array(count), 1))
  geometry.setAttribute('aboveGround', new BufferAttribute(new Uint16Array(count), 1))
  const viewport: Viewport = Object.create(Viewport.prototype)
  // Run selection and projection without creating a WebGL renderer.
  const camera = new PerspectiveCamera(90, 1)
  Object.assign(viewport, {
    geometry, container: { clientWidth: 10, clientHeight: 10 },
    lassoMask: {}, lassoPolygons: [], lassoCount: 0,
    visibilityRevision: 0, selectionRevision: 0, contextSelectable: false,
    camera, viewCamera: camera.clone(), viewRotation: new Quaternion(),
    display: {
      uniforms: {
        contextStrength: { value: 0 }, reviewedProtection: { value: null }, protectedGroupCount: { value: 0 },
        sliceMin: { value: 0 }, sliceMax: { value: 0 }, sliceGround: { value: false },
      },
    },
    picking: { uniforms: { sliceMin: { value: 0 }, sliceMax: { value: 0 }, sliceGround: { value: false } } },
    protectionFocus: 0, draw: () => {},
  })
  return viewport
}

function stroke(viewport: Viewport, left: number, right: number, op: BrushOp) {
  const mask = strip(left, right)
  viewport.beginStroke()
  viewport.paintStroke(mask, op)
  return viewport.endStroke(mask, op)
}

it('keeps the selection empty when the first lasso subtracts points', () => {
  const viewport = makeViewport()
  const polygon = rectangle(0, 2)

  expect(viewport.applyLasso(polygon, 'subtract')).toBe(0)
  expect(viewport.applyLasso(polygon, 'add')).toBe(1)
  expect(viewport.applyLasso(polygon, 'subtract')).toBe(0)
})

it('matches a full replay after painting and erasing across visibility changes', () => {
  const viewport = makeViewport()
  function check(count: number, expected: number[]) {
    const points = viewport.lassoSelection()
    expect([...points]).toEqual(expected)
    // With no new step, filterLasso goes back to the start.
    expect(viewport.filterLasso()).toBe(count)
    expect(viewport.lassoSelection()).toEqual(points)
  }

  check(stroke(viewport, 0, 10, 'subtract'), [])
  check(stroke(viewport, 0, 6, 'add'), [0, 1, 2])
  check(viewport.applyLasso(rectangle(4, 8), 'add'), [0, 1, 2, 3])
  check(stroke(viewport, 2, 6, 'subtract'), [0, 3])
  check(viewport.setVisibility(Uint8Array.of(HIDDEN, VISIBLE, CONTEXT, VISIBLE, HIDDEN)), [3])
  check(stroke(viewport, 2, 10, 'add'), [1, 3])
  check(viewport.applyLasso(rectangle(6, 8), 'subtract'), [1])
  // Showing everything gives back point 0, selected before it was hidden, but the stroke
  // drawn while 2 was context and 4 hidden doesn't take them now.
  check(viewport.setVisibility(), [0, 1])
  check(viewport.applyLasso(rectangle(4, 8), 'replace'), [2, 3])
  check(stroke(viewport, 6, 10, 'subtract'), [2])
})

it('uses the final stroke mask even when a preview hit different pixels', () => {
  const viewport = makeViewport()
  viewport.applyLasso(rectangle(0, 4), 'replace')
  viewport.beginStroke()
  viewport.paintStroke(strip(0, 4), 'subtract')
  viewport.endStroke(strip(2, 4), 'subtract')
  expect([...viewport.lassoSelection()]).toEqual([0])
  viewport.beginStroke()
  viewport.paintStroke(strip(4, 10), 'add')
  viewport.endStroke(strip(6, 8), 'add')
  expect([...viewport.lassoSelection()]).toEqual([0, 3])
})

it('keeps each stroke and polygon at its original depth limit when replaying', () => {
  const viewport = makeViewport(new Float32Array([0, 0, -1, 0, 0, -3]))
  viewport.setLassoTool(true)
  viewport.setFarLimit(2)
  expect(stroke(viewport, 0, 10, 'add')).toBe(1)
  viewport.setFarLimit(undefined)
  expect(viewport.applyLasso(rectangle(0, 10), 'add')).toBe(2)
  viewport.setFarLimit(2)
  expect(stroke(viewport, 0, 10, 'subtract')).toBe(1)
  expect([...viewport.lassoSelection()]).toEqual([1])
  expect(viewport.setVisibility(Uint8Array.of(VISIBLE, HIDDEN))).toBe(0)
  viewport.setFarLimit(undefined)
  expect(viewport.setVisibility()).toBe(1)
  expect([...viewport.lassoSelection()]).toEqual([1])
})

it('selects only points inside the height slice, and gives them back when it widens', () => {
  // Screen x = 1.5, 3.5, 5.5 and 7.5, at heights z = -1.1, -2, -3 and -4.
  const viewport = makeViewport(new Float32Array([-0.6, 0, -1.1, -0.6, 0, -2, 0.3, 0, -3, 2, 0, -4]))
  expect(viewport.applyLasso(rectangle(0, 10), 'add')).toBe(4)
  expect(viewport.setHeightLimits({ min: -3.5, max: -1.5 })).toBe(2)
  expect([...viewport.lassoSelection()]).toEqual([1, 2])
  expect(viewport.selectableCount()).toBe(2)
  expect([0, 1, 2, 3].map(point => viewport.canSelect(point))).toEqual([false, true, true, false])
  // Strokes, polygons and point sets all keep to it.
  expect(stroke(viewport, 0, 4, 'add')).toBe(2)
  expect(viewport.setSelection(Uint32Array.of(0, 1, 2, 3))).toBe(2)
  expect(viewport.applyLasso(rectangle(0, 10), 'replace')).toBe(2)
  // Widening it doesn't stretch the lasso drawn inside it over the points it shows again...
  expect(viewport.setHeightLimits(undefined)).toBe(2)
  expect(viewport.selectabilityRevision).toBeGreaterThan(0)
  // ...but gives back the points selected before they left the slice.
  expect(viewport.applyLasso(rectangle(0, 10), 'add')).toBe(4)
  expect(viewport.setHeightLimits({ min: -3.5, max: -1.5 })).toBe(2)
  expect(stroke(viewport, 0, 2, 'subtract')).toBe(2)
  expect(viewport.setHeightLimits(undefined)).toBe(4)
  // Limits compare as 32-bit floats, like the positions and the shader: -1.1 keeps the point at -1.1.
  expect(viewport.setHeightLimits({ min: -1.1, max: Infinity })).toBe(1)
  expect([...viewport.lassoSelection()]).toEqual([0])
  // While a slider is dragged, the selection follows only when asked to.
  expect(viewport.setHeightLimits({ min: -2.5, max: Infinity }, false)).toBe(1)
  expect(viewport.canSelect(1)).toBe(true)
  expect(viewport.replaySelection()).toBe(2)
  expect([...viewport.lassoSelection()]).toEqual([0, 1])
})

it('measures the height slice from the ground under each point when given its heights', () => {
  // Screen x = 1.5, 3.5, 5.5 and 7.5; on a slope, so the lowest z is not the lowest above the ground.
  const viewport = makeViewport(new Float32Array([-0.6, 0, -1.1, -0.6, 0, -2, 0.3, 0, -3, 2, 0, -4]))
  const ground = Uint16Array.of(50, 250, 120, 300)
  expect(viewport.applyLasso(rectangle(0, 10), 'add')).toBe(4)
  // 1 to 2.5 m above the ground: centimetres, ends included, whatever the z.
  expect(viewport.setHeightLimits({ min: 1.2, max: 2.5 }, true, ground)).toBe(2)
  expect([...viewport.lassoSelection()]).toEqual([1, 2])
  expect([0, 1, 2, 3].map(point => viewport.canSelect(point))).toEqual([false, true, true, false])
  const uniforms = (viewport as unknown as { display: { uniforms: Record<string, { value: unknown }> } }).display.uniforms
  expect([uniforms.sliceMin.value, uniforms.sliceMax.value, uniforms.sliceGround.value]).toEqual([120, 250, true])
  // The same numbers without the heights are z values again.
  expect(viewport.setHeightLimits({ min: -3.5, max: -1.5 })).toBe(2)
  expect([0, 1, 2, 3].map(point => viewport.canSelect(point))).toEqual([false, true, true, false])
  expect(uniforms.sliceGround.value).toBe(false)
  // An open end keeps everything beyond it; the point selected before it left the slice comes back.
  expect(viewport.setHeightLimits({ min: 2, max: Infinity }, true, ground)).toBe(2)
  expect([0, 1, 2, 3].map(point => viewport.canSelect(point))).toEqual([false, true, false, true])
  expect([...viewport.lassoSelection()]).toEqual([1, 3])
})

it('freezes the selection before changing area or context selectability', () => {
  const viewport = makeViewport()
  viewport.setVisibility(Uint8Array.of(VISIBLE, CONTEXT, VISIBLE, CONTEXT, HIDDEN))
  expect(stroke(viewport, 0, 10, 'add')).toBe(2)
  expect(viewport.setContextSelectable(true)).toBe(2)
  expect(stroke(viewport, 0, 4, 'add')).toBe(3)
  expect(viewport.setContextSelectable(false)).toBe(2)
  viewport.applyLasso(rectangle(0, 2), 'subtract')
  viewport.freezeSelection()
  viewport.setVisibility()
  // Point 1 was selected and is only out of reach as context: ending the area gives it back.
  expect([...viewport.lassoSelection()]).toEqual([1, 2])
  stroke(viewport, 6, 8, 'add')
  expect([...viewport.lassoSelection()]).toEqual([1, 2, 3])
})

it('never adds points to a finished lasso or stroke when more points are shown', () => {
  const viewport = makeViewport()
  // Isolated focus on points 1 and 2: a lasso over everything takes only them.
  viewport.setVisibility(Uint8Array.of(HIDDEN, VISIBLE, VISIBLE, HIDDEN, HIDDEN))
  expect(viewport.applyLasso(rectangle(0, 10), 'add')).toBe(2)
  // Showing the neighbours, then everything, keeps the same two points.
  expect(viewport.setVisibility(Uint8Array.of(CONTEXT, VISIBLE, VISIBLE, VISIBLE, HIDDEN))).toBe(2)
  expect(viewport.setVisibility()).toBe(2)
  expect([...viewport.lassoSelection()]).toEqual([1, 2])
  // The same for a stroke, and for a polygon that subtracts.
  viewport.setVisibility(Uint8Array.of(VISIBLE, HIDDEN, VISIBLE, VISIBLE, HIDDEN))
  expect(stroke(viewport, 6, 10, 'add')).toBe(2)
  expect(viewport.applyLasso(rectangle(0, 4), 'subtract')).toBe(2)
  expect(viewport.setVisibility()).toBe(3)
  expect([...viewport.lassoSelection()]).toEqual([1, 2, 3])
  // Select all (Ctrl+A) takes the points that can be selected now, and keeps to them too.
  viewport.setVisibility(Uint8Array.of(HIDDEN, VISIBLE, CONTEXT, VISIBLE, HIDDEN))
  expect([...viewport.selectablePoints()]).toEqual([1, 3])
  expect(viewport.setSelection(viewport.selectablePoints())).toBe(2)
  expect(viewport.setVisibility()).toBe(2)
})

it('replays from restored points when replacing or removing a Segment result', () => {
  const viewport = makeViewport()
  stroke(viewport, 0, 10, 'add')
  viewport.setSelection(Uint32Array.of(0, 2))
  stroke(viewport, 0, 2, 'subtract')
  viewport.applyPoints(Uint32Array.of(1, 3), 'add')
  viewport.applyPoints(Uint32Array.of(4), 'add', true)
  expect([...viewport.lassoSelection()]).toEqual([2, 4])
  expect(viewport.removeLastPoints()).toBe(1)
  expect([...viewport.lassoSelection()]).toEqual([2])
  viewport.applyPoints(Uint32Array.of(1, 2), 'replace')
  stroke(viewport, 4, 6, 'subtract')
  expect([...viewport.lassoSelection()]).toEqual([1])
  viewport.clearLasso()
  expect(stroke(viewport, 6, 8, 'add')).toBe(1)
  expect([...viewport.lassoSelection()]).toEqual([3])
})

it('applies protection to lasso, brush and point sets, with a single skipped count per gesture', () => {
  const viewport = makeViewport()
  const skipped = vi.fn()
  viewport.setVisibility(Uint8Array.of(VISIBLE, VISIBLE, HIDDEN, VISIBLE, VISIBLE))
  viewport.setProtectedGroups(Uint8Array.of(0, 1, 1, 0), 3)

  expect(viewport.selectableCount()).toBe(3)
  expect(viewport.canSelect(1)).toBe(false)
  expect(viewport.canSelect(3)).toBe(true)
  expect(viewport.setSelection(Uint32Array.of(0, 1, 2, 3, 4))).toBe(3)
  viewport.clearLasso()
  expect(viewport.applyLasso(rectangle(0, 10), 'replace', skipped)).toBe(3)
  expect([...viewport.lassoSelection()]).toEqual([0, 3, 4])
  expect(skipped.mock.calls).toEqual([[1]])

  viewport.clearLasso()
  viewport.beginStroke()
  viewport.paintStroke(strip(0, 4), 'add')
  viewport.paintStroke(strip(0, 6), 'add')
  expect(skipped.mock.calls).toEqual([[1]])
  expect(viewport.endStroke(strip(0, 10), 'add', skipped)).toBe(3)
  expect([...viewport.lassoSelection()]).toEqual([0, 3, 4])
  expect(skipped.mock.calls).toEqual([[1], [1]])
  viewport.filterLasso()
  expect(skipped).toHaveBeenCalledTimes(2)
})

it('invalidates cached selections and strokes when focus changes without reselecting old hits', () => {
  const viewport = makeViewport()
  viewport.setProtectedGroups(Uint8Array.of(0, 0, 1), 1)
  expect(stroke(viewport, 0, 10, 'add')).toBe(4)
  const revision = viewport.selectabilityRevision

  expect(viewport.setProtectedGroups(Uint8Array.of(0, 1), 2)).toBe(3)
  expect(viewport.selectabilityRevision).toBeGreaterThan(revision)
  expect([...viewport.lassoSelection()]).toEqual([0, 3, 4])
  expect(stroke(viewport, 0, 10, 'add')).toBe(4)
  expect([...viewport.lassoSelection()]).toEqual([0, 2, 3, 4])
  expect(viewport.setProtectedGroups(undefined)).toBe(4)
  expect([...viewport.lassoSelection()]).toEqual([0, 2, 3, 4])
})

it('keeps late stroke releases about as quick as early ones', () => {
  const positions = new Float32Array(50_000 * 3)
  for (let i = 0; i < positions.length; i += 3) {
    positions[i] = (i % 1000) / 500 - 1
    positions[i + 2] = -1
  }
  const viewport = makeViewport(positions)
  const times = []
  for (let i = 0; i < 50; i++) {
    const mask = strip(i % 8, i % 8 + 2)
    const op = i % 3 === 2 ? 'subtract' : 'add'
    viewport.beginStroke()
    viewport.paintStroke(mask, op)
    const start = performance.now()
    viewport.endStroke(mask, op)
    times.push(performance.now() - start)
  }
  // Compare medians to tolerate pauses and avoid a machine-specific time budget.
  const median = (sample: number[]) => sample.sort((a, b) => a - b)[Math.floor(sample.length / 2)]
  expect(median(times.slice(-7))).toBeLessThan(5 * median(times.slice(0, 7)))
})
