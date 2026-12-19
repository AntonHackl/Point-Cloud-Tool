import { heightsAboveGround } from './stems'

/** Answers with each point's height above the ground under it. */
self.onmessage = ({ data: positions }: MessageEvent<Float32Array>) => {
  const heights = heightsAboveGround(positions)
  self.postMessage(heights, { transfer: [heights.buffer] })
}
