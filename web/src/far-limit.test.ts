import { Matrix4, PerspectiveCamera } from 'three'
import { describe, expect, it } from 'vitest'
import { FAR_SLIDER_STEPS, farLimitAt, farSliderPosition, formatFarLimit, scrollFarLimit } from './far-limit'
import { project } from './viewport'

const range = { min: 0.1, max: 100 }

describe('depth limit slider', () => {
  it('runs on a log scale from the nearest to the farthest distance, with no limit at the top', () => {
    expect(farLimitAt(0, range)).toBeCloseTo(0.1)
    expect(farLimitAt(FAR_SLIDER_STEPS - 1, range)).toBeCloseTo(100)
    expect(farLimitAt((FAR_SLIDER_STEPS - 1) / 2, range)).toBeCloseTo(Math.sqrt(10))
    expect(farLimitAt(FAR_SLIDER_STEPS, range)).toBeUndefined()
  })

  it('places a limit back where it came from, and outside limits at the ends', () => {
    expect(farSliderPosition(farLimitAt(420, range), range)).toBe(420)
    expect(farSliderPosition(undefined, range)).toBe(FAR_SLIDER_STEPS)
    expect(farSliderPosition(500, range)).toBe(FAR_SLIDER_STEPS - 1)
    expect(farSliderPosition(0.001, range)).toBe(0)
  })
})

describe('Alt+scroll', () => {
  it('brings the limit closer when scrolling up, starting from the far end', () => {
    expect(scrollFarLimit(undefined, -100, range)).toBeCloseTo(100 / 1.15)
    expect(scrollFarLimit(10, -100, range)).toBeCloseTo(10 / 1.15)
    expect(scrollFarLimit(0.1, -100, range)).toBe(0.1)
  })

  it('pushes it away when scrolling down, and drops it past the far end', () => {
    expect(scrollFarLimit(10, 100, range)).toBeCloseTo(11.5)
    expect(scrollFarLimit(95, 100, range)).toBeUndefined()
    expect(scrollFarLimit(undefined, 100, range)).toBeUndefined()
  })
})

it('formats distances by their size', () => {
  expect(formatFarLimit(undefined)).toBe('Far plane')
  expect(formatFarLimit(0.853)).toBe('0.85 m')
  expect(formatFarLimit(12.44)).toBe('12.4 m')
  expect(formatFarLimit(140.2)).toBe('140 m')
})

describe('selection with a depth limit', () => {
  // The camera at the origin looks down -y; points straight ahead at 5 m and 20 m.
  const xyz = new Float32Array([0, -5, 0, 0, -20, 0])
  const out = new Float64Array(2)
  const matrixWithFar = (far: number) => {
    const camera = new PerspectiveCamera(48, 1, 0.01, far)
    camera.lookAt(0, -1, 0)
    camera.updateMatrixWorld()
    return new Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse).elements
  }

  it('reaches every point with the full far plane', () => {
    const matrix = matrixWithFar(1000)
    expect(project(matrix, 100, 100, xyz, 0, out)).toBe(true)
    expect(project(matrix, 100, 100, xyz, 1, out)).toBe(true)
  })

  it('leaves out points beyond the limit', () => {
    const matrix = matrixWithFar(10)
    expect(project(matrix, 100, 100, xyz, 0, out)).toBe(true)
    expect(out[0]).toBeCloseTo(50)
    expect(project(matrix, 100, 100, xyz, 1, out)).toBe(false)
  })
})
