import { createStore } from './store'

export type SaveStatus = 'idle' | 'pending' | 'saving' | 'saved' | 'error' | 'off'
export type SaveState = { status: SaveStatus; savedAt?: number; error?: string }

/** Thrown by the save callback when the server has autosave turned off. */
export class AutosaveUnavailable extends Error {}

/**
 * Debounces saves after changes. Only one save runs at a time. A change during a
 * save schedules another one, and failed saves retry until one succeeds.
 */
export class Autosaver {
  readonly state = createStore<SaveState>({ status: 'idle' })
  private timer: ReturnType<typeof setTimeout> | undefined
  private running: Promise<void> | undefined
  private dirty = false
  private generation = 0

  /** `save` returns the time of the save, or undefined when there was nothing to keep. */
  constructor(
    private readonly save: () => Promise<number | undefined>,
    private readonly delay = 1500,
    private readonly retryDelay = 10_000,
  ) {}

  /** True while a change is not yet stored on the server. */
  get unsaved() {
    return this.dirty || this.running !== undefined
  }

  markDirty() {
    if (this.state.get().status === 'off') return
    this.dirty = true
    this.state.set({ status: 'pending', error: undefined })
    this.schedule(this.delay)
  }

  /**
   * Saves pending changes now and waits for every running save. Resolves true once
   * everything is stored, false when a save failed (it keeps retrying in the background).
   */
  async flush() {
    clearTimeout(this.timer)
    this.timer = undefined
    while (this.running || this.dirty) {
      if (this.running) await this.running
      else await this.run()
      if (this.state.get().status === 'error' || this.state.get().status === 'off') return false
    }
    return true
  }

  /** Forgets pending changes, for example when another plot opens. */
  reset() {
    this.generation++
    clearTimeout(this.timer)
    this.timer = undefined
    this.dirty = false
    this.running = undefined
    this.state.set({ status: 'idle', savedAt: undefined, error: undefined })
  }

  private schedule(delay: number) {
    clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.timer = undefined
      if (this.running) return
      void this.run()
    }, delay)
  }

  private run() {
    const generation = this.generation
    this.dirty = false
    this.state.set({ status: 'saving' })
    const task = (async () => {
      try {
        const savedAt = await this.save()
        if (generation !== this.generation) return
        this.state.set(savedAt === undefined
          ? { status: 'idle', savedAt: undefined, error: undefined }
          : { status: 'saved', savedAt, error: undefined })
      } catch (error) {
        if (generation !== this.generation) return
        this.dirty = true
        if (error instanceof AutosaveUnavailable) {
          this.state.set({ status: 'off', error: error.message })
          return
        }
        this.state.set({ status: 'error', error: error instanceof Error ? error.message : 'Autosave failed.' })
        this.schedule(this.retryDelay)
      } finally {
        if (generation === this.generation) {
          this.running = undefined
          const { status } = this.state.get()
          // A change arrived during the save. Failed saves already scheduled their retry.
          if (this.dirty && status !== 'error' && status !== 'off') {
            this.state.set({ status: 'pending' })
            this.schedule(this.delay)
          }
        }
      }
    })()
    this.running = task
    return task
  }
}
