import { splitTrees, type TreeSplit } from './tree-split'

/** First the instance's points, packed xyz; then any number of splits of them. */
export type SplitMessage =
  | { kind: 'points'; positions: Float32Array }
  | { kind: 'split'; id: number; seeds: number[]; voxel: number }
export type SplitAnswer = TreeSplit & { id: number; ms: number }

let positions: Float32Array<ArrayBufferLike> = new Float32Array(0)

self.onmessage = ({ data }: MessageEvent<SplitMessage>) => {
  if (data.kind === 'points') {
    positions = data.positions
    return
  }
  const start = performance.now()
  const split = splitTrees(positions, data.seeds, data.voxel)
  const answer: SplitAnswer = { ...split, id: data.id, ms: performance.now() - start }
  self.postMessage(answer, { transfer: [split.parts.buffer] })
}
