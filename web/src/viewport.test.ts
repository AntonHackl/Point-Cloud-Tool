import { BufferAttribute, BufferGeometry, PerspectiveCamera } from 'three'
import { expect, it, vi } from 'vitest'
import { VISIBLE } from './focus'
import { Viewport } from './viewport'

vi.mock('./lasso', () => ({
  rasterizeLasso: () => ({ left: 0, top: 0, width: 10, height: 10, alpha: new Uint8Array(100).fill(255) }),
}))

it('keeps the selection empty when the first lasso subtracts points', () => {
  const geometry = new BufferGeometry()
  geometry.setAttribute('position', new BufferAttribute(new Float32Array([0, 0, -1]), 3))
  geometry.setAttribute('visibility', new BufferAttribute(Uint8Array.of(VISIBLE), 1))
  geometry.setAttribute('lassoSelected', new BufferAttribute(new Uint8Array(1), 1))
  const viewport: Viewport = Object.create(Viewport.prototype)
  // Run selection and projection without creating a WebGL renderer.
  Object.assign(viewport, {
    geometry, container: { clientWidth: 10, clientHeight: 10 },
    lassoMask: {}, lassoPolygons: [], lassoCount: 0,
    syncViewCamera: () => new PerspectiveCamera(), draw: () => {},
  })
  const polygon = [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 10, y: 10 }, { x: 0, y: 10 }]

  expect(viewport.applyLasso(polygon, 'subtract')).toBe(0)
  expect(viewport.applyLasso(polygon, 'add')).toBe(1)
  expect(viewport.applyLasso(polygon, 'subtract')).toBe(0)
})
