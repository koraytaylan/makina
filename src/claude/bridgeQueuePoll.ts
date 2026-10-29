/**
 * The host_poll side of the bridge queue: argument checks, the immediate answer
 * when items are queued, and the held long-poll slice that a new item, a newer
 * loop, the wait bound or close settles.
 */

import {
  bridgeRefusal,
  type HostPollResult,
  isBoundedNonEmptyString,
  isValidPollWaitMs,
  MAX_LOOP_ID_LENGTH,
  pollAnswer,
} from "./bridgeProtocol.ts"
import { deliverQueued, type QueueState } from "./bridgeQueueState.ts"

/** The arguments host_poll passes to the queue after parsing. */
interface PollArgs {
  readonly waitMs: number
  readonly loopId: string
}

/** The held poll: its loop identity, and the settle handle that removes it from the state. */
interface HeldPoll {
  readonly loopId: string
  readonly settle: (result: HostPollResult) => void
}

/** Holds a poll until an item arrives, its wait elapses, or a newer loop's poll or close settles it. */
function holdPoll(state: QueueState, waitMs: number, loopId: string): Promise<HostPollResult> {
  return new Promise<HostPollResult>((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const held: HeldPoll = {
      loopId,
      settle: (result) => {
        clearTimeout(timer)
        if (state.held === held) {
          state.held = undefined
        }
        resolve(result)
      },
    }
    timer = setTimeout(() => held.settle(pollAnswer(deliverQueued(state), false)), waitMs)
    state.held = held
  })
}

/** Answers one host_poll: refusals for bad arguments, the queued items now, or a held slice. */
function poll(state: QueueState, args: PollArgs): Promise<HostPollResult> {
  if (!isValidPollWaitMs(args.waitMs)) {
    return Promise.resolve(bridgeRefusal("invalid-arguments", "waitMs is outside the poll range"))
  }
  if (!isBoundedNonEmptyString(args.loopId, MAX_LOOP_ID_LENGTH)) {
    return Promise.resolve(bridgeRefusal("invalid-arguments", "loopId is missing or too long"))
  }
  if (state.closed) {
    return Promise.resolve(pollAnswer([], true))
  }
  // A repeat of the held poll's loop never supersedes it; only a different loop does.
  if (state.held?.loopId !== args.loopId) {
    state.held?.settle(pollAnswer([], false, true))
  }
  const items = deliverQueued(state)
  if (items.length > 0 || args.waitMs === 0 || state.held !== undefined) {
    return Promise.resolve(pollAnswer(items, false))
  }
  return holdPoll(state, args.waitMs, args.loopId)
}

export type { HeldPoll, PollArgs }
export { poll }
