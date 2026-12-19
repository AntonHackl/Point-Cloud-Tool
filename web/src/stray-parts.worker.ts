import { connectedParts } from './connected'

export type StrayInput = { positions: Float32Array; indices: Uint32Array; gap: number }
export type StrayParts = { count: number; points: Uint32Array<ArrayBuffer> }

self.onmessage = ({ data: { positions, indices, gap } }: MessageEvent<StrayInput>) => {
  const { labels, sizes } = connectedParts(positions, gap)
  let largest = 0
  for (let part = 1; part < sizes.length; part++) {
    if (sizes[part] > sizes[largest]) largest = part
  }
  // Ties keep the part with the earliest point. Indices stay in plot order.
  const points = new Uint32Array(indices.length - (sizes[largest] ?? 0))
  for (let index = 0, taken = 0; index < labels.length; index++) {
    if (labels[index] !== largest) points[taken++] = indices[index]
  }
  const result: StrayParts = { count: Math.max(0, sizes.length - 1), points }
  self.postMessage(result, { transfer: [points.buffer] })
}
