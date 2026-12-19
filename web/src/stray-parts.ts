import type { StrayInput, StrayParts } from './stray-parts.worker'
import { STRAY_GAP, type GroupParts } from './connected'
import type { PartsInput } from './instance-parts.worker'

export { STRAY_GAP }

/** Copies only this instance's selectable points and runs the flood fill off the UI thread. */
export async function findStrayParts(
  positions: Float32Array, groups: Uint32Array, group: number,
  allowed: (point: number) => boolean, signal: AbortSignal,
) {
  let indices = new Uint32Array(1024)
  let xyz = new Float32Array(indices.length * 3)
  let count = 0
  // Let the view paint before scanning, and yield between batches on large plots.
  const batch = 65_536
  let deadline = 0
  for (let from = 0; from < groups.length; from += batch) {
    if (performance.now() >= deadline) {
      await new Promise<void>(resolve => setTimeout(resolve, 0))
      signal.throwIfAborted()
      deadline = performance.now() + 4
    }
    const end = Math.min(from + batch, groups.length)
    for (let point = from; point < end; point++) {
      if (groups[point] !== group || !allowed(point)) continue
      if (count === indices.length) {
        const grownIndices = new Uint32Array(indices.length * 2)
        const grownXyz = new Float32Array(grownIndices.length * 3)
        grownIndices.set(indices)
        grownXyz.set(xyz)
        indices = grownIndices
        xyz = grownXyz
      }
      indices[count] = point
      xyz[count * 3] = positions[point * 3]
      xyz[count * 3 + 1] = positions[point * 3 + 1]
      xyz[count * 3 + 2] = positions[point * 3 + 2]
      count++
    }
  }
  if (count < 2) return { count: 0, points: new Uint32Array(0), parts: new Uint32Array(0), starts: new Uint32Array(1) } satisfies StrayParts

  const worker = new Worker(new URL('./stray-parts.worker.ts', import.meta.url), { type: 'module' })
  const input: StrayInput = { indices: indices.subarray(0, count), positions: xyz.subarray(0, count * 3), gap: STRAY_GAP }
  let cancel: () => void
  try {
    return await new Promise<StrayParts>((resolve, reject) => {
      cancel = () => reject(signal.reason)
      signal.addEventListener('abort', cancel, { once: true })
      worker.onmessage = ({ data }: MessageEvent<StrayParts>) => resolve(data)
      worker.onerror = event => reject(Error(event.message || 'Could not find stray parts.'))
      worker.postMessage(input, [indices.buffer, xyz.buffer])
    })
  } finally {
    signal.removeEventListener('abort', cancel!)
    worker.terminate()
  }
}

/** The instances of a field that fall apart into several parts, found off the UI thread for the review list. */
export async function findPartsPerInstance(positions: Float32Array, groups: Uint32Array, signal: AbortSignal) {
  const worker = new Worker(new URL('./instance-parts.worker.ts', import.meta.url), { type: 'module' })
  // Copies, so later edits of the labels don't race the search.
  const input: PartsInput = { positions: positions.slice(), groups: groups.slice(), gap: STRAY_GAP }
  let cancel: () => void
  try {
    return await new Promise<GroupParts[]>((resolve, reject) => {
      cancel = () => reject(signal.reason)
      signal.addEventListener('abort', cancel, { once: true })
      worker.onmessage = ({ data }: MessageEvent<GroupParts[]>) => resolve(data)
      worker.onerror = event => reject(Error(event.message || 'Could not find the parts of the instances.'))
      worker.postMessage(input, [input.positions.buffer, input.groups.buffer])
    })
  } finally {
    signal.removeEventListener('abort', cancel!)
    worker.terminate()
  }
}
