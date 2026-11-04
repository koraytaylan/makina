/**
 * The mod's host_poll/host_reply loop. Every Claude call arrives through
 * ModLoopPorts, so the loop runs unchanged in the hooks sandbox and under test.
 *
 * Delivery is at-least-once: the server keeps a request queued until its
 * host_reply arrives, so a request is applied once and acked only after its
 * effect resolves; a redelivery re-acks the cached payload instead of applying
 * the effect again. Queue ids are unique per server process, so the dedupe state is
 * scoped to one bridge credential. The dedupe state is injected by the caller, so
 * successive loops of one mod instance share it. The loop ends when the queue closes, a
 * newer loop supersedes it, or its signal aborts.
 */

import { doublingBackoffMs } from "../backoff.ts"
import { errorMessage, plainCauseText } from "../errorMessage.ts"
import { findSequentially, REPEAT, repeatSequentially } from "../sequential.ts"
import { ApplyFailure } from "./applyFailure.ts"
import {
  BRIDGE_POLL_WAIT_MS,
  BRIDGE_RETRY_BACKOFF_MS,
  type BridgeRefusal,
  type HostPollResult,
  type HostRequest,
} from "./bridgeProtocol.ts"
import { parseHostPollResult, parseToolPayload } from "./bridgeReplies.ts"
import { MalformedPollReply } from "./malformedPollReply.ts"
import {
  bindDeliveryToken,
  type DeliveryState,
  deliver,
  type ModLoopPorts,
  pruneApplied,
  REFUSED_CAUSES,
  ReplyRefused,
} from "./modLoopDelivery.ts"
import { PANE_TITLE } from "./paneModel.ts"
import { UnreadableReply } from "./unreadableReply.ts"

/** Delay before the next poll after `failures` consecutive failures, capped. */
function retryDelayMs(failures: number): number {
  return doublingBackoffMs(BRIDGE_RETRY_BACKOFF_MS, failures)
}

/** Mutable per-loop state: the credential once read, and the delivery dedupe state. */
interface LoopSession {
  token: string | undefined
  readonly delivery: DeliveryState
}

/** Consecutive unparseable host_poll replies the loop retries before it stops; the same backlog returns each time. */
const MAX_MALFORMED_POLL_REPLIES = 3

/** Parses one host_poll MCP result; any shape or JSON failure is a MalformedPollReply. */
function parsePollReply(raw: unknown): HostPollResult {
  try {
    return parseHostPollResult(parseToolPayload(raw))
  } catch (error) {
    throw new MalformedPollReply(errorMessage(error), { cause: error })
  }
}

/** One poll and the deliveries it carries; undefined means keep polling. */
async function pollCycle(
  options: ModLoopOptions,
  session: LoopSession,
): Promise<ModLoopExit | undefined> {
  const { loopId, ports } = options
  const token = session.token ?? (await ports.readToken())
  session.token = token
  bindDeliveryToken(options.delivery, token)
  const polled = parsePollReply(await ports.poll({ waitMs: BRIDGE_POLL_WAIT_MS, loopId, token }))
  if (!polled.ok) {
    if (polled.reason === "closed") {
      return "closed"
    }
    if (polled.reason === "unauthorized") {
      // The credential changed under this loop; the next cycle reads the file again.
      session.token = undefined
    }
    throw new ReplyRefused(
      `Claude Code refused the connection check: ${REFUSED_CAUSES[polled.reason]}`,
    )
  }
  if (polled.superseded) {
    return "superseded"
  }
  options.ports.pollCompleted()
  if (polled.closed) {
    return "closed"
  }
  pruneApplied(session.delivery, polled.items)
  return deliverFrom(options, session, polled.items, token)
}

/**
 * Delivers the items in order, stopping early once the loop is aborted. A refused reply fails the
 * cycle, so the retry backoff applies before the next poll redelivers it; an unauthorized one also
 * clears the credential, so that poll reads the credential file again.
 */
