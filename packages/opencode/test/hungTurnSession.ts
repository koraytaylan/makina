import { Fake } from "./fakeSessionApi.ts"

/** A wait that settles only when its signal aborts, rejecting with the abort reason. */
const waitUntilAborted = (_input?: unknown, options?: { signal?: AbortSignal }): Promise<unknown> =>
  new Promise((_resolve, reject) => {
    options?.signal?.addEventListener("abort", () => reject(options.signal?.reason), {
      once: true,
    })
  })

export class HungTurn extends Fake {
  interrupts = 0

  override wait = waitUntilAborted

  interrupt(): Promise<void> {
    this.interrupts += 1
    return Promise.resolve()
  }
}
