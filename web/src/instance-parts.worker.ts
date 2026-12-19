import { partsPerGroup } from './connected'

export type PartsInput = { positions: Float32Array; groups: Uint32Array; gap: number }

self.onmessage = ({ data: { positions, groups, gap } }: MessageEvent<PartsInput>) => {
  self.postMessage(partsPerGroup(positions, groups, gap))
}