async function deliverFrom(
  options: ModLoopOptions,
  session: LoopSession,
  items: readonly HostRequest[],
  token: string,
): Promise<ModLoopExit | undefined> {
  const refusal = await findSequentially<HostRequest, ModLoopExit | BridgeRefusal>(
    items,
    async (item) => {
      if (options.signal.aborted) {
        return "aborted"
      }
      return await deliver(options.ports, session.delivery, item, token)
    },
  )
  if (refusal === undefined || typeof refusal === "string") {
    return refusal
  }
  if (refusal.reason === "unauthorized") {
    session.token = undefined
  }
  throw new ReplyRefused(
    `a reply to ${PANE_TITLE} was not accepted: ${REFUSED_CAUSES[refusal.reason]}`,
  )
}

/** Identity and wiring of one loop. */
interface ModLoopOptions {
  /** Identity of this loop; host_poll supersedes any other loop that holds a poll. */
  readonly loopId: string
  readonly ports: ModLoopPorts
  /** Aborted by unload; the loop exits after its current poll or apply settles. */
  readonly signal: AbortSignal
  /** Dedupe state shared with the mod's other loops. */
  readonly delivery: DeliveryState
}

/** Why runModLoop returned. */
type ModLoopExit = "closed" | "superseded" | "aborted" | "malformed"

/**
 * Runs the poll loop until it closes, is superseded or aborts. Each cycle is one
 * repeatSequentially attempt, so no promise chain grows with the number of polls;
 * consecutive failures lengthen the sleep before the next poll.
 */
function runModLoop(options: ModLoopOptions): Promise<ModLoopExit> {
  const session: LoopSession = {
    token: undefined,
    delivery: options.delivery,
  }
  const failures: FailureCount = { consecutive: 0, malformed: 0, reported: undefined }
  return repeatSequentially<ModLoopExit>(async () => {
    if (options.signal.aborted) {
      return "aborted"
    }
    try {
      const exit = await pollCycle(options, session)
      failures.consecutive = 0
      failures.malformed = 0
      failures.reported = undefined
      return exit ?? REPEAT
    } catch (error) {
      return recoverFromFailure(options, failures, error)
    }
  })
}

/**
 * Failed cycles since the last successful cycle: all failures, and the malformed replies among them. `reported`
 * is the last failure line written, so a repeat of it within one run of failures is not written again.
 */
interface FailureCount {
  consecutive: number
  malformed: number
  reported: string | undefined
}

/** Writes a failure line unless it repeats the previous line of the same run of failures. */
function reportFailure(options: ModLoopOptions, failures: FailureCount, text: string): void {
  if (text === failures.reported) {
    return
  }
  failures.reported = text
  options.ports.report(text)
}

/**
 * Handles one failed cycle: a failure once the session has ended is the teardown and ends the loop,
 * an unreadable reply ends it at its cap, and any other failure sleeps before the next poll.
 */
async function recoverFromFailure(
  options: ModLoopOptions,
  failures: FailureCount,
  error: unknown,
): Promise<ModLoopExit | typeof REPEAT> {
  if (options.signal.aborted) {
    return "aborted"
  }
  if (error instanceof MalformedPollReply) {
    failures.malformed += 1
    if (failures.malformed === MAX_MALFORMED_POLL_REPLIES) {
      options.ports.report(
        `Claude Code sent unreadable results too many times in a row: ${plainCauseText(error)}; reload the plugin to reconnect`,
      )
      return "malformed"
    }
  }
  failures.consecutive += 1
  const delay = retryDelayMs(failures.consecutive)
  if (
    error instanceof ReplyRefused ||
    error instanceof ApplyFailure ||
    error instanceof UnreadableReply
  ) {
    // The poll answered, so the connection is up; only the failed item waits for its backoff.
    reportFailure(options, failures, errorMessage(error))
  } else if (error instanceof MalformedPollReply) {
    // An answered poll whose body could not be read also means the connection is up.
    reportFailure(
      options,
      failures,
      `Claude Code sent a reply that could not be read: ${plainCauseText(error)}`,
    )
  } else {
    reportFailure(
      options,
      failures,
      `lost the connection to Claude Code and is reconnecting in ${delay} ms: ${plainCauseText(error)}`,
    )
  }
  await options.ports.sleep(delay, options.signal)
  return REPEAT
}

export type { ModLoopExit }
export { runModLoop }
