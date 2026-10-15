/** One shared budget for active planning models, including nested packet authors. */
export class PlanningPool {
  private active = 0
  private readonly waiting = new Set<() => void>()

  constructor(private readonly limit: number) {}

  /** Acquire a cancellable execution slot; the returned release is idempotent. */
  async acquire(signal: AbortSignal): Promise<() => void> {
    signal.throwIfAborted()
    if (this.active >= this.limit) {
      await new Promise<void>((resolve, reject) => {
        const wake = (): void => {
          signal.removeEventListener("abort", abort)
          this.waiting.delete(wake)
          resolve()
        }
        const abort = (): void => {
          this.waiting.delete(wake)
          reject(signal.reason)
        }
        this.waiting.add(wake)
        signal.addEventListener("abort", abort, { once: true })
      })
      if (signal.aborted) {
        this.waiting.values().next().value?.()
        signal.throwIfAborted()
      }
      return this.acquire(signal)
    }
    this.active += 1
    let released = false
    return () => {
      if (released) return
      released = true
      this.active -= 1
      this.waiting.values().next().value?.()
    }
  }
}
