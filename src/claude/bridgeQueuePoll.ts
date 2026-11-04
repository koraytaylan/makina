/**
 * The host_poll side of the bridge queue: argument checks, the immediate answer
 * when items are queued, and the held long-poll slice that a new item, a newer
 * loop, the wait bound or close settles.
 */

import { pollAnswer } from "./bridgePoll.ts"
import type { HostPollResult, PollRequest } from "./bridgeProtocol.ts"
import { deliverQueued, type QueueState } from "./bridgeQueueState.ts"

/** The held poll: its loop identity, and the settle handle that removes it from the state. */
interface HeldPoll {
  readonly loopId: string
  readonly settle: (result: HostPollResult) => void
}

/**
 * Holds a poll until an item arrives, its wait elapses, a newer loop's poll or close settles it, or
 * the caller cancels it. A cancelled hold answers empty and leaves the queue unchanged.
 */
function holdPoll(
  state: QueueState,
  waitMs: number,
  loopId: string,
  cancel: AbortSignal,
): Promise<HostPollResult> {
  return new Promise<HostPollResult>((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const settleOnCancel = (): void => held.settle(pollAnswer([], false))
    const held: HeldPoll = {
      loopId,
      settle: (result) => {
        clearTimeout(timer)
        cancel.removeEventListener("abort", settleOnCancel)
        if (state.held === held) {
          state.held = undefined
        }
        resolve(result)
      },
    }
    timer = setTimeout(() => held.settle(pollAnswer(deliverQueued(state), false)), waitMs)
    cancel.addEventListener("abort", settleOnCancel, { once: true })
    state.held = held
  })
}

/**
 * Answers one host_poll with the queued items now, or a held slice; the arguments are already parsed.
 * A poll whose caller already cancelled answers empty without holding, since its abort would never fire.
 */
function poll(state: QueueState, args: PollRequest, cancel: AbortSignal): Promise<HostPollResult> {
  if (state.closed) {
    return Promise.resolve(pollAnswer([], true))
  }
  if (cancel.aborted) {
    return Promise.resolve(pollAnswer([], false))
  }
  // A repeat of the held poll's loop never supersedes it; only a different loop does.
  if (state.held?.loopId !== args.loopId) {
    state.held?.settle(pollAnswer([], false, true))
  }
  const items = deliverQueued(state)
  if (items.length > 0 || args.waitMs === 0 || state.held !== undefined) {
    return Promise.resolve(pollAnswer(items, false))
  }
  return holdPoll(state, args.waitMs, args.loopId, cancel)
}

export type { HeldPoll }
export { poll }
