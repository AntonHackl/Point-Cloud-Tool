export type Store<T extends object> = {
  get(): T
  set(patch: Partial<T>): void
  subscribe(listener: (state: T) => void): () => void
}

/** A minimal observable state container. Listeners run synchronously after each change. */
export function createStore<T extends object>(initial: T): Store<T> {
  let state = initial
  const listeners = new Set<(state: T) => void>()
  return {
    get: () => state,
    set(patch) {
      state = { ...state, ...patch }
      for (const listener of listeners) listener(state)
    },
    subscribe(listener) {
      listeners.add(listener)
      listener(state)
      return () => listeners.delete(listener)
    },
  }
}
