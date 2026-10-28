/**
 * Input end for the Claude Code stdio loop: the frames of one input until it ends or a
 * signal aborts, reporting that ending exactly once. Pure, so the lifecycle owns the unload.
 */

import type { FramedLine } from "./mcpMessages.ts"

/** Resolves the stop race when the signal aborts before the next input frame arrives. */
const INPUT_STOPPED = Symbol("input stopped")

/**
 * Frames of `input` until it ends or `signal` aborts. Either ending calls `onEnd` once, so
 * the unload starts before the stdio loop waits on in-flight requests; a held host_poll is
 * then closed by the queue rather than waiting out its slice.
 */
function untilStopped(
  input: AsyncIterable<FramedLine>,
  signal: AbortSignal,
  onEnd: () => void,
): AsyncIterable<FramedLine> {
  return {
    [Symbol.asyncIterator]: () => {
      const iterator = input[Symbol.asyncIterator]()
      const stopped = new Promise<typeof INPUT_STOPPED>((resolve) => {
        if (signal.aborted) {
          resolve(INPUT_STOPPED)
        } else {
          signal.addEventListener("abort", () => resolve(INPUT_STOPPED), { once: true })
        }
      })
      let ended = false
      const end = (): void => {
        if (!ended) {
          ended = true
          onEnd()
        }
      }
      return {
        next: () =>
          Promise.race([iterator.next(), stopped]).then(
            (step) => {
              if (step === INPUT_STOPPED || step.done === true) {
                end()
                return { done: true, value: undefined }
              }
              return step
            },
            (error: unknown) => {
              end()
              throw error
            },
          ),
        return: () => {
          end()
          return Promise.resolve({ done: true, value: undefined })
        },
      }
    },
  }
}

export { untilStopped }
