/**
 * The host_poll side of the bridge queue: argument checks, the immediate answer
 * when items are queued, and the held long-poll slice that a new item, a newer
 * loop, the wait bound or close settles.
 */

import { type HostPollResult, isValidPollWaitMs, MAX_LOOP_ID_LENGTH } from "./bridgeProtocol.ts"
import { type QueueState, refusal, snapshot } from "./bridgeQueueState.ts"

/** The arguments host_poll passes to the queue after parsing. */
interface PollArgs {
  readonly waitMs: number
  readonly loopId: string
}

/** The settle handle of one held poll; settling it removes it from the state. */
interface HeldPoll {
  readonly settle: (result: HostPollResult) => void
}

/** Holds a poll until an item arrives, its wait elapses, or a newer poll or close settles it. */
function holdPoll(state: QueueState, waitMs: number): Promise<HostPollResult> {
  return new Promise<HostPollResult>((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const held: HeldPoll = {
      settle: (result) => {
        clearTimeout(timer)
        if (state.held === held) {
          state.held = undefined
        }
        resolve(result)
      },
    }
    timer = setTimeout(
      () => held.settle({ ok: true, items: snapshot(state), closed: false }),
      waitMs,
    )
    state.held = held
  })
}

/** Answers one host_poll: refusals for bad arguments, the queued items now, or a held slice. */
function poll(state: QueueState, args: PollArgs): Promise<HostPollResult> {
  if (!isValidPollWaitMs(args.waitMs)) {
    return Promise.resolve(refusal("invalid-arguments", "waitMs is outside the poll range"))
  }
  if (
    typeof args.loopId !== "string" ||
    args.loopId.length === 0 ||
    args.loopId.length > MAX_LOOP_ID_LENGTH
  ) {
    return Promise.resolve(refusal("invalid-arguments", "loopId is missing or too long"))
  }
  if (state.closed) {
    return Promise.resolve({ ok: true, items: [], closed: true })
  }
  state.held?.settle({ ok: true, items: [], closed: false, superseded: true })
  const items = snapshot(state)
  if (items.length > 0 || args.waitMs === 0) {
    return Promise.resolve({ ok: true, items, closed: false })
  }
  return holdPoll(state, args.waitMs)
}

export type { HeldPoll, PollArgs }
export { poll }
