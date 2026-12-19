import { connectedParts, strayParts } from './connected'

export type StrayInput = { positions: Float32Array; indices: Uint32Array; gap: number }
/** The parts outside the largest: all their points, and part by part, largest first (`strayParts`). */
export type StrayParts = {
  count: number
  points: Uint32Array<ArrayBuffer>
  parts: Uint32Array<ArrayBuffer>
  starts: Uint32Array<ArrayBuffer>
}

self.onmessage = ({ data: { positions, indices, gap } }: MessageEvent<StrayInput>) => {
  const { labels, sizes } = connectedParts(positions, gap)
  const result: StrayParts = strayParts(labels, sizes, indices)
  self.postMessage(result, { transfer: [result.points.buffer, result.parts.buffer, result.starts.buffer] })
}
