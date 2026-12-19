import { SPLIT_VOXEL } from './tree-split'
import type { SplitAnswer, SplitMessage } from './tree-split.worker'

/**
 * Splits one instance's points off the UI thread, as often as its seeds change. The worker
 * keeps the points, so each split only sends the seeds. A split asked for while another
 * runs replaces it: only the latest answer is delivered.
 */
export class TreeSplitter {
  private readonly worker = new Worker(new URL('./tree-split.worker.ts', import.meta.url), { type: 'module' })
  private latest = 0

  /** `positions` is packed xyz of the instance's points; the splitter takes it over. */
  constructor(positions: Float32Array, private readonly answer: (split: SplitAnswer) => void, failed: (message: string) => void) {
    this.worker.onmessage = ({ data }: MessageEvent<SplitAnswer>) => {
      if (data.id === this.latest) this.answer(data)
    }
    this.worker.onerror = event => failed(event.message || 'Could not split the instance.')
    this.send({ kind: 'points', positions }, [positions.buffer])
  }

  split(seeds: number[], voxel = SPLIT_VOXEL) {
    this.send({ kind: 'split', id: ++this.latest, seeds, voxel })
  }

  /** Drops the answer of the split that runs, if any. */
  cancel() {
    this.latest++
  }

  dispose() {
    this.worker.terminate()
  }

  private send(message: SplitMessage, transfer: Transferable[] = []) {
    this.worker.postMessage(message, transfer)
  }
}
