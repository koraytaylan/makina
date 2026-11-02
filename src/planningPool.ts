/**
 * One shared budget for active planning models, including nested packet authors.
 * Waiters are served strictly first-in, first-out: a released slot is handed
 * directly to the oldest waiter, so a caller arriving between the release and the
 * waiter's resumption queues behind it instead of taking the slot.
 */
export class PlanningPool {
  private active = 0
  private readonly waiting: Array<() => void> = []
  private readonly limit: number

  constructor(limit: number) {
    this.limit = limit
  }

  /** Acquire a cancellable execution slot; the returned release is idempotent. */
  async acquire(signal: AbortSignal): Promise<() => void> {
    signal.throwIfAborted()
    if (this.active < this.limit) {
      this.active += 1
      return this.ownership()
    }
    await new Promise<void>((resolve, reject) => {
      const grant = (): void => {
        signal.removeEventListener("abort", abort)
        resolve()
      }
      const abort = (): void => {
        const index = this.waiting.indexOf(grant)
        if (index >= 0) {
          this.waiting.splice(index, 1)
        }
        reject(signal.reason)
      }
      this.waiting.push(grant)
      signal.addEventListener("abort", abort, { once: true })
    })
    // The slot was handed over while queued; an abort observed after the grant
    // passes it on rather than leaking or double-counting it.
    const release = this.ownership()
    if (signal.aborted) {
      release()
      signal.throwIfAborted()
    }
    return release
  }

  /** An idempotent release for a slot already counted in `active`. */
  private ownership(): () => void {
    let released = false
    return () => {
      if (released) {
        return
      }
      released = true
      const next = this.waiting.shift()
      if (next) {
        next()
      } else {
        this.active -= 1
      }
    }
  }
}
