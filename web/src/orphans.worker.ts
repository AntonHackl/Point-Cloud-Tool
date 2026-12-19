import { touchingOrphans } from './orphans'

export type OrphanInput = { positions: Float32Array; instanceCount: number; gap: number }

self.onmessage = ({ data: { positions, instanceCount, gap } }: MessageEvent<OrphanInput>) => {
  const result = touchingOrphans(positions, instanceCount, gap)
  self.postMessage(result, { transfer: [result.buffer] })
}
