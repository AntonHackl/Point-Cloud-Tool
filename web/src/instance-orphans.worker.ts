import { orphansPerGroup } from './orphans'

export type InstanceOrphansInput = { positions: Float32Array; groups: Uint32Array; orphan: Uint8Array; unassigned: Uint8Array; gap: number }

self.onmessage = ({ data: { positions, groups, orphan, unassigned, gap } }: MessageEvent<InstanceOrphansInput>) => {
  self.postMessage(orphansPerGroup(positions, groups, orphan, unassigned, gap))
}
