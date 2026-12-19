import { heightsAboveGround, stemsPerGroup } from './stems'

export type StemsInput = { positions: Float32Array; heights?: Float32Array; groups: Uint32Array; unassigned: Uint8Array }

/** Answers with the instances whose stems look wrong, and the heights it used, to keep for the next search. */
self.onmessage = ({ data: { positions, heights, groups, unassigned } }: MessageEvent<StemsInput>) => {
  const above = heights ?? heightsAboveGround(positions)
  self.postMessage({ stems: stemsPerGroup(positions, above, groups, unassigned), heights: above })
}
