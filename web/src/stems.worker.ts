import { touchingPairs } from './colors'
import { crownPieces } from './crowns'
import { heightsAboveGround, stemsPerGroup } from './stems'

export type StemsInput = { positions: Float32Array; heights?: Float32Array; groups: Uint32Array; unassigned: Uint8Array }

/**
 * Answers with the instances whose stems look wrong, those with a crown piece in another tree's
 * space, the pairs of instances that touch (for their colors), and the heights it used, to keep
 * for the next search.
 */
self.onmessage = ({ data: { positions, heights, groups, unassigned } }: MessageEvent<StemsInput>) => {
  const above = heights ?? heightsAboveGround(positions)
  const stems = stemsPerGroup(positions, above, groups, unassigned)
  const crowns = crownPieces(positions, above, groups, unassigned)
  const touching = touchingPairs(positions, groups, unassigned)
  self.postMessage({ stems, crowns, touching, heights: above }, { transfer: [touching.buffer] })
}
