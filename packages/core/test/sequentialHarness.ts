/** The item whose visit rejects or matches. */
export const PIVOT = 2

/** Resolve on a later macrotask so overlapping visits would interleave. */
export const later = <T>(value: T): Promise<T> =>
  new Promise((resolve) => {
    setTimeout(() => resolve(value), 0)
  })

/** Record visit start and end events and the peak overlap of concurrent visits. */
export function tracer() {
  const state = { events: [] as string[], active: 0, peak: 0 }
  return {
    state,
    async run<T>(label: string, value: T): Promise<T> {
      state.active += 1
      state.peak = Math.max(state.peak, state.active)
      state.events.push(`start ${label}`)
      const result = await later(value)
      state.events.push(`end ${label}`)
      state.active -= 1
      return result
    },
  }
}
