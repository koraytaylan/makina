/** Host-neutral kill-switch confirmation and outcome: the confirm title and message naming every stop target, and the report of each stop's settled result. */

import { plainFailureCause } from "./errorMessage.ts"
import { printableExcerpt } from "./excerpt.ts"
import { type StopMarker, UnenumeratedTargetError, type UnresolvedFamily } from "./stopTargets.ts"

const MAX_LISTED_SESSIONS = 20

/**
 * The plain-words cause of a rejected stop operation for a person to read. A target that could not
 * be enumerated carries its own cause; any other failure is named by plainFailureCause.
 */
function stopFailureCause(reason: unknown): string {
  if (reason instanceof UnenumeratedTargetError) {
    return reason.message
  }
  return plainFailureCause(reason)
}

/**
 * One stop operation paired with its settled result. `ended` records that a
 * rejected request's target was re-probed afterwards and proven to be no
 * longer running.
 */
interface StopOperation {
  label: string
  result: PromiseSettledResult<unknown>
  ended?: boolean
}

/**
 * Build the completion toast from per-operation results so it names exactly
 * which runs were asked to stop and which markers or interrupts failed, and
 * why; the title and variant reflect whether everything, something or nothing
 * succeeded. A rejected marker whose target was proven to have ended is named
 * as already finished and counts as neither a success nor a failure, because
 * nothing is left running. Every unresolved run family counts as a failure
 * because its role sessions could not be identified and interrupted.
 */
function stopOutcome(
  markers: readonly StopOperation[],
  interrupts: readonly StopOperation[],
  unresolved: readonly UnresolvedFamily[] = [],
): { title: string; message: string; variant: "success" | "error" } {
  const requested = markers.filter((marker) => marker.result.status === "fulfilled")
  const finished = markers.filter(
    (marker) => marker.result.status === "rejected" && marker.ended === true,
  )
  const failedMarkers = rejectedOperations(markers)
  const stopped = interrupts.filter((session) => session.result.status === "fulfilled")
  const failedInterrupts = rejectedOperations(interrupts)
  const parts = [`${stopped.length} session(s) interrupted immediately`]
  if (requested.length > 0) {
    parts.push(`stop requested for ${requested.map((marker) => marker.label).join(", ")}`)
  }
  if (finished.length > 0) {
    parts.push(`already finished: ${finished.map((marker) => marker.label).join(", ")}`)
  }
  for (const marker of failedMarkers) {
    parts.push(`stop request failed for ${marker.label}: ${marker.reason}`)
  }
  for (const session of failedInterrupts) {
    parts.push(`interrupt failed for ${session.label}: ${session.reason}`)
  }
  for (const family of unresolved) {
    parts.push(`sessions that could not be identified for ${family.label}: ${family.cause}`)
  }
  const failures = failedMarkers.length + failedInterrupts.length + unresolved.length
  const successes = requested.length + stopped.length
  return {
    title: stopOutcomeTitle(successes, failures),
    message: parts.join("; "),
    variant: (failures > 0 && "error") || "success",
  }
}

function stopOutcomeTitle(successes: number, failures: number): string {
  if (failures === 0) {
    return "Makina stopped"
  }
  if (successes === 0) {
    return "Makina stop failed"
  }
  return "Makina partially stopped"
}

/** Rejected operations whose target was not proven to have ended, with their causes. */
function rejectedOperations(
  operations: readonly StopOperation[],
): { label: string; reason: string }[] {
  return operations.flatMap(({ label, result, ended }) => {
    if (result.status === "rejected" && ended !== true) {
      return [{ label, reason: stopFailureCause(result.reason) }]
    }
    return []
  })
}

/** A session's title for a person to read; the random session id is never shown. */
const UNTITLED_SESSION_LABEL = "an untitled session"

function sessionLabel(session: { title?: string }): string {
  return (
    printableExcerpt(session.title ?? "", MAX_SESSION_TITLE_LABEL).trim() || UNTITLED_SESSION_LABEL
  )
}

/**
 * Confirm title naming every non-empty scope the kill switch will stop: the
 * relevant running sessions, the Makina runs (including an unlistable run
 * state), the plan approvals proving in the background (including an
 * unreadable approval registry) and the modes that keep starting runs, so no
 * stopped category is hidden behind another's count.
 */
function stopTitle(counts: {
  sessions: number
  runs: number
  approvals: number
  /** The label of each live mode (auto mode, the watch); each distinct one is named once. */
  modes?: readonly string[]
}): string {
  let choice: string | undefined
  if (counts.sessions > 0) {
    choice = `${counts.sessions} relevant running session(s)`
  } else {
    choice = undefined
  }
  let choice2: string | undefined
  if (counts.runs > 0) {
    choice2 = `${counts.runs} Makina run(s)`
  } else {
    choice2 = undefined
  }
  let choice3: string | undefined
  if (counts.approvals > 0) {
    choice3 = `${counts.approvals} plan approval(s)`
  } else {
    choice3 = undefined
  }
  const parts = [choice, choice2, choice3, ...new Set(counts.modes ?? [])].filter(
    (part) => part !== undefined,
  )
  const last = parts.pop()
  if (parts.length === 0) {
    return `Stop ${last}?`
  }
  return `Stop ${parts.join(", ")} and ${last}?`
}

function stopMessage(
  sessions: readonly { id: string; title?: string }[],
  markers: readonly StopMarker[],
): string {
  const markerLine = `Makina will request stops for: ${markers.map((marker) => marker.detail).join(", ")}`
  if (sessions.length === 0) {
    return markerLine
  }
  const listed = sessions
    .slice(0, MAX_LISTED_SESSIONS)
    .map((session) => `- ${sessionLabel(session)}`)
  const remaining = sessions.length - listed.length
  let choice4: string[]
  if (remaining > 0) {
    choice4 = [`- and ${remaining} more`]
  } else {
    choice4 = []
  }
  let choice5: string[]
  if (markers.length > 0) {
    choice5 = ["", markerLine]
  } else {
    choice5 = []
  }
  const lines = [
    `These ${sessions.length} relevant running session(s) will be stopped immediately:`,
    ...listed,
    ...choice4,
    ...choice5,
  ]
  return lines.join("\n")
}

export type { StopOperation }
export { sessionLabel, stopFailureCause, stopMessage, stopOutcome, stopTitle }

/** The longest session title a one-line stop surface shows, in code units. */
export const MAX_SESSION_TITLE_LABEL = 80
