import { Fake } from "./fakeSessionApi.ts"

export class HungTurn extends Fake {
  interrupts = 0

  override wait(_input?: unknown, options?: { signal?: AbortSignal }): Promise<unknown> {
    return new Promise((_resolve, reject) => {
      options?.signal?.addEventListener("abort", () => reject(options.signal?.reason), {
        once: true,
      })
    })
  }

  interrupt(): Promise<void> {
    this.interrupts += 1
    return Promise.resolve()
  }
}
